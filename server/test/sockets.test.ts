import { env, exports } from "cloudflare:workers";
import {
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CLOSE_CODE,
  type ErrorMessage,
  type ServerMessage,
  type UserDTO,
} from "../../shared/protocol";
import {
  AUTH_TIMEOUT_MS,
  type RoomRecord,
  type SocketAttachment,
  STATE_KEY,
} from "../src/room";

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
let counter = 2027;

function freshCode(): string {
  let n = counter++;
  let code = "SK";
  for (let i = 0; i < 4; i += 1) {
    code += ALPHABET[n % ALPHABET.length];
    n = Math.floor(n / ALPHABET.length);
  }
  return code;
}

function user(id: number): UserDTO {
  return {
    id: String(id),
    githubId: String(id),
    username: `user${id}`,
    avatarUrl: `https://avatars.example/${id}.png`,
  };
}

function githubJson(id: number): Response {
  return new Response(
    JSON.stringify({
      id,
      login: `user${id}`,
      avatar_url: `https://avatars.example/${id}.png`,
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

function mockGithub(
  handler?: (token: string) => Response | Promise<Response>,
) {
  const spy = vi.fn(
    async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const auth = headers.Authorization ?? "";
      const token = auth.replace(/^Bearer /, "");
      if (handler) return await handler(token);
      const match = /^tok-(\d+)$/.exec(token);
      return githubJson(match ? Number(match[1]) : 1);
    },
  );
  vi.stubGlobal("fetch", spy);
  return spy;
}

interface Client {
  ws: WebSocket;
  messages: ServerMessage[];
  close: { code: number; reason: string } | null;
  waitForMessage(predicate?: (message: ServerMessage) => boolean): Promise<ServerMessage>;
  waitForClose(): Promise<{ code: number; reason: string }>;
}

const clients: Client[] = [];

async function connectRoom(code: string): Promise<Client> {
  const response = await exports.default.fetch(
    new Request(`https://worker.test/v1/rooms/${code}/ws?v=1`, {
      headers: { Upgrade: "websocket" },
    }),
  );
  expect(response.status).toBe(101);
  const ws = response.webSocket;
  expect(ws).toBeTruthy();
  const messages: ServerMessage[] = [];
  const client: Client = {
    ws: ws!,
    messages,
    close: null,
    async waitForMessage(predicate = () => true) {
      return await until(
        () => messages.find(predicate),
        "server message",
      );
    },
    async waitForClose() {
      return await until(() => client.close, "socket close");
    },
  };
  ws!.addEventListener("message", (event) => {
    messages.push(JSON.parse(String((event as MessageEvent).data)));
  });
  ws!.addEventListener("close", (event) => {
    const closeEvent = event as CloseEvent;
    client.close = { code: closeEvent.code, reason: closeEvent.reason };
  });
  ws!.accept();
  clients.push(client);
  return client;
}

function send(client: Client, frame: unknown): void {
  const text = typeof frame === "string" ? frame : JSON.stringify(frame);
  client.ws.send(text);
}

function auth(client: Client, token: string): void {
  send(client, { type: "auth", token });
}

async function until<T>(
  check: () => T | false | null | undefined | Promise<T | false | null | undefined>,
  label: string,
  timeoutMs = 3000,
): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - start > timeoutMs) {
      throw new Error(`Timed out waiting for ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function roomStub(code: string) {
  return env.ROOM.get(env.ROOM.idFromName(code));
}

async function createRoom(code: string, creatorId = 100): Promise<void> {
  const result = await roomStub(code).create({
    code,
    creator: user(creatorId),
    language: "pt",
  });
  expect(result).toEqual({ created: true });
}

async function readRoom(code: string): Promise<{
  record: RoomRecord | undefined;
  alarm: number | null;
  keys: string[];
}> {
  return await runInDurableObject(roomStub(code), async (_instance, state) => ({
    record: state.storage.kv.get<RoomRecord>(STATE_KEY),
    alarm: await state.storage.getAlarm(),
    keys: Array.from(state.storage.kv.list()).map(([key]) => key),
  }));
}

async function readAttachments(
  code: string,
): Promise<Array<{ readyState: number; att: SocketAttachment }>> {
  return await runInDurableObject(roomStub(code), (_instance, state) =>
    state.getWebSockets().map((ws) => ({
      readyState: ws.readyState,
      att: ws.deserializeAttachment() as SocketAttachment,
    })),
  );
}

async function patchAttachments(
  code: string,
  predicate: (att: SocketAttachment) => boolean,
  patch: Partial<SocketAttachment>,
): Promise<void> {
  await runInDurableObject(roomStub(code), (_instance, state) => {
    for (const ws of state.getWebSockets()) {
      const att = ws.deserializeAttachment() as SocketAttachment | null;
      if (att && predicate(att)) {
        ws.serializeAttachment({ ...att, ...patch });
      }
    }
  });
}

async function join(
  code: string,
  id: number,
  token = `tok-${id}`,
): Promise<Client> {
  const client = await connectRoom(code);
  auth(client, token);
  await until(async () => {
    const { record } = await readRoom(code);
    return record?.game.seats.find(
      (seat) => seat.id === String(id) && seat.connectionId !== null,
    );
  }, `seat ${id}`);
  return client;
}

afterEach(async () => {
  for (const client of clients) {
    try {
      if (
        client.ws.readyState === WebSocket.OPEN ||
        client.ws.readyState === WebSocket.CONNECTING
      ) {
        client.ws.close(1000, "test done");
      }
    } catch {
      // already closed
    }
  }
  clients.length = 0;
  vi.unstubAllGlobals();
});

describe("Room sockets and seats", () => {
  it("reserves the creator until first admission and keeps no phantom seat", async () => {
    const code = freshCode();
    const fetchSpy = mockGithub();
    await createRoom(code, 101);

    const initial = await readRoom(code);
    expect(initial.record?.creatorId).toBe("101");
    expect(initial.record?.game.seats).toEqual([]);
    expect(initial.record?.game.hostId).toBeNull();
    const cleanupAt = initial.record?.game.cleanupAt;
    expect(initial.alarm).toBe(cleanupAt);

    const stranger = await connectRoom(code);
    const pending = await readAttachments(code);
    expect(pending).toHaveLength(1);
    expect(pending[0].att.authDue).toBeGreaterThan(Date.now());
    expect(pending[0].att.authDue).toBeLessThanOrEqual(
      Date.now() + AUTH_TIMEOUT_MS,
    );
    const withPending = await readRoom(code);
    expect(withPending.record?.game.seats).toEqual([]);
    expect(withPending.record?.game.cleanupAt).toBe(cleanupAt);
    expect(withPending.alarm).toBe(pending[0].att.authDue);

    auth(stranger, "tok-202");
    const denied = await stranger.waitForClose();
    expect(denied.code).toBe(CLOSE_CODE.denied);
    expect(stranger.messages).toContainEqual({
      type: "error",
      code: "forbidden",
    });
    expect((await readRoom(code)).record?.game.seats).toEqual([]);
    expect((await readRoom(code)).record?.creatorId).toBe("101");
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const creator = await connectRoom(code);
    auth(creator, "tok-101");
    const joined = await until(async () => {
      const { record } = await readRoom(code);
      return record?.game.seats.length === 1 ? record : null;
    }, "creator seated");
    expect(joined.creatorId).toBeNull();
    expect(joined.game.hostId).toBe("101");
    expect(joined.game.seats[0].id).toBe("101");
    expect(joined.game.seats[0].connectionId).not.toBeNull();
    expect(joined.game.cleanupAt).toBeNull();
    expect((await readRoom(code)).alarm).toBeNull();

    // After the first join empties the room, the reservation is gone and the
    // next joiner becomes host.
    creator.ws.close(1000, "leave");
    const empty = await until(async () => {
      const { record } = await readRoom(code);
      return record?.game.seats.length === 0 ? record : null;
    }, "empty waiting room");
    expect(empty.game.hostId).toBeNull();
    expect(empty.game.cleanupAt).toBeGreaterThan(Date.now());
    expect((await readRoom(code)).alarm).toBe(empty.game.cleanupAt);

    const next = await connectRoom(code);
    auth(next, "tok-303");
    const reseated = await until(async () => {
      const { record } = await readRoom(code);
      return record?.game.seats.length === 1 ? record : null;
    }, "next joiner");
    expect(reseated.creatorId).toBeNull();
    expect(reseated.game.hostId).toBe("303");
    expect(reseated.game.seats[0].id).toBe("303");
  });

  it("expires staggered login deadlines one at a time and always rearms the earliest", async () => {
    const code = freshCode();
    mockGithub();
    await createRoom(code, 101);

    const first = await connectRoom(code);
    await new Promise((resolve) => setTimeout(resolve, 25));
    const second = await connectRoom(code);

    const attached = await readAttachments(code);
    expect(attached).toHaveLength(2);
    const [att1, att2] = attached
      .map((entry) => entry.att)
      .sort((a, b) => (a.authDue ?? 0) - (b.authDue ?? 0));
    expect(att2.authDue!).toBeGreaterThan(att1.authDue!);
    const { record, alarm } = await readRoom(code);
    expect(alarm).toBe(att1.authDue);
    expect(record?.game.seats).toEqual([]);
    expect(first.close).toBeNull();
    expect(second.close).toBeNull();

    // Running the scheduled alarm early must not expire anything and must
    // restore the same future deadline.
    expect(await runDurableObjectAlarm(roomStub(code))).toBe(true);
    expect(first.close).toBeNull();
    expect(second.close).toBeNull();
    expect((await readRoom(code)).alarm).toBe(att1.authDue);

    await patchAttachments(
      code,
      (att) => att.connectionId === att1.connectionId,
      { authDue: Date.now() - 1 },
    );
    expect(await runDurableObjectAlarm(roomStub(code))).toBe(true);
    expect((await first.waitForClose()).code).toBe(CLOSE_CODE.denied);
    expect(second.close).toBeNull();
    expect((await readRoom(code)).alarm).toBe(att2.authDue);
    const afterFirst = await readAttachments(code);
    expect(
      afterFirst.find((entry) => entry.att.connectionId === att1.connectionId),
    ).toBeUndefined();
    expect(afterFirst).toHaveLength(1);

    await patchAttachments(
      code,
      (att) => att.connectionId === att2.connectionId,
      { authDue: Date.now() - 1 },
    );
    expect(await runDurableObjectAlarm(roomStub(code))).toBe(true);
    expect((await second.waitForClose()).code).toBe(CLOSE_CODE.denied);
    const finalState = await readRoom(code);
    expect(finalState.record?.game.seats).toEqual([]);
    expect(finalState.record?.game.cleanupAt).not.toBeNull();
    expect(finalState.alarm).toBe(finalState.record?.game.cleanupAt);
  });

  it("rejects late and repeated logins without creating seats", async () => {
    const code = freshCode();
    let delayMs = 250;
    let calls = 0;
    const fetchSpy = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      calls += 1;
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const token = (headers.Authorization ?? "").replace(/^Bearer /, "");
      const match = /^tok-(\d+)$/.exec(token);
      const id = match ? Number(match[1]) : 1;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      return githubJson(id);
    });
    vi.stubGlobal("fetch", fetchSpy);
    await createRoom(code, 101);

    // Verification finishes after the auth deadline has passed.
    const late = await connectRoom(code);
    auth(late, "tok-101");
    await until(() => fetchSpy.mock.calls.length === 1, "first verify started");
    const before = await readAttachments(code);
    expect(before[0].att.pending).toBe(true);
    expect(before[0].att.userId).toBeNull();
    await patchAttachments(code, () => true, { authDue: Date.now() - 5 });
    expect((await late.waitForClose()).code).toBe(CLOSE_CODE.denied);
    expect((await readRoom(code)).record?.game.seats).toEqual([]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Verification finishing after the client closed cannot join either.
    fetchSpy.mockClear();
    delayMs = 120;
    const closed = await connectRoom(code);
    auth(closed, "tok-101");
    await until(() => fetchSpy.mock.calls.length === 1, "second verify started");
    closed.ws.close(1000, "gone");
    await until(() => closed.close !== null, "client close");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect((await readRoom(code)).record?.game.seats).toEqual([]);

    // A repeated auth frame while the first attempt is pending is denied
    // and never calls the verifier a second time.
    fetchSpy.mockClear();
    delayMs = 200;
    const repeated = await connectRoom(code);
    auth(repeated, "tok-101");
    await until(() => fetchSpy.mock.calls.length === 1, "third verify started");
    auth(repeated, "tok-101");
    expect((await repeated.waitForClose()).code).toBe(CLOSE_CODE.denied);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect((await readRoom(code)).record?.game.seats).toEqual([]);

    // After a successful login a second auth frame is rejected too.
    delayMs = 20;
    const verified = await join(code, 101);
    expect(
      (await readRoom(code)).record?.game.seats.map((seat) => seat.id),
    ).toEqual(["101"]);
    const callsBefore = fetchSpy.mock.calls.length;
    auth(verified, "tok-101");
    expect((await verified.waitForClose()).code).toBe(CLOSE_CODE.denied);
    expect(fetchSpy.mock.calls.length).toBe(callsBefore);
    await until(async () => {
      const { record } = await readRoom(code);
      return record?.game.seats.length === 0;
    }, "repeated auth unbound seat");
  });

  it("rejects fake and malformed credentials without forwarding and keeps temporary failures retryable", async () => {
    const code = freshCode();
    const fetchSpy = mockGithub();
    await createRoom(code, 101);
    const mutableEnv = env as unknown as Record<string, unknown>;
    mutableEnv.DEV_LOGIN = "1";
    try {
      const attempts: Array<{ frame: string; code: CLOSE_CODE_VALUE }> = [
        { frame: JSON.stringify({ type: "auth", token: "dev:alice" }), code: CLOSE_CODE.denied },
        { frame: JSON.stringify({ type: "auth", token: "dev:" }), code: CLOSE_CODE.denied },
        { frame: JSON.stringify({ type: "auth", token: "" }), code: CLOSE_CODE.denied },
        { frame: JSON.stringify({ type: "auth", token: "has space" }), code: CLOSE_CODE.denied },
        { frame: JSON.stringify({ type: "auth" }), code: CLOSE_CODE.denied },
        { frame: JSON.stringify({ type: "sync" }), code: CLOSE_CODE.denied },
        { frame: "{broken", code: CLOSE_CODE.denied },
      ];
      for (const attempt of attempts) {
        const client = await connectRoom(code);
        send(client, attempt.frame);
        expect((await client.waitForClose()).code).toBe(attempt.code);
        expect(JSON.stringify(client.messages)).not.toContain("dev:alice");
        expect(JSON.stringify(client.messages)).not.toContain("has space");
        expect(JSON.stringify(client.messages)).not.toContain("{broken");
      }
      expect(fetchSpy).not.toHaveBeenCalled();
      expect((await readRoom(code)).record?.game.seats).toEqual([]);
    } finally {
      delete mutableEnv.DEV_LOGIN;
    }

    // GitHub 401 is a denial (4003); 503 is temporary and retryable (1013).
    const deniedCode = freshCode();
    mockGithub(() => new Response("nope", { status: 401 }));
    await createRoom(deniedCode, 101);
    const denied = await connectRoom(deniedCode);
    auth(denied, "tok-secret-marker");
    const deniedClose = await denied.waitForClose();
    expect(deniedClose.code).toBe(CLOSE_CODE.denied);
    expect(denied.messages).toContainEqual({
      type: "error",
      code: "unauthorized",
    });
    expect(JSON.stringify(denied.messages)).not.toContain("tok-secret-marker");
    expect((await readRoom(deniedCode)).record?.game.seats).toEqual([]);

    let fail = true;
    const retryCode = freshCode();
    mockGithub(() =>
      fail ? new Response("down", { status: 503 }) : githubJson(101),
    );
    await createRoom(retryCode, 101);
    const temporary = await connectRoom(retryCode);
    auth(temporary, "tok-101");
    const temporaryClose = await temporary.waitForClose();
    expect(temporaryClose.code).toBe(1013);
    expect(temporary.messages).toContainEqual({
      type: "error",
      code: "internal",
    });
    expect((await readRoom(retryCode)).record?.game.seats).toEqual([]);
    fail = false;
    await join(retryCode, 101);
  });

  it("limits frames, rejects oversized and malformed input and closes floods", async () => {
    const code = freshCode();
    mockGithub();
    await createRoom(code, 101);
    const client = await join(code, 101);

    send(client, JSON.stringify({ type: "leave_room", pad: "x".repeat(5000) }));
    await client.waitForMessage(
      (m) => m.type === "error" && m.code === "bad_request",
    );
    expect(client.close).toBeNull();
    expect((await readRoom(code)).record?.game.seats).toHaveLength(1);

    send(client, "{not-json");
    await until(
      () =>
        client.messages.filter(
          (m) => m.type === "error" && m.code === "bad_request",
        ).length >= 2,
      "malformed error",
    );
    expect(client.close).toBeNull();
    expect((await readRoom(code)).record?.game.seats).toHaveLength(1);

    for (let i = 0; i < 25; i += 1) {
      try {
        send(client, "{}");
      } catch {
        break;
      }
    }
    const closed = await client.waitForClose();
    expect(closed.code).toBe(CLOSE_CODE.flood);
    expect(client.messages).toContainEqual({
      type: "error",
      code: "flooded",
    });
    await until(async () => {
      const { record } = await readRoom(code);
      return record?.game.seats.length === 0;
    }, "flood disconnect unbound seat");
  });

  it("caps seats at ten, replaces full-roster bindings and reconnects into a full room", async () => {
    const code = freshCode();
    mockGithub();
    await createRoom(code, 100);
    const joined: Client[] = [];
    for (let id = 100; id < 110; id += 1) {
      joined.push(await join(code, id));
    }
    let state = await readRoom(code);
    expect(state.record?.game.seats.map((seat) => seat.id)).toEqual(
      Array.from({ length: 10 }, (_, i) => String(100 + i)),
    );
    expect(state.record?.game.hostId).toBe("100");

    const eleventh = await connectRoom(code);
    auth(eleventh, "tok-110");
    expect((await eleventh.waitForClose()).code).toBe(CLOSE_CODE.denied);
    expect(eleventh.messages).toContainEqual({
      type: "error",
      code: "room_full",
    });
    state = await readRoom(code);
    expect(state.record?.game.seats).toHaveLength(10);
    expect(state.record?.game.seats.some((seat) => seat.id === "110")).toBe(false);

    // An existing seat can reconnect while the room is full: the binding is
    // replaced and the old socket closes with 4001.
    const old105 = joined[5];
    const replacement = await connectRoom(code);
    auth(replacement, "tok-105");
    expect((await old105.waitForClose()).code).toBe(CLOSE_CODE.replaced);
    await until(async () => {
      const { record } = await readRoom(code);
      const seat = record?.game.seats.find((s) => s.id === "105");
      return seat && seat.connectionId !== null;
    }, "replaced binding");
    const attachments = await readAttachments(code);
    const seat105 = state.record?.game.seats.find((s) => s.id === "105");
    const newAtt105 = attachments.find(
      (entry) => entry.att.userId === "105",
    )?.att;
    state = await readRoom(code);
    const current105 = state.record?.game.seats.find((s) => s.id === "105");
    expect(current105?.connectionId).not.toBeNull();
    expect(current105?.connectionId).not.toBe(seat105?.connectionId);
    expect(newAtt105?.connectionId).toBe(current105?.connectionId);
    expect(state.record?.game.seats).toHaveLength(10);

    // One seat drops, freeing a slot; the same account can return and fills
    // the roster again, then an eleventh distinct account is still refused.
    joined[3].ws.close(1000, "drop");
    await until(async () => {
      const { record } = await readRoom(code);
      return record?.game.seats.length === 9;
    }, "seat dropped");
    await join(code, 103);
    state = await readRoom(code);
    expect(state.record?.game.seats).toHaveLength(10);
    expect(state.record?.game.hostId).toBe("100");
    const extra = await connectRoom(code);
    auth(extra, "tok-111");
    expect((await extra.waitForClose()).code).toBe(CLOSE_CODE.denied);
    expect(extra.messages).toContainEqual({
      type: "error",
      code: "room_full",
    });
  });

  it("ignores stale messages, closes and errors after replacement and unbinds only its own seat", async () => {
    const code = freshCode();
    mockGithub();
    await createRoom(code, 101);
    const first = await join(code, 101);
    const second = await join(code, 202);
    const before = await readRoom(code);
    const oldConn = before.record?.game.seats.find((s) => s.id === "101")
      ?.connectionId;
    expect(oldConn).toBeTruthy();

    const replacement = await connectRoom(code);
    auth(replacement, "tok-101");
    expect((await first.waitForClose()).code).toBe(CLOSE_CODE.replaced);
    const after = await until(async () => {
      const { record } = await readRoom(code);
      const seat = record?.game.seats.find((s) => s.id === "101");
      return seat?.connectionId && seat.connectionId !== oldConn
        ? record
        : null;
    }, "replacement bound");
    const newConn = after.game.seats.find((s) => s.id === "101")
      ?.connectionId;
    expect(after.game.seats).toHaveLength(2);
    const secondConn = after.game.seats.find((s) => s.id === "202")
      ?.connectionId;

    // A stale message on the old binding cannot act or unbind the new one.
    const staleAttachment: SocketAttachment = {
      connectionId: oldConn!,
      matchId: after.game.matchId,
      authDue: null,
      userId: "101",
      pending: false,
      attempted: true,
      expired: false,
      rateStart: Date.now(),
      rateCount: 0,
    };
    await runInDurableObject(roomStub(code), async (instance, state) => {
      const methods = instance as unknown as {
        webSocketMessage: (ws: WebSocket, msg: string) => Promise<void>;
        webSocketClose: (
          ws: WebSocket,
          code: number,
          reason: string,
          clean: boolean,
        ) => Promise<void>;
        webSocketError: (ws: WebSocket, error: unknown) => Promise<void>;
      };
      const fake = {
        readyState: 1,
        deserializeAttachment: () => ({ ...staleAttachment }),
        serializeAttachment: () => {},
        close: () => {},
      } as unknown as WebSocket;
      await methods.webSocketMessage(
        fake,
        JSON.stringify({ type: "leave_room" }),
      );
      await methods.webSocketClose(fake, 1000, "stale", true);
      await methods.webSocketError(fake, new Error("stale error"));
      const record = state.storage.kv.get<RoomRecord>(STATE_KEY);
      expect(record?.game.seats).toHaveLength(2);
      expect(
        record?.game.seats.find((s) => s.id === "101")?.connectionId,
      ).toBe(newConn);
      expect(
        record?.game.seats.find((s) => s.id === "202")?.connectionId,
      ).toBe(secondConn);
    });

    expect(replacement.close).toBeNull();
    expect(second.close).toBeNull();
    expect((await readRoom(code)).record?.game.hostId).toBe("101");

    // A normal disconnect of one seat leaves the other binding intact.
    second.ws.close(1000, "bye");
    const remaining = await until(async () => {
      const { record } = await readRoom(code);
      return record?.game.seats.length === 1 ? record : null;
    }, "second removed");
    expect(remaining.game.seats[0].id).toBe("101");
    expect(remaining.game.seats[0].connectionId).toBe(newConn);
    expect(remaining.game.hostId).toBe("101");

    // leave_room removes a waiting seat, resets cleanup and closes cleanly.
    send(replacement, { type: "leave_room" });
    const leftClose = await replacement.waitForClose();
    expect(leftClose.code).toBe(1000);
    const leftRoom = await until(async () => {
      const { record } = await readRoom(code);
      return record?.game.seats.length === 0 ? record : null;
    }, "leave removes seat");
    expect(leftRoom.game.hostId).toBeNull();
    expect(leftRoom.game.cleanupAt).not.toBeNull();
    expect((await readRoom(code)).alarm).toBe(leftRoom.game.cleanupAt);
  });

  it("deletes due empty rooms even with pending sockets and reconciles missing sockets on entry", async () => {
    const code = freshCode();
    mockGithub();
    await createRoom(code, 101);
    const pending = await connectRoom(code);
    const beforeDelete = await readRoom(code);
    expect(beforeDelete.record?.game.seats).toEqual([]);
    expect(beforeDelete.record?.game.cleanupAt).not.toBeNull();
    const cleanupAt = beforeDelete.record!.game.cleanupAt!;
    await runInDurableObject(roomStub(code), async (_instance, state) => {
      const record = state.storage.kv.get<RoomRecord>(STATE_KEY)!;
      record.game.cleanupAt = Date.now() - 1000;
      state.storage.kv.put(STATE_KEY, record);
    });
    expect(await runDurableObjectAlarm(roomStub(code))).toBe(true);
    expect((await pending.waitForClose()).code).toBe(CLOSE_CODE.gone);
    const after = await readRoom(code);
    expect(after.record).toBeUndefined();
    expect(after.keys).toEqual([]);
    expect(after.alarm).toBeNull();
    expect(cleanupAt).toBeGreaterThan(Date.now() - 60_000);

    // With two authenticated seats lost by a close-force eviction, the next
    // entry reconciles both through the disconnect rules in one pass.
    const lostCode = freshCode();
    await createRoom(lostCode, 100);
    await join(lostCode, 100);
    await join(lostCode, 200);
    const lostBefore = await readRoom(lostCode);
    expect(lostBefore.record?.game.seats).toHaveLength(2);
    await evictDurableObject(roomStub(lostCode), { webSockets: "close" });
    const joiner = await connectRoom(lostCode);
    const reconciled = await until(async () => {
      const { record } = await readRoom(lostCode);
      return record?.game.seats.length === 0 ? record : null;
    }, "missing sockets reconciled");
    expect(reconciled.game.hostId).toBeNull();
    expect(reconciled.game.cleanupAt).toBeGreaterThan(Date.now());
    const afterReconcile = await readRoom(lostCode);
    const pendingAfter = await readAttachments(lostCode);
    expect(pendingAfter).toHaveLength(1);
    expect(pendingAfter[0].att.userId).toBeNull();
    expect(afterReconcile.alarm).toBe(
      Math.min(
        reconciled.game.cleanupAt!,
        pendingAfter[0].att.authDue!,
      ),
    );
    auth(joiner, "tok-300");
    await until(async () => {
      const { record } = await readRoom(lostCode);
      return record?.game.seats.some((s) => s.id === "300");
    }, "joiner seated after reconcile");
  });

  it("keeps attachments and deadlines across hibernation eviction", async () => {
    const code = freshCode();
    mockGithub();
    await createRoom(code, 101);
    const client = await join(code, 101);
    const seeded = await readAttachments(code);
    expect(seeded).toHaveLength(1);
    const conn = seeded[0].att.connectionId;
    expect(seeded[0].att.userId).toBe("101");
    expect(seeded[0].att.authDue).toBeNull();
    const beforeEvict = await readRoom(code);

    await evictDurableObject(roomStub(code), { webSockets: "hibernate" });
    expect(client.close).toBeNull();
    const evictedState = await readRoom(code);
    expect(evictedState.record).toEqual(beforeEvict.record);
    const afterEvict = await readAttachments(code);
    expect(afterEvict[0].att.connectionId).toBe(conn);
    expect(afterEvict[0].att.userId).toBe("101");
    expect(afterEvict[0].att.authDue).toBeNull();

    // A frame after eviction still resolves through the saved attachment.
    send(client, { type: "leave_room" });
    expect((await client.waitForClose()).code).toBe(1000);
    await until(async () => {
      const { record } = await readRoom(code);
      return record?.game.seats.length === 0;
    }, "leave after hibernate");

    // A pending auth deadline survives eviction and still lets the socket
    // authenticate while the deadline is in the future.
    const pendingCode = freshCode();
    await createRoom(pendingCode, 101);
    const pending = await connectRoom(pendingCode);
    const pendingBefore = await readAttachments(pendingCode);
    const pendingRecord = await readRoom(pendingCode);
    expect(pendingRecord.alarm).toBe(pendingBefore[0].att.authDue);
    await evictDurableObject(roomStub(pendingCode), { webSockets: "hibernate" });
    const pendingAfter = await readAttachments(pendingCode);
    expect(pendingAfter[0].att.authDue).toBe(pendingBefore[0].att.authDue);
    expect((await readRoom(pendingCode)).alarm).toBe(
      pendingBefore[0].att.authDue,
    );
    auth(pending, "tok-101");
    await until(async () => {
      const { record } = await readRoom(pendingCode);
      return record?.game.seats.some((s) => s.id === "101");
    }, "auth after hibernate");
    expect(pending.close).toBeNull();
  });

  it("counts the 4 KiB frame limit in UTF-8 bytes and rejects binary frames", async () => {
    const code = freshCode();
    const github = mockGithub();
    await createRoom(code, 501);
    const client = await connectRoom(code);

    const oversizedToken = "€".repeat(2000);
    const textFrame = JSON.stringify({ type: "auth", token: oversizedToken });
    expect(new TextEncoder().encode(textFrame).length).toBeGreaterThan(4096);
    expect(textFrame.length).toBeLessThan(4096);
    send(client, textFrame);

    const firstError = (await client.waitForMessage(
      (message) => message.type === "error",
    )) as ErrorMessage;
    expect(firstError).toEqual({ type: "error", code: "bad_request" });
    expect(github).not.toHaveBeenCalled();
    expect(client.close).toBeNull();

    client.ws.send(new Uint8Array(12).buffer);
    await until(
      () =>
        client.messages.filter((message) => message.type === "error").length >=
        2,
      "binary frame error",
    );
    expect(
      client.messages.filter((message) => message.type === "error").at(-1),
    ).toEqual({ type: "error", code: "bad_request" });

    client.ws.send(new Uint8Array(5000).buffer);
    await until(
      () =>
        client.messages.filter((message) => message.type === "error").length >=
        3,
      "oversized binary frame error",
    );
    expect(
      client.messages.filter((message) => message.type === "error").at(-1),
    ).toEqual({ type: "error", code: "bad_request" });
  });

  it("closes a pending socket when its error-frame send fails and keeps the cleanup alarm", async () => {
    const code = freshCode();
    mockGithub();
    await createRoom(code, 502);
    const client = await connectRoom(code);

    await runInDurableObject(roomStub(code), (_instance, state) => {
      const pending = state.getWebSockets()[0];
      expect(pending).toBeTruthy();
      pending!.send = () => {
        throw new Error("synthetic pending send failure");
      };
    });

    client.ws.send(new Uint8Array([1, 2, 3, 4]).buffer);
    expect((await client.waitForClose()).code).toBe(1011);

    const stored = await readRoom(code);
    expect(stored.record?.game.seats).toEqual([]);
    expect(stored.record?.game.cleanupAt).not.toBeNull();
    expect(stored.alarm).toBe(stored.record?.game.cleanupAt);
  });

  it("closes 4004 and leaves no state when deletion wins during GitHub verification", async () => {
    const code = freshCode();
    await createRoom(code, 900);
    let roomState: DurableObjectState | undefined;
    await runInDurableObject(roomStub(code), (_instance, state) => {
      roomState = state;
    });
    const github = mockGithub(async () => {
      while (roomState?.storage.kv.get(STATE_KEY) !== undefined) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      return githubJson(901);
    });
    const client = await connectRoom(code);
    auth(client, "tok-901");
    await until(() => github.mock.calls.length === 1, "GitHub call started");

    await runInDurableObject(roomStub(code), async (_instance, state) => {
      await state.storage.deleteAll();
    });

    expect((await client.waitForClose()).code).toBe(CLOSE_CODE.gone);
    const after = await readRoom(code);
    expect(after.record).toBeUndefined();
    expect(after.keys).toEqual([]);
    expect(after.alarm).toBeNull();
  });

  it("uses the fixed close reason without echoing peer text", async () => {
    const code = freshCode();
    mockGithub();
    await createRoom(code, 603);
    const client = await join(code, 603);
    const marker = "MARKER-CLOSE-REASON-ROUND2";

    client.ws.close(1000, marker);
    const close = await client.waitForClose();

    expect(close.code).toBe(1000);
    expect(close.reason).toBe("closed");
    expect(close.reason).not.toContain(marker);
  });

  it("unbinds only the seat whose socket reports an error", async () => {
    const code = freshCode();
    mockGithub();
    await createRoom(code, 601);
    await join(code, 601);
    await join(code, 602);

    await runInDurableObject(roomStub(code), async (instance, state) => {
      const socket = state
        .getWebSockets()
        .find(
          (ws) =>
            (ws.deserializeAttachment() as SocketAttachment).userId === "601",
        );
      expect(socket).toBeTruthy();
      const methods = instance as unknown as {
        webSocketError: (ws: WebSocket, error: unknown) => Promise<void>;
      };
      await methods.webSocketError(socket!, new Error("synthetic socket error"));
    });

    const record = await until(async () => {
      const { record: current } = await readRoom(code);
      const seats = current?.game.seats ?? [];
      const remaining = seats[0];
      return seats.length === 1 &&
        remaining?.id === "602" &&
        remaining.connectionId !== null
        ? current
        : null;
    }, "only erroring waiting seat removed");
    expect(record.game.seats).toHaveLength(1);
    expect(record.game.seats[0].id).toBe("602");
  });

  it("does not let an old match attachment read or act after code reuse", async () => {
    const code = freshCode();
    mockGithub();
    await createRoom(code, 701);
    const oldClient = await join(code, 701);
    const oldRoom = await readRoom(code);
    const oldMatchId = oldRoom.record!.game.matchId;

    oldClient.ws.close(1000, "delete old room");
    await until(async () => {
      const { record } = await readRoom(code);
      return record?.game.seats.length === 0 ? record : null;
    }, "old room empties");
    await runInDurableObject(roomStub(code), (_instance, state) => {
      const record = state.storage.kv.get<RoomRecord>(STATE_KEY)!;
      record.game.cleanupAt = Date.now() - 1;
      state.storage.kv.put(STATE_KEY, record);
    });
    expect(await runDurableObjectAlarm(roomStub(code))).toBe(true);
    expect((await readRoom(code)).record).toBeUndefined();

    await createRoom(code, 701);
    const newClient = await join(code, 701);
    const newRoom = await readRoom(code);
    const newMatchId = newRoom.record!.game.matchId;
    const newAttachment = (await readAttachments(code))[0].att;
    expect(newAttachment.matchId).toBe(newMatchId);

    const oldAttachment: SocketAttachment = {
      ...newAttachment,
      matchId: oldMatchId,
    };
    const sent: string[] = [];
    await runInDurableObject(roomStub(code), async (instance) => {
      const fake = {
        readyState: 1,
        deserializeAttachment: () => ({ ...oldAttachment }),
        serializeAttachment: () => {},
        close: () => {},
        send: (data: string) => {
          sent.push(data);
        },
      } as unknown as WebSocket;
      const methods = instance as unknown as {
        webSocketMessage: (ws: WebSocket, message: string) => Promise<void>;
      };
      await methods.webSocketMessage(fake, JSON.stringify({ type: "sync" }));
      await methods.webSocketMessage(
        fake,
        JSON.stringify({
          type: "start_game",
          matchId: newMatchId,
          round: 0,
          phase: "waiting",
        }),
      );
    });

    expect(sent).toEqual([]);
    const after = await readRoom(code);
    expect(after.record?.game.matchId).toBe(newMatchId);
    expect(after.record?.game.status).toBe("waiting");
    expect(after.record?.game.phase).toBeNull();
    expect(after.record?.game.seats).toHaveLength(1);
    expect(newClient.close).toBeNull();
  });
});

type CLOSE_CODE_VALUE = number;
