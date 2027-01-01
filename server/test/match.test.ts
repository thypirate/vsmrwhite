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
  type GameEndMessage,
  type ServerMessage,
  type Snapshot,
  type UserDTO,
} from "../../shared/protocol";
import type { GameState } from "../src/game/engine";
import type { RecordMatchPayload } from "../src/scoreboard";
import {
  type RoomRecord,
  SCORE_RETRY_MS,
  type SocketAttachment,
  STATE_KEY,
} from "../src/room";

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
let counter = 4200;

function freshCode(): string {
  let n = counter++;
  let code = "MT";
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

function mockGithub(): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const token = (headers.Authorization ?? "").replace(/^Bearer /, "");
      const match = /^tok-(\d+)$/.exec(token);
      return githubJson(match ? Number(match[1]) : 1);
    }),
  );
}

interface Client {
  ws: WebSocket;
  messages: ServerMessage[];
  close: { code: number; reason: string } | null;
  waitForMessage(
    predicate?: (message: ServerMessage) => boolean,
  ): Promise<ServerMessage>;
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
  timeoutMs = 4000,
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

function scoreboardStub() {
  return env.SCOREBOARD.get(env.SCOREBOARD.idFromName("global"));
}

async function createRoom(code: string, creatorId: number): Promise<void> {
  const result = await roomStub(code).create({
    code,
    creator: user(creatorId),
    language: "en",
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

async function patchGame(
  code: string,
  mutate: (game: GameState, record: RoomRecord) => void,
): Promise<void> {
  await runInDurableObject(roomStub(code), (_instance, state) => {
    const record = state.storage.kv.get<RoomRecord>(STATE_KEY);
    if (!record) throw new Error("test room state missing");
    mutate(record.game, record);
    state.storage.kv.put(STATE_KEY, record);
  });
}

async function setRoomAlarm(code: string, alarmAt: number): Promise<void> {
  await runInDurableObject(roomStub(code), (_instance, state) =>
    state.storage.setAlarm(alarmAt),
  );
}

const SCORE_GATE_ENTERED_KEY = "test-scoreboard-gate-entered";
const SCORE_GATE_RELEASE_KEY = "test-scoreboard-gate-release";
const SCORE_GATE_DONE_KEY = "test-scoreboard-gate-done";

async function waitForScoreboardGate(ctx: DurableObjectState): Promise<void> {
  const deadline = Date.now() + 10_000;
  ctx.storage.kv.put(SCORE_GATE_ENTERED_KEY, true);
  while (ctx.storage.kv.get(SCORE_GATE_RELEASE_KEY) !== true) {
    if (Date.now() > deadline) throw new Error("scoreboard gate timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  ctx.storage.kv.put(SCORE_GATE_DONE_KEY, true);
}

async function waitForScoreboardGateEntered(code: string): Promise<void> {
  await until(async () => {
    return await runInDurableObject(roomStub(code), (_instance, state) =>
      state.storage.kv.get(SCORE_GATE_ENTERED_KEY) === true,
    );
  }, "scoreboard gate entered");
}

async function waitForScoreboardGateDone(code: string): Promise<void> {
  await until(async () => {
    return await runInDurableObject(roomStub(code), (_instance, state) =>
      state.storage.kv.get(SCORE_GATE_DONE_KEY) === true,
    );
  }, "scoreboard gate finished");
}

async function releaseScoreboardGate(code: string): Promise<void> {
  await runInDurableObject(roomStub(code), (_instance, state) => {
    state.storage.kv.put(SCORE_GATE_RELEASE_KEY, true);
  });
}

async function join(code: string, id: number): Promise<Client> {
  const client = await connectRoom(code);
  auth(client, `tok-${id}`);
  await until(async () => {
    const { record } = await readRoom(code);
    return record?.game.seats.find(
      (seat) => seat.id === String(id) && seat.connectionId !== null,
    );
  }, `seat ${id}`);
  return client;
}

async function waitForSnapshot(
  client: Client,
  predicate: (snapshot: Snapshot) => boolean = () => true,
): Promise<Snapshot> {
  return await until(() => {
    for (let i = client.messages.length - 1; i >= 0; i -= 1) {
      const message = client.messages[i];
      if (message.type === "snapshot" && predicate(message)) return message;
    }
    return undefined;
  }, "snapshot");
}

function clear(...targets: Client[]): void {
  for (const client of targets) client.messages.length = 0;
}

function stampOf(snapshot: Snapshot): {
  matchId: string;
  round: number;
  phase: Snapshot["phase"];
} {
  return {
    matchId: snapshot.matchId,
    round: snapshot.round,
    phase: snapshot.phase,
  };
}

async function waitBallots(code: string, count: number): Promise<void> {
  await until(async () => {
    const { record } = await readRoom(code);
    return record?.game.ballots.length === count;
  }, `${count} ballots`);
}

interface SendSpyEntry {
  userId: string | null;
  types: string[];
}

async function installSendSpy(code: string): Promise<void> {
  await runInDurableObject(roomStub(code), (_instance, state) => {
    for (const ws of state.getWebSockets()) {
      const spySocket = ws as WebSocket & {
        __mrWhiteSpy?: boolean;
        __mrWhiteSent?: string[];
      };
      if (spySocket.__mrWhiteSpy) continue;
      const originalSend = ws.send.bind(ws);
      spySocket.__mrWhiteSpy = true;
      spySocket.__mrWhiteSent = [];
      ws.send = (data: string | ArrayBuffer) => {
        let type = "binary";
        try {
          type = JSON.parse(String(data)).type as string;
        } catch {
          // Binary or non-JSON frame.
        }
        spySocket.__mrWhiteSent?.push(type);
        return originalSend(data);
      };
    }
  });
}

async function resetSendSpy(code: string): Promise<void> {
  await runInDurableObject(roomStub(code), (_instance, state) => {
    for (const ws of state.getWebSockets()) {
      const spySocket = ws as WebSocket & { __mrWhiteSent?: string[] };
      if (spySocket.__mrWhiteSent) spySocket.__mrWhiteSent.length = 0;
    }
  });
}

async function readSendSpy(code: string): Promise<SendSpyEntry[]> {
  return await runInDurableObject(roomStub(code), (_instance, state) =>
    state.getWebSockets().map((ws) => {
      const att = ws.deserializeAttachment() as SocketAttachment | null;
      const spySocket = ws as WebSocket & { __mrWhiteSent?: string[] };
      return {
        userId: att?.userId ?? null,
        types: [...(spySocket.__mrWhiteSent ?? [])],
      };
    }),
  );
}

interface WriteCounts {
  kvPut: number;
  setAlarm: number;
  deleteAlarm: number;
}

type CountedStorage = DurableObjectStorage & {
  __mrWhitePutCount?: number;
  __mrWhiteSetAlarmCount?: number;
  __mrWhiteDeleteAlarmCount?: number;
  __mrWhiteWriteSpy?: boolean;
  __mrWhiteOrderErrors?: string[];
};

async function installWriteCounter(code: string): Promise<void> {
  await runInDurableObject(roomStub(code), (_instance, state) => {
    const storage = state.storage as CountedStorage;
    if (storage.__mrWhiteWriteSpy) return;
    storage.__mrWhiteWriteSpy = true;
    storage.__mrWhitePutCount = 0;
    storage.__mrWhiteSetAlarmCount = 0;
    storage.__mrWhiteDeleteAlarmCount = 0;
    storage.__mrWhiteOrderErrors = [];
    let alarmCallsSincePut = 0;

    const kv = storage.kv as DurableObjectStorage["kv"] & {
      put: (...args: unknown[]) => Promise<unknown>;
    };
    const originalPut = kv.put.bind(kv);
    kv.put = (...args: unknown[]) => {
      storage.__mrWhitePutCount! += 1;
      alarmCallsSincePut = 0;
      queueMicrotask(() => {
        if (alarmCallsSincePut === 0) {
          storage.__mrWhiteOrderErrors!.push(
            "state put yielded before setAlarm/deleteAlarm",
          );
        }
      });
      return originalPut(...args);
    };

    const originalSetAlarm = storage.setAlarm.bind(storage);
    storage.setAlarm = ((alarm: Date | number) => {
      storage.__mrWhiteSetAlarmCount! += 1;
      alarmCallsSincePut += 1;
      return originalSetAlarm(alarm);
    }) as typeof storage.setAlarm;

    const originalDeleteAlarm = storage.deleteAlarm.bind(storage);
    storage.deleteAlarm = (() => {
      storage.__mrWhiteDeleteAlarmCount! += 1;
      alarmCallsSincePut += 1;
      return originalDeleteAlarm();
    }) as typeof storage.deleteAlarm;
  });
}

async function resetWriteCounter(code: string): Promise<void> {
  await runInDurableObject(roomStub(code), (_instance, state) => {
    const storage = state.storage as CountedStorage;
    storage.__mrWhitePutCount = 0;
    storage.__mrWhiteSetAlarmCount = 0;
    storage.__mrWhiteDeleteAlarmCount = 0;
    storage.__mrWhiteOrderErrors = [];
  });
}

async function readPersistOrderErrors(code: string): Promise<string[]> {
  return await runInDurableObject(roomStub(code), (_instance, state) => {
    const storage = state.storage as CountedStorage;
    return [...(storage.__mrWhiteOrderErrors ?? [])];
  });
}

async function readWriteCounts(code: string): Promise<WriteCounts> {
  return await runInDurableObject(roomStub(code), (_instance, state) => {
    const storage = state.storage as CountedStorage;
    return {
      kvPut: storage.__mrWhitePutCount ?? 0,
      setAlarm: storage.__mrWhiteSetAlarmCount ?? 0,
      deleteAlarm: storage.__mrWhiteDeleteAlarmCount ?? 0,
    };
  });
}

async function expectError(
  client: Client,
  frame: unknown,
  code: string,
): Promise<void> {
  const before = client.messages.filter((m) => m.type === "error").length;
  send(client, frame);
  await until(
    () => client.messages.filter((m) => m.type === "error").length > before,
    `error ${code}`,
  );
  const errors = client.messages.filter(
    (m): m is ErrorMessage => m.type === "error",
  );
  expect(errors[errors.length - 1]).toEqual({ type: "error", code });
}

async function scoreboardPlayerRows(ids: number[]): Promise<unknown[]> {
  return await runInDurableObject(scoreboardStub(), (_instance, state) => {
    const placeholders = ids.map(() => "?").join(", ");
    return state.storage.sql
      .exec(
        `SELECT github_id FROM players WHERE github_id IN (${placeholders})`,
        ...ids.map((id) => String(id)),
      )
      .toArray();
  });
}

async function scoreRows(matchId: string, ids: number[]): Promise<{
  matches: unknown[];
  players: unknown[];
}> {
  return await runInDurableObject(scoreboardStub(), (_instance, state) => {
    const placeholders = ids.map(() => "?").join(", ");
    return {
      matches: state.storage.sql
        .exec("SELECT id FROM matches WHERE id = ?", matchId)
        .toArray(),
      players: state.storage.sql
        .exec(
          `SELECT github_id, username, avatar_url, games_played,
                  games_won_as_civilian, games_won_as_mr_white
           FROM players WHERE github_id IN (${placeholders})
           ORDER BY github_id`,
          ...ids.map((id) => String(id)),
        )
        .toArray(),
    };
  });
}

type ScoreboardHandler = (
  payload: RecordMatchPayload,
) => Promise<unknown> | unknown;

async function installScoreboard(
  code: string,
  makeHandler: (
    ctx: DurableObjectState,
    real: Env["SCOREBOARD"],
  ) => ScoreboardHandler,
): Promise<void> {
  await runInDurableObject(roomStub(code), (instance) => {
    const room = instance as unknown as {
      ctx: DurableObjectState;
      env: Env;
    };
    const real = room.env.SCOREBOARD;
    const handler = makeHandler(room.ctx, real);
    const fake = {
      idFromName(name: string) {
        return name;
      },
      get() {
        return { recordMatch: handler };
      },
    } as unknown as Env["SCOREBOARD"];
    room.env = { ...room.env, SCOREBOARD: fake };
  });
}

async function playToFinished(
  code: string,
  ids: [number, number, number],
  options: { clue?: string; guess?: string } = {},
): Promise<{
  clients: Record<number, Client>;
  matchId: string;
  whiteId: string;
  word: string;
  civilians: number[];
}> {
  const clients: Record<number, Client> = {};
  for (const id of ids) clients[id] = await join(code, id);
  const host = clients[ids[0]];
  const waiting = await waitForSnapshot(
    host,
    (snapshot) => snapshot.phase === "waiting",
  );
  for (const id of ids) clear(clients[id]);
  send(host, { type: "start_game", ...stampOf(waiting) });
  for (const id of ids) {
    await waitForSnapshot(
      clients[id],
      (snapshot) => snapshot.phase === "writing" && snapshot.round === 1,
    );
  }
  const stored = await readRoom(code);
  const game = stored.record!.game;
  const matchId = game.matchId;
  const whiteId = game.whiteId!;
  const word = game.word!;
  const white = clients[Number(whiteId)];
  const civilians = ids.filter((id) => String(id) !== whiteId);
  const writingStamp = { matchId, round: 1, phase: "writing" as const };

  if (options.clue) {
    send(clients[civilians[0]], {
      type: "chat",
      ...writingStamp,
      message: options.clue,
    });
    await until(async () => {
      const { record } = await readRoom(code);
      return record?.game.clues.length === 1;
    }, "clue saved");
  }

  for (const id of ids) clear(clients[id]);
  send(host, { type: "start_vote", ...writingStamp });
  await waitForSnapshot(
    host,
    (snapshot) => snapshot.phase === "voting" && snapshot.round === 1,
  );
  const votingStamp = { matchId, round: 1, phase: "voting" as const };
  for (let i = 0; i < ids.length; i += 1) {
    const voter = ids[i];
    send(clients[voter], {
      type: "vote",
      ...votingStamp,
      targetId:
        String(voter) === whiteId ? String(civilians[0]) : whiteId,
    });
    if (i < ids.length - 1) await waitBallots(code, i + 1);
  }
  for (const id of ids) {
    await waitForSnapshot(clients[id], (snapshot) => snapshot.phase === "guess");
  }
  for (const id of ids) clear(clients[id]);
  send(white, {
    type: "guess_word",
    matchId,
    round: 1,
    phase: "guess",
    word: options.guess ?? "WRONG-2F-GUESS",
  });
  for (const id of ids) {
    await until(
      () =>
        clients[id].messages.some(
          (message) => message.type === "game_end" && message.matchId === matchId,
        ),
      `game_end ${id}`,
    );
  }
  return { clients, matchId, whiteId, word, civilians };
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

describe("Room match alarms and delivery", () => {
  it("keeps the earliest pending-login or phase deadline and re-arms after an early alarm", async () => {
    const code = freshCode();
    mockGithub();
    await createRoom(code, 401);
    const host = await join(code, 401);
    const second = await join(code, 402);
    const third = await join(code, 403);
    const waiting = await waitForSnapshot(
      host,
      (snapshot) => snapshot.phase === "waiting",
    );
    clear(host, second, third);
    send(host, { type: "start_game", ...stampOf(waiting) });
    await waitForSnapshot(third, (s) => s.phase === "writing");

    const futureDeadline = Date.now() + 1500;
    await patchGame(code, (game) => {
      game.deadline = futureDeadline;
    });

    const pending = await connectRoom(code);
    const attached = await readAttachments(code);
    const pendingAtt = attached.find((entry) => entry.att.userId === null)?.att;
    expect(pendingAtt).toBeTruthy();
    expect(pendingAtt!.authDue!).toBeGreaterThan(futureDeadline);

    let stored = await readRoom(code);
    expect(stored.record?.game.phase).toBe("writing");
    expect(stored.alarm).toBe(futureDeadline);

    // Running the scheduled alarm early changes nothing and restores the
    // same earliest deadline.
    expect(await runDurableObjectAlarm(roomStub(code))).toBe(true);
    stored = await readRoom(code);
    expect(stored.record?.game.phase).toBe("writing");
    expect(stored.alarm).toBe(futureDeadline);
    expect(pending.close).toBeNull();

    // The phase deadline is now due and wins over the still-pending login.
    await patchGame(code, (game) => {
      game.deadline = Date.now() - 10;
    });
    expect(await runDurableObjectAlarm(roomStub(code))).toBe(true);
    stored = await readRoom(code);
    expect(stored.record?.game.phase).toBe("voting");
    expect(stored.record?.game.round).toBe(1);
    expect(stored.record?.game.deadline).toBeGreaterThan(Date.now());
    expect(stored.alarm).toBe(pendingAtt!.authDue);

    // Then the pending login expires and the remaining phase deadline is
    // re-armed on its own.
    await patchAttachments(
      code,
      (att) => att.connectionId === pendingAtt!.connectionId,
      { authDue: Date.now() - 1 },
    );
    expect(await runDurableObjectAlarm(roomStub(code))).toBe(true);
    expect((await pending.waitForClose()).code).toBe(CLOSE_CODE.denied);
    stored = await readRoom(code);
    expect(stored.record?.game.phase).toBe("voting");
    expect(stored.alarm).toBe(stored.record?.game.deadline);
  });

  it("advances writing, voting and result on one alarm each and re-arms the next deadline", async () => {
    const code = freshCode();
    mockGithub();
    await createRoom(code, 411);
    const ids = [411, 412, 413, 414];
    const joined: Record<number, Client> = {};
    for (const id of ids) joined[id] = await join(code, id);
    const waiting = await waitForSnapshot(
      joined[411],
      (snapshot) => snapshot.phase === "waiting",
    );
    for (const id of ids) clear(joined[id]);
    send(joined[411], { type: "start_game", ...stampOf(waiting) });
    const writingSnapshots: Record<number, Snapshot> = {};
    for (const id of ids) {
      writingSnapshots[id] = await waitForSnapshot(
        joined[id],
        (s) => s.phase === "writing" && s.round === 1,
      );
    }
    const matchId = writingSnapshots[411].matchId;

    // Writing deadline: 40 s phase transitions to voting.
    await patchGame(code, (game) => {
      game.deadline = Date.now() - 10;
    });
    for (const id of ids) clear(joined[id]);
    expect(await runDurableObjectAlarm(roomStub(code))).toBe(true);
    for (const id of ids) {
      const snapshot = await waitForSnapshot(
        joined[id],
        (s) => s.phase === "voting" && s.round === 1,
      );
      expect(snapshot.deadline).toBeGreaterThan(Date.now());
    }
    let stored = await readRoom(code);
    expect(stored.record?.game.phase).toBe("voting");
    expect(stored.record?.game.deadline).toBeGreaterThan(Date.now());
    expect(stored.alarm).toBe(stored.record?.game.deadline);

    // Three living voters vote out a known civilian; the target still owes
    // a vote, so the early-resolution rule leaves voting open until the
    // alarm resolves at the deadline.
    const whiteId = stored.record!.game.whiteId!;
    const target = stored.record!.game.seats.find(
      (seat) => seat.id !== whiteId,
    )!.id;
    const voters = stored.record!.game.seats
      .map((seat) => seat.id)
      .filter((id) => id !== target);
    const votingStamp = { matchId, round: 1, phase: "voting" as const };
    let ballots = 0;
    for (const voterId of voters) {
      clear(joined[Number(voterId)]);
      send(joined[Number(voterId)], {
        type: "vote",
        ...votingStamp,
        targetId: target,
      });
      ballots += 1;
      await waitBallots(code, ballots);
    }
    stored = await readRoom(code);
    expect(stored.record?.game.phase).toBe("voting");
    expect(stored.record?.game.ballots).toHaveLength(3);
    expect(stored.record?.game.lastResult).toBeNull();

    await patchGame(code, (game) => {
      game.deadline = Date.now() - 10;
    });
    for (const id of ids) clear(joined[id]);
    expect(await runDurableObjectAlarm(roomStub(code))).toBe(true);
    for (const id of ids) {
      const snapshot = await waitForSnapshot(
        joined[id],
        (s) => s.phase === "result" && s.round === 1,
      );
      expect(snapshot.lastResult?.eliminatedId).toBe(target);
      expect(snapshot.lastResult?.captured).toBe(false);
      expect(snapshot.lastResult?.ballots).toHaveLength(3);
    }
    stored = await readRoom(code);
    expect(stored.record?.game.phase).toBe("result");
    expect(stored.record?.game.abandonAt).toBeNull();
    expect(stored.record?.game.deadline).toBeGreaterThan(Date.now());
    expect(stored.alarm).toBe(stored.record?.game.deadline);

    // Result phase: 6 s later round 2 starts with the same word and roles.
    const word = stored.record!.game.word;
    await patchGame(code, (game) => {
      game.deadline = Date.now() - 10;
    });
    for (const id of ids) clear(joined[id]);
    expect(await runDurableObjectAlarm(roomStub(code))).toBe(true);
    for (const id of ids) {
      const snapshot = await waitForSnapshot(
        joined[id],
        (s) => s.phase === "writing" && s.round === 2,
      );
      expect(snapshot.word).not.toBeUndefined();
    }
    stored = await readRoom(code);
    expect(stored.record?.game.phase).toBe("writing");
    expect(stored.record?.game.round).toBe(2);
    expect(stored.record?.game.word).toBe(word);
    expect(stored.record?.game.whiteId).toBe(whiteId);
    expect(stored.record?.game.lastResult).toBeNull();
    expect(stored.record?.game.deadline).toBeGreaterThan(Date.now());
    expect(stored.alarm).toBe(stored.record?.game.deadline);
  });

  it("plays a full three-player match with private snapshots, chat, typing, votes, guess and one game_end per seat", async () => {
    const code = freshCode();
    mockGithub();
    await createRoom(code, 421);
    const host = await join(code, 421);
    const second = await join(code, 422);
    const third = await join(code, 423);
    const byId: Record<number, Client> = { 421: host, 422: second, 423: third };
    const waiting = await waitForSnapshot(
      host,
      (snapshot) => snapshot.phase === "waiting",
    );
    clear(host, second, third);
    send(host, { type: "start_game", ...stampOf(waiting) });

    const writing: Record<number, Snapshot> = {};
    for (const id of [421, 422, 423]) {
      writing[id] = await waitForSnapshot(
        byId[id],
        (s) => s.phase === "writing" && s.round === 1,
      );
    }
    const matchId = writing[421].matchId;
    const writingStamp = { matchId, round: 1, phase: "writing" as const };
    expect(writing[421].status).toBe("playing");
    expect(writing[421].deadline).toBeGreaterThan(Date.now());
    expect(writing[421].roster).toHaveLength(3);
    expect(writing[421].maxPlayers).toBe(10);
    for (const id of [421, 422, 423]) {
      expect(writing[id].whiteId).toBeNull();
      expect(writing[id].myRole).not.toBeNull();
    }
    const whiteEntry = Object.entries(writing).find(
      ([, snapshot]) => snapshot.myRole === "mr_white",
    );
    expect(whiteEntry).toBeTruthy();
    const whiteId = whiteEntry![0];
    const whiteClient = byId[Number(whiteId)];
    const civilianEntries = Object.entries(writing).filter(
      ([, snapshot]) => snapshot.myRole === "civilian",
    );
    expect(civilianEntries).toHaveLength(2);
    const word = civilianEntries[0][1].word;
    expect(typeof word).toBe("string");
    expect(word!.length).toBeGreaterThan(0);
    expect(civilianEntries[1][1].word).toBe(word);
    expect(whiteEntry![1].word).toBeNull();
    expect(JSON.stringify(whiteEntry![1])).not.toContain(word!);

    // Malformed shapes and stamps are rejected with fixed errors before
    // the engine; a valid stale stamp reaches the engine's wrong_phase.
    clear(second);
    const beforeErrors = second.messages.length;
    await expectError(second, { type: "chat", message: "missing" }, "bad_request");
    await expectError(
      second,
      { type: "chat", message: "bad-round", ...writingStamp, round: "1" },
      "bad_request",
    );
    await expectError(
      second,
      { type: "chat", message: "bad-round", ...writingStamp, round: 1.5 },
      "bad_request",
    );
    await expectError(
      second,
      { type: "chat", message: "bad-phase", ...writingStamp, phase: "nope" },
      "bad_request",
    );
    await expectError(
      second,
      { type: "chat", message: "stale", ...writingStamp, phase: "waiting" },
      "wrong_phase",
    );
    await expectError(
      second,
      { type: "vote", ...writingStamp },
      "bad_request",
    );
    await expectError(
      second,
      { type: "guess_word", ...writingStamp },
      "bad_request",
    );
    await expectError(second, { type: "unknown_action" }, "bad_request");
    const marker = "SYNTHETIC-GUESS-MARKER-7788";
    await expectError(
      second,
      { type: "guess_word", ...writingStamp, word: marker },
      "guess_not_allowed",
    );
    expect(JSON.stringify(second.messages.slice(beforeErrors))).not.toContain(
      marker,
    );
    expect(JSON.stringify(second.messages)).not.toContain("tok-");
    expect(JSON.stringify(second.messages)).not.toContain(word!);
    expect(JSON.stringify(second.messages)).not.toContain(whiteId);
    expect((await readRoom(code)).record?.game.clues).toEqual([]);

    // Clue chat is attributed by the server, trimmed and broadcast.
    clear(host, second, third);
    send(second, { type: "chat", ...writingStamp, message: "  clue-one  " });
    for (const id of [421, 422, 423]) {
      const event = await byId[id].waitForMessage(
        (m) => m.type === "chat_message" && m.message.text === "clue-one",
      );
      expect(event).toMatchObject({
        type: "chat_message",
        message: {
          playerId: "422",
          username: "user422",
          avatarUrl: "https://avatars.example/422.png",
        },
      });
    }
    const saved = await readRoom(code);
    expect(saved.record?.game.clues).toHaveLength(1);
    expect(saved.record?.game.clues[0].text).toBe("clue-one");

    // Typing events relay to every current seat.
    clear(host, second, third);
    send(second, { type: "typing_start", ...writingStamp });
    for (const id of [421, 422, 423]) {
      expect(
        await byId[id].waitForMessage(
          (m) =>
            m.type === "typing" &&
            m.userId === "422" &&
            m.username === "user422",
        ),
      ).toBeTruthy();
    }
    clear(host, second, third);
    send(second, { type: "typing_stop", ...writingStamp });
    for (const id of [421, 422, 423]) {
      expect(
        await byId[id].waitForMessage(
          (m) => m.type === "stop_typing" && m.userId === "422",
        ),
      ).toBeTruthy();
    }

    // Sync returns a fresh private snapshot with the stored clue.
    clear(second);
    send(second, { type: "sync" });
    const synced = await waitForSnapshot(
      second,
      (s) => s.phase === "writing" && s.clues.some((c) => c.text === "clue-one"),
    );
    expect(synced.myRole).toBe(writing[422].myRole);

    // Only the host starts voting.
    clear(second);
    await expectError(
      second,
      { type: "start_vote", ...writingStamp },
      "not_host",
    );
    expect((await readRoom(code)).record?.game.phase).toBe("writing");
    clear(host, second, third);
    send(host, { type: "start_vote", ...writingStamp });
    const voting: Record<number, Snapshot> = {};
    for (const id of [421, 422, 423]) {
      voting[id] = await waitForSnapshot(
        byId[id],
        (s) => s.phase === "voting" && s.round === 1,
      );
      expect(voting[id].deadline).toBeGreaterThan(Date.now());
    }
    const votingStamp = { matchId, round: 1, phase: "voting" as const };

    // A non-resolving vote is private: only the voter gets a snapshot. The
    // other sockets must not receive a live tally update.
    const civAId = civilianEntries[0][0];
    const civBId = civilianEntries[1][0];
    await installSendSpy(code);
    clear(host, second, third);
    await resetSendSpy(code);
    send(byId[Number(civAId)], {
      type: "vote",
      ...votingStamp,
      targetId: whiteId,
    });
    await waitBallots(code, 1);
    const voterSnapshot = await waitForSnapshot(
      byId[Number(civAId)],
      (s) => s.phase === "voting" && s.myVote === whiteId,
    );
    expect(voterSnapshot.lastResult).toBeNull();
    expect(voterSnapshot.whiteId).toBeNull();
    expect(JSON.stringify(voterSnapshot)).not.toContain("ballots");

    const voteSends = await readSendSpy(code);
    const snapshotSends = voteSends.flatMap((entry) =>
      entry.types
        .filter((type) => type === "snapshot")
        .map(() => entry.userId),
    );
    expect(snapshotSends).toEqual([civAId]);
    for (const id of [421, 422, 423]) {
      if (String(id) === civAId) {
        expect(byId[id].messages).toHaveLength(1);
        expect(byId[id].messages[0].type).toBe("snapshot");
      } else {
        expect(byId[id].messages).toHaveLength(0);
      }
    }

    clear(host, second, third);
    send(byId[Number(civBId)], {
      type: "vote",
      ...votingStamp,
      targetId: whiteId,
    });
    await waitBallots(code, 2);
    expect((await readRoom(code)).record?.game.phase).toBe("voting");

    // White's vote completes all three ballots and captures White.
    clear(host, second, third);
    send(whiteClient, {
      type: "vote",
      ...votingStamp,
      targetId: civAId,
    });
    const guess: Record<number, Snapshot> = {};
    for (const id of [421, 422, 423]) {
      guess[id] = await waitForSnapshot(
        byId[id],
        (s) => s.phase === "guess" && s.round === 1,
      );
      expect(guess[id].lastResult).toMatchObject({
        eliminatedId: whiteId,
        captured: true,
      });
      expect(guess[id].lastResult?.ballots).toHaveLength(3);
      expect(guess[id].whiteId).toBe(whiteId);
      expect(guess[id].deadline).toBeGreaterThan(Date.now());
    }
    expect(guess[Number(whiteId)].word).toBeNull();
    expect(guess[Number(civAId)].word).toBe(word);
    expect(guess[Number(civBId)].word).toBe(word);
    expect(
      guess[Number(whiteId)].roster.find((p) => p.id === whiteId)?.isAlive,
    ).toBe(false);

    // A civilian guess gets the same fixed refusal; a blank White guess is
    // bad input and does not use White's single try.
    const guessStamp = { matchId, round: 1, phase: "guess" as const };
    clear(byId[Number(civAId)]);
    await expectError(
      byId[Number(civAId)],
      { type: "guess_word", ...guessStamp, word },
      "guess_not_allowed",
    );
    clear(whiteClient);
    await expectError(
      whiteClient,
      { type: "guess_word", ...guessStamp, word: "   " },
      "bad_request",
    );
    let stored = await readRoom(code);
    expect(stored.record?.game.status).toBe("playing");
    expect(stored.record?.game.guessUsed).toBe(false);

    // A wrong final guess ends the match for civilians, with exactly one
    // game_end per current seat and no snapshot or guess echo.
    clear(host, second, third);
    const wrongGuess = "WRONG-GUESS-MARKER-9911";
    send(whiteClient, {
      type: "guess_word",
      ...guessStamp,
      word: wrongGuess,
    });
    for (const id of [421, 422, 423]) {
      await until(
        () =>
          byId[id].messages.some(
            (m) => m.type === "game_end" && m.matchId === matchId,
          ),
        "game_end",
      );
      const ends = byId[id].messages.filter(
        (m): m is GameEndMessage => m.type === "game_end",
      );
      expect(ends).toHaveLength(1);
      expect(ends[0]).toMatchObject({
        winner: "civilians",
        word,
        whiteId,
        round: 1,
      });
      expect(ends[0].lastResult).toMatchObject({
        eliminatedId: whiteId,
        captured: true,
      });
      expect(
        byId[id].messages.some((m) => m.type === "snapshot"),
      ).toBe(false);
      expect(JSON.stringify(byId[id].messages)).not.toContain(wrongGuess);
    }
    stored = await readRoom(code);
    expect(stored.record?.game.status).toBe("finished");
    expect(stored.record?.game.winner).toBe("civilians");
    await until(async () => {
      const { record } = await readRoom(code);
      return record?.game.scoreRetryAt === null;
    }, "finish score saved");
    stored = await readRoom(code);
    expect(stored.record?.game.cleanupAt).toBeNull();
    expect(stored.alarm).toBeNull();
    for (const id of [421, 422, 423]) {
      const ends = byId[id].messages.filter(
        (m): m is GameEndMessage => m.type === "game_end",
      );
      expect(ends).toHaveLength(1);
    }
    const scored = await scoreRows(matchId, [421, 422, 423]);
    expect(scored.matches).toEqual([{ id: matchId }]);
    expect(scored.players).toHaveLength(3);
    for (const row of scored.players as Array<Record<string, unknown>>) {
      expect(row.games_played).toBe(1);
    }

    // Finished sync carries the same outcome privately and never resends
    // game_end; a rejoin also gets a finished snapshot instead of game_end.
    clear(whiteClient);
    send(whiteClient, { type: "sync" });
    const finished = await waitForSnapshot(
      whiteClient,
      (s) => s.phase === "finished",
    );
    expect(finished).toMatchObject({
      status: "finished",
      winner: "civilians",
      word,
      whiteId,
    });
    expect(finished.lastResult).toMatchObject({
      eliminatedId: whiteId,
      captured: true,
    });
    expect(whiteClient.messages.some((m) => m.type === "game_end")).toBe(false);

    const civASocket = byId[Number(civAId)];
    const replacement = await connectRoom(code);
    auth(replacement, `tok-${civAId}`);
    expect((await civASocket.waitForClose()).code).toBe(CLOSE_CODE.replaced);
    const rejoined = await waitForSnapshot(
      replacement,
      (s) => s.phase === "finished",
    );
    expect(rejoined).toMatchObject({
      winner: "civilians",
      word,
      whiteId,
    });
    expect(replacement.messages.some((m) => m.type === "game_end")).toBe(
      false,
    );
  });

  it("unbinds only a dropped seat, keeps its ballot across drop and rejoin, and resumes the vote from stored ballots", async () => {
    const code = freshCode();
    mockGithub();
    await createRoom(code, 431);
    const ids = [431, 432, 433, 434];
    const joined: Record<number, Client> = {};
    for (const id of ids) joined[id] = await join(code, id);
    const waiting = await waitForSnapshot(
      joined[431],
      (snapshot) => snapshot.phase === "waiting",
    );
    for (const id of ids) clear(joined[id]);
    send(joined[431], { type: "start_game", ...stampOf(waiting) });
    const writing = await waitForSnapshot(
      joined[431],
      (s) => s.phase === "writing",
    );
    const matchId = writing.matchId;
    clear(joined[431]);
    send(joined[431], { type: "start_vote", ...stampOf(writing) });
    await waitForSnapshot(joined[431], (s) => s.phase === "voting");
    const votingStamp = { matchId, round: 1, phase: "voting" as const };

    // Host A votes B, then drops. The seat, its life and its ballot stay;
    // host moves to B and the vote stays open.
    for (const id of ids) clear(joined[id]);
    send(joined[431], { type: "vote", ...votingStamp, targetId: "432" });
    await waitBallots(code, 1);
    joined[431].ws.close(1000, "drop");
    await until(async () => {
      const { record } = await readRoom(code);
      const seat = record?.game.seats.find((s) => s.id === "431");
      return (
        record?.game.hostId === "432" &&
        seat?.connectionId === null &&
        seat?.alive === true
      );
    }, "A unbound and host moved");
    let stored = await readRoom(code);
    expect(stored.record?.game.ballots).toHaveLength(1);
    expect(stored.record?.game.phase).toBe("voting");
    for (const id of [432, 433, 434]) {
      const snapshot = await waitForSnapshot(
        joined[id],
        (s) =>
          s.phase === "voting" &&
          s.hostId === "432" &&
          s.roster.find((p) => p.id === "431")?.connected === false,
      );
      expect(snapshot.roster.find((p) => p.id === "431")?.isAlive).toBe(true);
    }

    // A returns on a fresh socket: seat restored, ballot kept, host kept.
    const returning = await connectRoom(code);
    auth(returning, "tok-431");
    const back = await waitForSnapshot(
      returning,
      (s) => s.phase === "voting" && s.myVote === "432",
    );
    expect(back.hostId).toBe("432");
    expect(back.roster.find((p) => p.id === "431")).toMatchObject({
      connected: true,
      isAlive: true,
      isHost: false,
    });
    stored = await readRoom(code);
    expect(stored.record?.game.hostId).toBe("432");
    expect(
      stored.record?.game.seats.find((s) => s.id === "431")?.left,
    ).toBe(false);
    expect(stored.record?.game.ballots).toHaveLength(1);

    // A cannot vote twice after returning.
    clear(returning);
    await expectError(
      returning,
      { type: "vote", ...votingStamp, targetId: "433" },
      "already_voted",
    );

    // B votes C, C votes B and D votes B. A's retained stored ballot counts
    // toward D6 and B is eliminated with all four ballots in the result.
    clear(joined[432]);
    send(joined[432], { type: "vote", ...votingStamp, targetId: "433" });
    await waitBallots(code, 2);
    clear(joined[433]);
    send(joined[433], { type: "vote", ...votingStamp, targetId: "432" });
    await waitBallots(code, 3);
    clear(joined[434]);
    send(joined[434], { type: "vote", ...votingStamp, targetId: "432" });
    await until(async () => {
      const { record } = await readRoom(code);
      return record?.game.lastResult?.eliminatedId === "432";
    }, "B eliminated");
    for (const client of [returning, joined[432], joined[433], joined[434]]) {
      const resolved = await waitForSnapshot(
        client,
        (s) => s.lastResult?.eliminatedId === "432",
      );
      expect(resolved.lastResult?.ballots).toHaveLength(4);
      expect(resolved.lastResult?.ballots).toContainEqual({
        voterId: "431",
        targetId: "432",
      });
    }
    stored = await readRoom(code);
    expect(stored.record?.game.status).toBe("playing");
    expect(stored.record?.game.seats).toHaveLength(4);
    expect(
      stored.record?.game.seats.find((s) => s.id === "432")?.alive,
    ).toBe(false);
    expect(stored.record?.game.hostId).toBe("431");
  });

  it("defers an empty phase into grace and lets a return before abandonAt settle it once", async () => {
    const code = freshCode();
    mockGithub();
    await createRoom(code, 451);
    const ids = [451, 452, 453];
    const joined: Record<number, Client> = {};
    for (const id of ids) joined[id] = await join(code, id);
    const waiting = await waitForSnapshot(
      joined[451],
      (snapshot) => snapshot.phase === "waiting",
    );
    send(joined[451], { type: "start_game", ...stampOf(waiting) });
    await waitForSnapshot(joined[451], (s) => s.phase === "writing");

    for (const id of ids) joined[id].ws.close(1000, "drop");
    await until(async () => {
      const { record } = await readRoom(code);
      return (
        record?.game.phase === "writing" &&
        record.game.seats.every((seat) => seat.connectionId === null)
      );
    }, "all seats dropped");

    const deadline = Date.now() - 1000;
    await patchGame(code, (game) => {
      game.deadline = deadline;
    });
    expect(await runDurableObjectAlarm(roomStub(code))).toBe(true);
    let stored = await readRoom(code);
    expect(stored.record?.game.phase).toBe("writing");
    expect(stored.record?.game.lastResult).toBeNull();
    expect(stored.record?.game.seats.every((seat) => seat.alive)).toBe(true);
    expect(stored.record?.game.abandonAt).toBe(deadline + 60_000);
    expect(stored.alarm).toBe(stored.record?.game.abandonAt);

    // A verified return before abandonAt clears grace and settles the
    // overdue writing deadline once, immediately entering voting.
    const returning = await join(code, 452);
    const settled = await waitForSnapshot(
      returning,
      (s) => s.phase === "voting" && s.round === 1,
    );
    expect(settled.deadline).toBeGreaterThan(Date.now());
    stored = await readRoom(code);
    expect(stored.record?.game.phase).toBe("voting");
    expect(stored.record?.game.abandonAt).toBeNull();
    expect(stored.record?.game.seats).toHaveLength(3);
    expect(stored.record?.game.hostId).toBe("452");
    expect(stored.alarm).toBe(stored.record?.game.deadline);
  });

  it("deletes at or after abandonAt without scoring and abandons on a very late first tick with stale bindings", async () => {
    // Scheduled grace end: a return at/after expiry finds no room and nothing
    // is written to the Scoreboard.
    const codeA = freshCode();
    mockGithub();
    await createRoom(codeA, 461);
    const idsA = [461, 462, 463];
    const joinedA: Record<number, Client> = {};
    for (const id of idsA) joinedA[id] = await join(codeA, id);
    const waitA = await waitForSnapshot(
      joinedA[461],
      (snapshot) => snapshot.phase === "waiting",
    );
    send(joinedA[461], { type: "start_game", ...stampOf(waitA) });
    await waitForSnapshot(joinedA[461], (s) => s.phase === "writing");
    for (const id of idsA) joinedA[id].ws.close(1000, "drop");
    await until(async () => {
      const { record } = await readRoom(codeA);
      return record?.game.seats.every((seat) => seat.connectionId === null);
    }, "all A dropped");
    await patchGame(codeA, (game) => {
      game.deadline = Date.now() - 1000;
    });
    expect(await runDurableObjectAlarm(roomStub(codeA))).toBe(true);
    let storedA = await readRoom(codeA);
    expect(storedA.record?.game.abandonAt).not.toBeNull();
    await patchGame(codeA, (game) => {
      game.abandonAt = Date.now() - 1;
    });
    const late = await exports.default.fetch(
      new Request(`https://worker.test/v1/rooms/${codeA}/ws?v=1`, {
        headers: { Upgrade: "websocket" },
      }),
    );
    expect(late.status).toBe(404);
    storedA = await readRoom(codeA);
    expect(storedA.record).toBeUndefined();
    expect(storedA.keys).toEqual([]);
    expect(storedA.alarm).toBeNull();
    expect(await scoreboardPlayerRows(idsA)).toEqual([]);

    // Very late first tick: all seats still have stored bindings while the
    // sockets were lost by a close-force eviction after the deadline. The
    // missing sockets are reconciled first, then one tick abandons and
    // deletes without scoring.
    const codeB = freshCode();
    await createRoom(codeB, 471);
    const idsB = [471, 472, 473];
    const joinedB: Record<number, Client> = {};
    for (const id of idsB) joinedB[id] = await join(codeB, id);
    const waitB = await waitForSnapshot(
      joinedB[471],
      (snapshot) => snapshot.phase === "waiting",
    );
    send(joinedB[471], { type: "start_game", ...stampOf(waitB) });
    await waitForSnapshot(joinedB[471], (s) => s.phase === "writing");
    await patchGame(codeB, (game) => {
      game.deadline = Date.now() - 120_000;
    });
    await evictDurableObject(roomStub(codeB), { webSockets: "close" });
    const beforeTick = await readRoom(codeB);
    expect(
      beforeTick.record?.game.seats.every(
        (seat) => seat.connectionId !== null,
      ),
    ).toBe(true);
    expect(await runDurableObjectAlarm(roomStub(codeB))).toBe(true);
    const afterTick = await readRoom(codeB);
    expect(afterTick.record).toBeUndefined();
    expect(afterTick.keys).toEqual([]);
    expect(afterTick.alarm).toBeNull();
    expect(await scoreboardPlayerRows(idsB)).toEqual([]);
  });

  it("keeps time moving for a connected eliminated spectator after deadline + 60 s", async () => {
    const code = freshCode();
    mockGithub();
    await createRoom(code, 481);
    const host = await join(code, 481);
    const second = await join(code, 482);
    const third = await join(code, 483);
    const byId: Record<number, Client> = { 481: host, 482: second, 483: third };
    const waiting = await waitForSnapshot(
      host,
      (snapshot) => snapshot.phase === "waiting",
    );
    clear(host, second, third);
    send(host, { type: "start_game", ...stampOf(waiting) });
    const writing = await waitForSnapshot(
      host,
      (s) => s.phase === "writing",
    );
    const matchId = writing.matchId;
    send(host, { type: "start_vote", ...stampOf(writing) });
    const votingSnapshots: Record<number, Snapshot> = {};
    for (const id of [481, 482, 483]) {
      votingSnapshots[id] = await waitForSnapshot(
        byId[id],
        (s) => s.phase === "voting",
      );
    }
    const stored = await readRoom(code);
    const whiteId = stored.record!.game.whiteId!;
    const whiteClient = byId[Number(whiteId)];
    const civilians = [481, 482, 483].filter((id) => String(id) !== whiteId);
    const votingStamp = { matchId, round: 1, phase: "voting" as const };

    send(byId[civilians[0]], {
      type: "vote",
      ...votingStamp,
      targetId: whiteId,
    });
    await waitBallots(code, 1);
    send(byId[civilians[1]], {
      type: "vote",
      ...votingStamp,
      targetId: whiteId,
    });
    await waitBallots(code, 2);
    const civTarget = String(civilians[0]);
    send(whiteClient, {
      type: "vote",
      ...votingStamp,
      targetId: civTarget,
    });
    await waitForSnapshot(whiteClient, (s) => s.phase === "guess");

    // Pin the alarm far in the future while the test drives the deadline
    // backwards. This prevents the real alarm from winning the race under
    // load; runDurableObjectAlarm still executes the due handler immediately.
    const pinnedGuessDeadline = Date.now() + 10 * 60_000;
    await patchGame(code, (game) => {
      game.deadline = pinnedGuessDeadline;
    });
    await setRoomAlarm(code, pinnedGuessDeadline);

    // Both living civilians drop; the eliminated White stays connected as a
    // spectator, so a deadline long past deadline + 60 s still times out to
    // a civilian win instead of abandoning.
    for (const id of civilians) byId[id].ws.close(1000, "drop");
    await until(async () => {
      const { record } = await readRoom(code);
      return record?.game.seats
        .filter((seat) => String(seat.id) !== whiteId)
        .every((seat) => seat.connectionId === null);
    }, "living seats dropped");
    await patchGame(code, (game) => {
      game.deadline = Date.now() - 120_000;
    });
    clear(whiteClient);
    expect(await runDurableObjectAlarm(roomStub(code))).toBe(true);
    const end = (await whiteClient.waitForMessage(
      (m) => m.type === "game_end",
    )) as GameEndMessage;
    expect(end.winner).toBe("civilians");
    const after = await readRoom(code);
    expect(after.record?.game.status).toBe("finished");
    expect(after.record?.game.abandonAt).toBeNull();
    expect(after.record?.game.winner).toBe("civilians");
    expect(after.record?.game.cleanupAt).toBeNull();
  });

  it("sends a finishing rejoin snapshot before the terminal game_end", async () => {
    const code = freshCode();
    mockGithub();
    const ids: [number, number, number] = [1801, 1802, 1803];
    await createRoom(code, ids[0]);
    const clients: Record<number, Client> = {};
    for (const id of ids) clients[id] = await join(code, id);
    const waiting = await waitForSnapshot(
      clients[ids[0]],
      (snapshot) => snapshot.phase === "waiting",
    );
    send(clients[ids[0]], { type: "start_game", ...stampOf(waiting) });
    const writing = await waitForSnapshot(
      clients[ids[0]],
      (snapshot) => snapshot.phase === "writing",
    );
    const matchId = writing.matchId;
    const writingStamp = stampOf(writing);
    send(clients[ids[0]], { type: "start_vote", ...writingStamp });
    await waitForSnapshot(
      clients[ids[0]],
      (snapshot) => snapshot.phase === "voting",
    );
    const stored = await readRoom(code);
    const whiteId = stored.record!.game.whiteId!;
    const civilians = ids.filter((id) => String(id) !== whiteId);
    const votingStamp = { matchId, round: 1, phase: "voting" as const };

    send(clients[civilians[0]], {
      type: "vote",
      ...votingStamp,
      targetId: whiteId,
    });
    await waitBallots(code, 1);
    send(clients[civilians[1]], {
      type: "vote",
      ...votingStamp,
      targetId: whiteId,
    });
    await waitBallots(code, 2);
    send(clients[Number(whiteId)], {
      type: "vote",
      ...votingStamp,
      targetId: String(civilians[0]),
    });
    await waitForSnapshot(
      clients[ids[0]],
      (snapshot) => snapshot.phase === "guess",
    );

    for (const id of ids) clients[id].ws.close(1000, "drop");
    await until(async () => {
      const { record } = await readRoom(code);
      return record?.game.seats.every((seat) => seat.connectionId === null);
    }, "all guess-phase seats dropped");
    await patchGame(code, (game) => {
      game.deadline = Date.now() - 1000;
    });

    const returning = await connectRoom(code);
    auth(returning, "tok-1801");
    const end = (await returning.waitForMessage(
      (message) => message.type === "game_end" && message.matchId === matchId,
    )) as GameEndMessage;

    const snapshotIndex = returning.messages.findIndex(
      (message) => message.type === "snapshot",
    );
    const endIndex = returning.messages.findIndex(
      (message) => message.type === "game_end",
    );
    expect(snapshotIndex).toBeGreaterThanOrEqual(0);
    expect(endIndex).toBeGreaterThan(snapshotIndex);
    const snapshot = returning.messages[snapshotIndex] as Snapshot;
    expect(snapshot.phase).toBe("finished");
    expect(snapshot.status).toBe("finished");
    expect(snapshot.matchId).toBe(matchId);
    expect(snapshot.whiteId).toBe(whiteId);
    expect(snapshot.word).toBe(end.word);
    expect(snapshot.roster).toHaveLength(3);
    expect(snapshot.roster.map((player) => player.username).sort()).toEqual([
      "user1801",
      "user1802",
      "user1803",
    ]);
    expect(
      returning.messages.filter((message) => message.type === "game_end"),
    ).toHaveLength(1);
  });

  it("snapshots a returning player when housekeeping finishes during delayed GitHub auth", async () => {
    const code = freshCode();
    mockGithub();
    const ids: [number, number, number] = [2101, 2102, 2103];
    await createRoom(code, ids[0]);
    const clients: Record<number, Client> = {};
    for (const id of ids) clients[id] = await join(code, id);
    const waiting = await waitForSnapshot(
      clients[ids[0]],
      (snapshot) => snapshot.phase === "waiting",
    );
    send(clients[ids[0]], { type: "start_game", ...stampOf(waiting) });
    const writing = await waitForSnapshot(
      clients[ids[0]],
      (snapshot) => snapshot.phase === "writing",
    );
    const matchId = writing.matchId;
    const writingStamp = stampOf(writing);
    send(clients[ids[0]], { type: "start_vote", ...writingStamp });
    await waitForSnapshot(
      clients[ids[0]],
      (snapshot) => snapshot.phase === "voting",
    );
    const stored = await readRoom(code);
    const whiteId = stored.record!.game.whiteId!;
    const online = clients[Number(whiteId)];
    const droppedIds = ids.filter((id) => String(id) !== whiteId);
    const returningId = droppedIds[0];
    const votingStamp = { matchId, round: 1, phase: "voting" as const };

    for (const voterId of droppedIds) {
      send(clients[voterId], {
        type: "vote",
        ...votingStamp,
        targetId: whiteId,
      });
    }
    await waitBallots(code, 2);
    send(clients[Number(whiteId)], {
      type: "vote",
      ...votingStamp,
      targetId: String(returningId),
    });
    await waitForSnapshot(online, (snapshot) => snapshot.phase === "guess");

    for (const id of droppedIds) clients[id].ws.close(1000, "drop");
    await until(async () => {
      const { record } = await readRoom(code);
      return record?.game.seats
        .filter((seat) => String(seat.id) !== whiteId)
        .every((seat) => seat.connectionId === null);
    }, "dropped players disconnected");

    // Keep the runtime alarm far ahead after upgrade so the alarm cannot finish
    // first. The mocked GitHub call polls this Room's own storage; the test
    // moves the deadline into the past only after verification has started.
    const returning = await connectRoom(code);
    await setRoomAlarm(code, Date.now() + 10 * 60_000);
    let roomState: DurableObjectState | undefined;
    await runInDurableObject(roomStub(code), (_instance, state) => {
      roomState = state;
    });
    clear(online);

    const githubMock = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        const deadlinePast = async (): Promise<boolean> => {
          const record = roomState?.storage.kv.get<RoomRecord>(STATE_KEY);
          const deadline = record?.game.deadline;
          return deadline !== null && deadline !== undefined && deadline <= Date.now();
        };
        while (!(await deadlinePast())) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        // Keep verification pending across the overdue boundary for a moment.
        await new Promise((resolve) => setTimeout(resolve, 600));
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const token = (headers.Authorization ?? "").replace(/^Bearer /, "");
        const match = /^tok-(\d+)$/.exec(token);
        return githubJson(match ? Number(match[1]) : returningId);
      },
    );
    vi.stubGlobal("fetch", githubMock);

    await new Promise((resolve) => setTimeout(resolve, 600));
    auth(returning, `tok-${returningId}`);
    await until(
      () => githubMock.mock.calls.length === 1,
      "delayed GitHub verification started",
    );
    // Give the mock time to enter its storage poll, then make the deadline
    // overdue while GitHub is still checking.
    await new Promise((resolve) => setTimeout(resolve, 50));
    await patchGame(code, (game) => {
      game.deadline = Date.now() - 10;
    });
    const end = (await returning.waitForMessage(
      (message) => message.type === "game_end" && message.matchId === matchId,
    )) as GameEndMessage;

    const snapshotIndex = returning.messages.findIndex(
      (message) => message.type === "snapshot",
    );
    const endIndex = returning.messages.findIndex(
      (message) => message.type === "game_end",
    );
    expect(snapshotIndex).toBeGreaterThanOrEqual(0);
    expect(endIndex).toBeGreaterThan(snapshotIndex);
    expect(
      returning.messages.filter((message) => message.type === "snapshot"),
    ).toHaveLength(1);
    expect(
      returning.messages.filter((message) => message.type === "game_end"),
    ).toHaveLength(1);
    const snapshot = returning.messages[snapshotIndex] as Snapshot;
    expect(snapshot.phase).toBe("finished");
    expect(snapshot.matchId).toBe(matchId);
    expect(snapshot.whiteId).toBe(whiteId);
    expect(snapshot.word).toBe(end.word);

    const onlineEnd = (await online.waitForMessage(
      (message) => message.type === "game_end" && message.matchId === matchId,
    )) as GameEndMessage;
    expect(onlineEnd).toMatchObject({ matchId, winner: end.winner });
    expect(
      online.messages.filter((message) => message.type === "game_end"),
    ).toHaveLength(1);
    expect(
      online.messages.filter((message) => message.type === "snapshot"),
    ).toHaveLength(0);
  });

  it("reconciles a full ten-seat match after close-force eviction and admits every original seat back", async () => {
    const code = freshCode();
    mockGithub();
    const ids = Array.from({ length: 10 }, (_, i) => 700 + i);
    await createRoom(code, ids[0]);
    const first: Record<number, Client> = {};
    for (const id of ids) first[id] = await join(code, id);
    const waiting = await waitForSnapshot(
      first[ids[0]],
      (snapshot) => snapshot.phase === "waiting",
    );
    send(first[ids[0]], { type: "start_game", ...stampOf(waiting) });
    const started = await waitForSnapshot(
      first[ids[0]],
      (s) => s.phase === "writing" && s.roster.length === 10,
    );
    const matchId = started.matchId;
    let stored = await readRoom(code);
    expect(stored.record?.game.seats).toHaveLength(10);
    expect(stored.record?.game.seats.every((seat) => seat.alive)).toBe(true);

    await evictDurableObject(roomStub(code), { webSockets: "close" });
    // The scheduled phase alarm runs early and reconciles all ten missing
    // sockets; the phase is not due yet, so play keeps all ten seats.
    expect(await runDurableObjectAlarm(roomStub(code))).toBe(true);
    stored = await readRoom(code);
    expect(stored.record?.game.seats).toHaveLength(10);
    expect(
      stored.record?.game.seats.every((seat) => seat.connectionId === null),
    ).toBe(true);
    expect(stored.record?.game.status).toBe("playing");
    expect(stored.record?.game.phase).toBe("writing");
    expect(stored.record?.game.hostId).toBeNull();
    expect(stored.record?.game.abandonAt).toBeNull();
    expect(stored.alarm).toBe(stored.record?.game.deadline);

    // Every original player can return into the full room; one seat each.
    const returned: Record<number, Client> = {};
    for (const id of ids) {
      const client = await connectRoom(code);
      auth(client, `tok-${id}`);
      returned[id] = client;
      await waitForSnapshot(
        client,
        (s) => s.phase === "writing" && s.round === 1,
      );
    }
    stored = await readRoom(code);
    expect(stored.record?.game.seats).toHaveLength(10);
    expect(
      stored.record?.game.seats.every((seat) => seat.connectionId !== null),
    ).toBe(true);
    expect(stored.record?.game.hostId).toBe(String(ids[0]));
    const returnedSnap = await waitForSnapshot(
      returned[ids[9]],
      (s) => s.phase === "writing" && s.roster.length === 10,
    );
    expect(returnedSnap.matchId).toBe(matchId);
    expect(returnedSnap.roster.every((player) => player.connected)).toBe(true);

    await patchGame(code, (game) => {
      game.deadline = Date.now() - 10;
    });
    expect(await runDurableObjectAlarm(roomStub(code))).toBe(true);
    stored = await readRoom(code);
    expect(stored.record?.game.phase).toBe("voting");
    expect(stored.record?.game.seats).toHaveLength(10);
    expect(stored.record?.game.seats.every((seat) => seat.alive)).toBe(true);
  });

  it("does not write room state or alarms for transient typing, sync and bad frames", async () => {
    const code = freshCode();
    mockGithub();
    const ids: [number, number, number] = [1701, 1702, 1703];
    await createRoom(code, ids[0]);
    const clients: Record<number, Client> = {};
    for (const id of ids) clients[id] = await join(code, id);
    const waiting = await waitForSnapshot(
      clients[ids[0]],
      (snapshot) => snapshot.phase === "waiting",
    );
    send(clients[ids[0]], { type: "start_game", ...stampOf(waiting) });
    const writing = await waitForSnapshot(
      clients[ids[0]],
      (snapshot) => snapshot.phase === "writing",
    );
    const stamp = stampOf(writing);
    await installWriteCounter(code);

    await resetWriteCounter(code);
    send(clients[ids[1]], { type: "typing_start", ...stamp });
    await clients[ids[0]].waitForMessage(
      (message) => message.type === "typing" && message.userId === "1702",
    );
    expect(await readWriteCounts(code)).toEqual({
      kvPut: 0,
      setAlarm: 0,
      deleteAlarm: 0,
    });

    await resetWriteCounter(code);
    send(clients[ids[1]], { type: "typing_stop", ...stamp });
    await clients[ids[0]].waitForMessage(
      (message) =>
        message.type === "stop_typing" && message.userId === "1702",
    );
    expect(await readWriteCounts(code)).toEqual({
      kvPut: 0,
      setAlarm: 0,
      deleteAlarm: 0,
    });

    await resetWriteCounter(code);
    const beforeSync = clients[ids[1]].messages.length;
    send(clients[ids[1]], { type: "sync" });
    await until(
      () => clients[ids[1]].messages.length > beforeSync,
      "fresh sync reply",
    );
    const syncReply = clients[ids[1]].messages.at(-1);
    expect(syncReply?.type).toBe("snapshot");
    expect((syncReply as Snapshot).phase).toBe("writing");
    expect(await readWriteCounts(code)).toEqual({
      kvPut: 0,
      setAlarm: 0,
      deleteAlarm: 0,
    });

    await resetWriteCounter(code);
    await expectError(
      clients[ids[1]],
      { type: "not_a_real_action", ...stamp },
      "bad_request",
    );
    expect(await readWriteCounts(code)).toEqual({
      kvPut: 0,
      setAlarm: 0,
      deleteAlarm: 0,
    });

    // A durable clue still writes once after the transient frames.
    await resetWriteCounter(code);
    send(clients[ids[1]], {
      type: "chat",
      ...stamp,
      message: "persisted clue",
    });
    await until(async () => {
      const { record } = await readRoom(code);
      return record?.game.clues.some((clue) => clue.text === "persisted clue");
    }, "clue persisted");
    const clueWrites = await readWriteCounts(code);
    expect(clueWrites.kvPut).toBe(1);
    expect(clueWrites.setAlarm).toBe(1);
  });

  it("keeps state put and alarm scheduling in one turn for set and delete", async () => {
    const code = freshCode();
    mockGithub();
    const ids: [number, number, number] = [1751, 1752, 1753];
    await createRoom(code, ids[0]);
    await installWriteCounter(code);

    await playToFinished(code, ids);
    await until(async () => {
      const { record } = await readRoom(code);
      return record?.game.scoreRetryAt === null;
    }, "score saved");
    await until(async () => {
      const { alarm } = await readRoom(code);
      return alarm === null;
    }, "finished connected room clears alarm");

    const counts = await readWriteCounts(code);
    expect(counts.setAlarm).toBeGreaterThan(0);
    expect(counts.deleteAlarm).toBeGreaterThan(0);
    expect(await readPersistOrderErrors(code)).toEqual([]);
  });

  it("unbinds the right seat when a broadcast send fails", async () => {
    const code = freshCode();
    mockGithub();
    const ids: [number, number, number] = [1901, 1902, 1903];
    await createRoom(code, ids[0]);
    const clients: Record<number, Client> = {};
    for (const id of ids) clients[id] = await join(code, id);
    const waiting = await waitForSnapshot(
      clients[ids[0]],
      (snapshot) => snapshot.phase === "waiting",
    );
    send(clients[ids[0]], { type: "start_game", ...stampOf(waiting) });
    const writing = await waitForSnapshot(
      clients[ids[0]],
      (snapshot) => snapshot.phase === "writing",
    );

    await runInDurableObject(roomStub(code), (_instance, state) => {
      const broken = state
        .getWebSockets()
        .find(
          (ws) =>
            (ws.deserializeAttachment() as SocketAttachment).userId === "1902",
        );
      expect(broken).toBeTruthy();
      broken!.send = () => {
        throw new Error("synthetic broadcast send failure");
      };
    });

    send(clients[1901], {
      type: "chat",
      ...stampOf(writing),
      message: "after broken send",
    });

    await until(async () => {
      const { record } = await readRoom(code);
      const brokenSeat = record?.game.seats.find((seat) => seat.id === "1902");
      const otherA = record?.game.seats.find((seat) => seat.id === "1901");
      const otherB = record?.game.seats.find((seat) => seat.id === "1903");
      return (
        brokenSeat?.connectionId === null &&
        otherA?.connectionId !== null &&
        otherB?.connectionId !== null
      );
    }, "failed sender seat reconciled");
    expect((await clients[1902].waitForClose()).code).toBe(1011);

    const after = await readRoom(code);
    expect(after.record?.game.phase).toBe("writing");
    expect(after.alarm).toBe(after.record?.game.deadline);
  });

  it("keeps tokens, words, guesses and White identity out of console output", async () => {
    const consoleCalls: unknown[][] = [];
    const levels = ["log", "info", "warn", "error", "debug"] as const;
    const spies = levels.map((level) => {
      const spy = vi.spyOn(console, level);
      spy.mockImplementation((...args: unknown[]) => {
        consoleCalls.push(args);
      });
      return spy;
    });

    try {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("nope", { status: 401 })),
      );
      const httpResponse = await exports.default.fetch(
        new Request("https://worker.test/v1/session", {
          method: "POST",
          headers: {
            Authorization: "Bearer tok-CONSOLE-SECRET-7D",
            "Content-Type": "application/json",
          },
          body: "{}",
        }),
      );
      expect(httpResponse.status).toBe(401);

      const socketCode = freshCode();
      await createRoom(socketCode, 1950);
      const badSocket = await connectRoom(socketCode);
      auth(badSocket, "tok-CONSOLE-SOCKET-7D");
      expect((await badSocket.waitForClose()).code).toBe(CLOSE_CODE.denied);

      const matchCode = freshCode();
      const ids: [number, number, number] = [1951, 1952, 1953];
      mockGithub();
      await createRoom(matchCode, ids[0]);
      const finished = await playToFinished(matchCode, ids, {
        guess: "CONSOLE-GUESS-SECRET-7D",
      });

      const consoleText = consoleCalls
        .flat()
        .map((value) => {
          if (typeof value === "string") return value;
          try {
            return JSON.stringify(value);
          } catch {
            return String(value);
          }
        })
        .join("\n");
      expect(consoleText).not.toContain("tok-CONSOLE-SECRET-7D");
      expect(consoleText).not.toContain("tok-CONSOLE-SOCKET-7D");
      expect(consoleText).not.toContain("CONSOLE-GUESS-SECRET-7D");
      expect(consoleText).not.toContain(finished.word);
      expect(consoleText).not.toContain(finished.whiteId);
    } finally {
      for (const spy of spies) spy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("round-trips 200 maximum clues with multibyte Unicode through eviction", async () => {
    const code = freshCode();
    mockGithub();
    const ids: [number, number, number, number, number, number, number, number, number, number] = [
      2001, 2002, 2003, 2004, 2005, 2006, 2007, 2008, 2009, 2010,
    ];
    await createRoom(code, ids[0]);
    const clients: Record<number, Client> = {};
    for (const id of ids) clients[id] = await join(code, id);
    const waiting = await waitForSnapshot(
      clients[ids[0]],
      (snapshot) => snapshot.phase === "waiting",
    );
    send(clients[ids[0]], { type: "start_game", ...stampOf(waiting) });
    const writing = await waitForSnapshot(
      clients[ids[0]],
      (snapshot) => snapshot.phase === "writing",
    );
    const stamp = stampOf(writing);
    const clueText = `${"€".repeat(480)}${"😀".repeat(10)}`;
    const maxByteClueText = "€".repeat(500);
    expect(clueText).toHaveLength(500);
    expect(new TextEncoder().encode(clueText).length).toBe(1480);
    expect(maxByteClueText).toHaveLength(500);
    expect(new TextEncoder().encode(maxByteClueText).length).toBe(1500);

    const sendClues = (id: number, count: number) => {
      for (let i = 0; i < count; i += 1) {
        send(clients[id], { type: "chat", ...stamp, message: clueText });
      }
    };
    sendClues(ids[0], 18);
    for (const id of ids.slice(1)) sendClues(id, 19);
    await until(async () => {
      const { record } = await readRoom(code);
      return record?.game.clues.length === 189;
    }, "189 clues persisted");

    const replacement = await join(code, ids[1]);
    for (let i = 0; i < 10; i += 1) {
      send(replacement, { type: "chat", ...stamp, message: clueText });
    }
    send(replacement, {
      type: "chat",
      ...stamp,
      message: maxByteClueText,
    });
    await until(async () => {
      const { record } = await readRoom(code);
      return record?.game.clues.length === 200;
    }, "200 clues persisted");

    const farDeadline = Date.now() + 10 * 60_000;
    await patchGame(code, (game) => {
      game.deadline = farDeadline;
    });
    await setRoomAlarm(code, farDeadline);
    const beforeEviction = await readRoom(code);
    const expectedClues = beforeEviction.record!.game.clues.map(({ id, text }) => ({
      id,
      text,
    }));
    await evictDurableObject(roomStub(code), { webSockets: "close" });

    const stored = await readRoom(code);
    expect(stored.record?.game.seats).toHaveLength(10);
    expect(stored.record?.game.clues).toHaveLength(200);
    expect(stored.record!.game.clues.map(({ id, text }) => ({ id, text }))).toEqual(
      expectedClues,
    );
    expect(expectedClues.filter(({ text }) => text === clueText)).toHaveLength(199);
    expect(
      expectedClues.filter(({ text }) => text === maxByteClueText),
    ).toHaveLength(1);

    const returned = await join(code, ids[2]);
    const snapshot = await waitForSnapshot(
      returned,
      (message) => message.phase === "writing" && message.clues.length === 200,
    );
    expect(snapshot.clues).toHaveLength(200);
    expect(snapshot.clues.map(({ id, text }) => ({ id, text }))).toEqual(
      expectedClues,
    );
  });
});

describe("Room score delivery", () => {
  it("persists the retry reservation and alarm before Scoreboard and clears only that match after acknowledgement", async () => {
    const code = freshCode();
    mockGithub();
    const ids: [number, number, number] = [1101, 1102, 1103];
    await createRoom(code, ids[0]);
    const observations: Array<{
      payload: RecordMatchPayload;
      scoreRetryAt: number | null;
      alarm: number | null;
      endedAt: number | null;
      seats: number;
    }> = [];
    let calls = 0;
    await installScoreboard(code, (ctx) => async (payload) => {
      calls += 1;
      const record = ctx.storage.kv.get<RoomRecord>(STATE_KEY)!;
      observations.push({
        payload,
        scoreRetryAt: record.game.scoreRetryAt,
        alarm: await ctx.storage.getAlarm(),
        endedAt: record.game.endedAt,
        seats: record.game.seats.length,
      });
      return { ok: true, duplicate: false };
    });

    const finished = await playToFinished(code, ids, {
      clue: "SECRET-CLUE-2F-ALPHA",
      guess: "SECRET-GUESS-2F-BETA",
    });
    await until(async () => {
      const { record } = await readRoom(code);
      return record?.game.scoreRetryAt === null;
    }, "score acknowledgement persisted");

    expect(calls).toBe(1);
    expect(observations).toHaveLength(1);
    const observed = observations[0];
    expect(observed.endedAt).not.toBeNull();
    expect(observed.seats).toBe(3);
    expect(observed.scoreRetryAt).not.toBeNull();
    expect(observed.scoreRetryAt!).toBeGreaterThanOrEqual(
      observed.endedAt! + SCORE_RETRY_MS,
    );
    expect(observed.scoreRetryAt!).toBeLessThanOrEqual(
      observed.endedAt! + SCORE_RETRY_MS + 2000,
    );
    expect(observed.alarm).toBe(observed.scoreRetryAt);
    const expectedPlayers = ids.map((id) => ({
      id: String(id),
      username: `user${id}`,
      avatarUrl: `https://avatars.example/${id}.png`,
      role: String(id) === finished.whiteId ? "mr_white" : "civilian",
    }));
    expect(observed.payload).toEqual({
      matchId: finished.matchId,
      winner: "civilians",
      players: expectedPlayers,
    });
    const payloadJson = JSON.stringify(observed.payload);
    expect(payloadJson).not.toContain("SECRET-CLUE-2F-ALPHA");
    expect(payloadJson).not.toContain("SECRET-GUESS-2F-BETA");
    expect(payloadJson).not.toContain('"word"');
    expect(payloadJson).not.toContain('"clues"');

    const stored = await readRoom(code);
    expect(stored.record?.game.status).toBe("finished");
    expect(stored.record?.game.scoreRetryAt).toBeNull();
    expect(stored.record?.game.cleanupAt).toBeNull();
    expect(stored.alarm).toBeNull();
    for (const id of ids) {
      expect(
        finished.clients[id].messages.filter((m) => m.type === "game_end"),
      ).toHaveLength(1);
    }
  });

  it("keeps a lost reply pending, retries after eviction and increments each player once", async () => {
    const code = freshCode();
    mockGithub();
    const ids: [number, number, number] = [1201, 1202, 1203];
    await createRoom(code, ids[0]);
    let firstResult: unknown = null;
    let calls = 0;
    await installScoreboard(code, (_ctx, real) => async (payload) => {
      calls += 1;
      const realStub = real.get(real.idFromName("global"));
      firstResult = await realStub.recordMatch(payload);
      throw new Error("reply lost after successful write");
    });

    const finished = await playToFinished(code, ids, {
      guess: "SECRET-LOST-REPLY-GUESS",
    });
    await until(async () => {
      const { record } = await readRoom(code);
      return (
        calls >= 1 &&
        firstResult !== null &&
        record !== undefined &&
        record.game.scoreRetryAt !== null &&
        record.game.scoreRetryAt > (record.game.endedAt ?? 0) + 30_000
      );
    }, "lost reply reservation");
    expect(calls).toBe(1);
    expect(firstResult).toEqual({ ok: true, duplicate: false });
    const beforeEvict = await readRoom(code);
    expect(beforeEvict.record?.game.status).toBe("finished");
    expect(beforeEvict.alarm).toBe(beforeEvict.record?.game.scoreRetryAt);
    const afterWrite = await scoreRows(finished.matchId, ids);
    expect(afterWrite.matches).toEqual([{ id: finished.matchId }]);
    expect(afterWrite.players).toHaveLength(3);
    for (const row of afterWrite.players as Array<Record<string, unknown>>) {
      expect(row.games_played).toBe(1);
    }
    for (const id of ids) {
      expect(
        finished.clients[id].messages.filter((m) => m.type === "game_end"),
      ).toHaveLength(1);
    }

    await evictDurableObject(roomStub(code), { webSockets: "hibernate" });
    const afterEvict = await readRoom(code);
    expect(afterEvict.record?.game.status).toBe("finished");
    expect(afterEvict.record?.game.scoreRetryAt).toBe(
      beforeEvict.record?.game.scoreRetryAt,
    );
    expect(afterEvict.alarm).toBe(beforeEvict.record?.game.scoreRetryAt);

    await patchGame(code, (game) => {
      game.scoreRetryAt = Date.now() - 1;
    });
    expect(await runDurableObjectAlarm(roomStub(code))).toBe(true);
    await until(async () => {
      const { record } = await readRoom(code);
      return record?.game.scoreRetryAt === null;
    }, "retry acknowledgement");
    const afterRetry = await readRoom(code);
    expect(afterRetry.record?.game.status).toBe("finished");
    const rowsAfterRetry = await scoreRows(finished.matchId, ids);
    expect(rowsAfterRetry.matches).toEqual([{ id: finished.matchId }]);
    expect(rowsAfterRetry.players).toEqual(afterWrite.players);
    for (const id of ids) {
      expect(
        finished.clients[id].messages.filter((m) => m.type === "game_end"),
      ).toHaveLength(1);
    }
  });

  it("keeps the 60 s retry on failure and never deletes an unsaved result", async () => {
    const code = freshCode();
    mockGithub();
    const ids: [number, number, number] = [1301, 1302, 1303];
    await createRoom(code, ids[0]);
    let calls = 0;
    await installScoreboard(code, () => async () => {
      calls += 1;
      throw new Error("scoreboard unavailable");
    });

    const finished = await playToFinished(code, ids);
    await until(async () => {
      const { record } = await readRoom(code);
      return (
        calls >= 1 &&
        record !== undefined &&
        record.game.scoreRetryAt !== null &&
        record.game.scoreRetryAt > (record.game.endedAt ?? 0) + 30_000
      );
    }, "failed score reservation");
    let stored = await readRoom(code);
    const firstRetry = stored.record!.game.scoreRetryAt!;
    expect(firstRetry).toBeGreaterThanOrEqual(
      stored.record!.game.endedAt! + SCORE_RETRY_MS,
    );
    expect(firstRetry).toBeLessThanOrEqual(
      stored.record!.game.endedAt! + SCORE_RETRY_MS + 2000,
    );
    expect(stored.alarm).toBe(firstRetry);
    expect(calls).toBe(1);

    // An early alarm does not retry or move the stored reservation.
    expect(await runDurableObjectAlarm(roomStub(code))).toBe(true);
    expect(calls).toBe(1);
    stored = await readRoom(code);
    expect(stored.record?.game.scoreRetryAt).toBe(firstRetry);
    expect(stored.alarm).toBe(firstRetry);

    // Empty cleanup overdue still cannot delete while the score is pending.
    for (const id of ids) finished.clients[id].ws.close(1000, "drop");
    await until(async () => {
      const { record } = await readRoom(code);
      return (
        record?.game.seats.every((seat) => seat.connectionId === null) &&
        record.game.cleanupAt !== null
      );
    }, "all dropped");
    await patchGame(code, (game) => {
      game.cleanupAt = Date.now() - 1000;
    });
    stored = await readRoom(code);
    expect(stored.record?.game.cleanupAt).toBeLessThan(Date.now());
    expect(stored.record?.game.scoreRetryAt).toBe(firstRetry);
    expect(stored.alarm).toBe(firstRetry);
    expect(await runDurableObjectAlarm(roomStub(code))).toBe(true);
    stored = await readRoom(code);
    expect(stored.record?.game.status).toBe("finished");
    expect(stored.record?.game.cleanupAt).toBeLessThan(Date.now());
    expect(stored.record?.game.scoreRetryAt).toBe(firstRetry);
    expect(stored.alarm).toBe(firstRetry);

    // A due retry that also fails still keeps the room and reserves the
    // next attempt.
    await patchGame(code, (game) => {
      game.scoreRetryAt = Date.now() - 1;
    });
    const retryStartedAt = Date.now();
    expect(await runDurableObjectAlarm(roomStub(code))).toBe(true);
    await until(() => calls >= 2, "second score attempt");
    stored = await readRoom(code);
    expect(stored.record?.game.status).toBe("finished");
    expect(stored.record?.game.cleanupAt).toBeLessThan(Date.now());
    expect(stored.record?.game.scoreRetryAt).not.toBeNull();
    expect(stored.record?.game.scoreRetryAt!).toBeGreaterThanOrEqual(
      retryStartedAt + SCORE_RETRY_MS,
    );
    expect(stored.alarm).toBe(stored.record?.game.scoreRetryAt);
    expect(await scoreRows(finished.matchId, ids)).toEqual({
      matches: [],
      players: [],
    });
    for (const id of ids) {
      expect(
        finished.clients[id].messages.filter((m) => m.type === "game_end"),
      ).toHaveLength(1);
    }
  });

  it("deletes a scored empty room at cleanup and leaves no alarm", async () => {
    const code = freshCode();
    mockGithub();
    const ids: [number, number, number] = [1401, 1402, 1403];
    await createRoom(code, ids[0]);
    const finished = await playToFinished(code, ids);
    await until(async () => {
      const { record } = await readRoom(code);
      return record?.game.scoreRetryAt === null;
    }, "finish score saved");
    let stored = await readRoom(code);
    expect(stored.record?.game.cleanupAt).toBeNull();

    for (const id of ids) finished.clients[id].ws.close(1000, "done");
    await until(async () => {
      const { record } = await readRoom(code);
      return (
        record?.game.seats.every((seat) => seat.connectionId === null) &&
        record.game.cleanupAt !== null
      );
    }, "empty scored room");
    stored = await readRoom(code);
    const cleanupAt = stored.record!.game.cleanupAt!;
    expect(cleanupAt).toBeGreaterThan(Date.now());
    expect(stored.alarm).toBe(cleanupAt);

    await patchGame(code, (game) => {
      game.cleanupAt = Date.now() - 1;
    });
    // Keep the runtime alarm from firing independently before the explicit
    // alarm helper; the helper removes this far-future alarm and runs the due
    // cleanup handler now.
    await setRoomAlarm(code, Date.now() + 10 * 60_000);
    expect(await runDurableObjectAlarm(roomStub(code))).toBe(true);
    stored = await readRoom(code);
    expect(stored.record).toBeUndefined();
    expect(stored.keys).toEqual([]);
    expect(stored.alarm).toBeNull();
    const rows = await scoreRows(finished.matchId, ids);
    expect(rows.matches).toEqual([{ id: finished.matchId }]);
    expect(rows.players).toHaveLength(3);
    for (const row of rows.players as Array<Record<string, unknown>>) {
      expect(row.games_played).toBe(1);
    }
    for (const id of ids) {
      expect(
        finished.clients[id].messages.filter((m) => m.type === "game_end"),
      ).toHaveLength(1);
    }
  });

  it("reloads state after the Scoreboard await before clearing the pending score", async () => {
    const code = freshCode();
    mockGithub();
    const ids: [number, number, number] = [1501, 1502, 1503];
    await createRoom(code, ids[0]);
    await installScoreboard(code, (ctx) => async () => {
      await waitForScoreboardGate(ctx);
      return { ok: true, duplicate: false };
    });

    const finished = await playToFinished(code, ids);
    await waitForScoreboardGateEntered(code);
    for (const id of ids) finished.clients[id].ws.close(1000, "drop");
    await until(async () => {
      const { record } = await readRoom(code);
      return (
        record?.game.seats.every((seat) => seat.connectionId === null) &&
        record.game.cleanupAt !== null
      );
    }, "drops persisted during Scoreboard await");
    const during = await readRoom(code);
    const cleanupAt = during.record!.game.cleanupAt!;
    expect(during.record?.game.scoreRetryAt).not.toBeNull();

    await releaseScoreboardGate(code);
    await until(async () => {
      const { record } = await readRoom(code);
      return record?.game.scoreRetryAt === null;
    }, "score cleared after reload");
    const after = await readRoom(code);
    expect(after.record?.game.status).toBe("finished");
    expect(after.record?.game.scoreRetryAt).toBeNull();
    expect(
      after.record?.game.seats.every((seat) => seat.connectionId === null),
    ).toBe(true);
    expect(after.record?.game.cleanupAt).toBe(cleanupAt);
    expect(after.alarm).toBe(cleanupAt);
    for (const id of ids) {
      expect(
        finished.clients[id].messages.filter((m) => m.type === "game_end"),
      ).toHaveLength(1);
    }
  });

  it("ignores a stale Scoreboard acknowledgement after the pending reservation changes", async () => {
    const code = freshCode();
    mockGithub();
    const ids: [number, number, number] = [1601, 1602, 1603];
    await createRoom(code, ids[0]);
    await installScoreboard(code, (ctx) => async () => {
      await waitForScoreboardGate(ctx);
      return { ok: true, duplicate: false };
    });

    await playToFinished(code, ids);
    await waitForScoreboardGateEntered(code);
    let moved = 0;
    await patchGame(code, (game) => {
      moved = (game.scoreRetryAt ?? 0) + 5000;
      game.scoreRetryAt = moved;
    });
    await releaseScoreboardGate(code);
    await waitForScoreboardGateDone(code);
    // The stale response must not overwrite the newer reservation.
    const after = await readRoom(code);
    expect(after.record?.game.status).toBe("finished");
    expect(after.record?.game.scoreRetryAt).toBe(moved);
    expect(after.record?.game.cleanupAt).toBeNull();
  });
});
