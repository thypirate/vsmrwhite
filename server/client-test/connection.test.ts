import { describe, expect, it, vi } from "vitest";
import { MrWhiteConnection } from "../../webview-ui/src/connection";
import type {
  ServerMessage,
  SessionResponse,
} from "../../shared/protocol";

const endpoints = {
  httpOrigin: "https://mr-white.example",
  wsOrigin: "wss://mr-white.example",
};

class FakeSocket {
  readonly readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event: { code: number; reason?: string }) => void) | null =
    null;
  sent: string[] = [];

  constructor(readonly url: string) {}

  send(data: string) {
    this.sent.push(data);
  }

  close = vi.fn();

  open() {
    this.onopen?.();
  }

  message(message: ServerMessage | { type: "error"; code: string }) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }

  rawMessage(data: unknown) {
    this.onmessage?.({ data: data });
  }

  closeFromServer(code: number, reason = "") {
    this.onclose?.({ code, reason });
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const session: SessionResponse = {
  user: {
    id: "1",
    githubId: "1",
    username: "test",
    avatarUrl: "https://avatars.githubusercontent.com/u/1",
  },
  leaderboard: [],
};

function harness() {
  const sockets: FakeSocket[] = [];
  const timers = new Map<
    ReturnType<typeof setTimeout>,
    { callback: () => void; delay: number }
  >();
  let nextTimer = 1;
  const events = {
    messages: vi.fn(),
    statuses: vi.fn(),
    errors: vi.fn(),
    exits: vi.fn(),
    tokenCleared: vi.fn(),
    roomRetrying: vi.fn(),
  };
  const fetch =
    vi.fn<(input: string, init: RequestInit) => Promise<Response>>(
      async () => jsonResponse(session),
    );
  const connection = new MrWhiteConnection(
    endpoints,
    {
      onMessage: events.messages,
      onStatus: events.statuses,
      onError: events.errors,
      onRoomExit: events.exits,
      onTokenCleared: events.tokenCleared,
      onRoomRetrying: events.roomRetrying,
    },
    {
      createSocket: (url) => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        return socket;
      },
      fetch: fetch as typeof globalThis.fetch,
      setTimer: (callback, delay) => {
        const id = nextTimer as unknown as ReturnType<typeof setTimeout>;
        nextTimer += 1;
        timers.set(id, { callback, delay });
        return id;
      },
      clearTimer: (id) => {
        timers.delete(id);
      },
      random: () => 0.5,
    },
  );

  return {
    connection,
    sockets,
    timers,
    events,
    fetch,
    runTimers() {
      const pending = [...timers.values()];
      timers.clear();
      for (const timer of pending) timer.callback();
    },
  };
}

describe("HTTP transport", () => {
  it("reports current login progress and returns the button to idle", async () => {
    const h = harness();
    const response = deferred<Response>();
    h.fetch.mockImplementationOnce(() => response.promise);

    const login = h.connection.login("token");
    expect(h.events.statuses).toHaveBeenCalledWith("connecting");
    response.resolve(jsonResponse({ error: "internal" }, 503));
    await expect(login).resolves.toBeNull();
    expect(h.events.statuses).toHaveBeenLastCalledWith("disconnected");
  });

  it("does not let an old login end a newer login state", async () => {
    const h = harness();
    const first = deferred<Response>();
    const second = deferred<Response>();
    h.fetch
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);

    const oldLogin = h.connection.login("old");
    const newLogin = h.connection.login("new");
    first.resolve(jsonResponse({ error: "internal" }, 503));
    await expect(oldLogin).resolves.toBeNull();
    expect(h.events.statuses).toHaveBeenCalledTimes(2);
    expect(h.events.statuses).not.toHaveBeenLastCalledWith("disconnected");

    second.resolve(jsonResponse(session));
    await expect(newLogin).resolves.toEqual(session);
  });

  it("sends the token only in Authorization to the fixed origin", async () => {
    const h = harness();
    const marker = "synthetic-token-marker";

    await expect(h.connection.login(marker)).resolves.toEqual(session);

    const [url, init] = h.fetch.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe("https://mr-white.example/v1/session");
    expect(url).not.toContain(marker);
    expect(init.redirect).toBe("error");
    expect(init.credentials).toBe("omit");
    expect(init.headers).toEqual({ Authorization: `Bearer ${marker}` });
    expect(h.sockets).toHaveLength(0);
  });

  it("sanitizes failed and redirected HTTP calls", async () => {
    const h = harness();
    const marker = "synthetic-secret-marker";
    h.fetch.mockRejectedValueOnce(
      new Error(`redirected request containing ${marker}`),
    );

    await expect(h.connection.login(marker)).resolves.toBeNull();

    expect(h.events.errors).toHaveBeenCalledWith("request_failed");
    expect(JSON.stringify(h.events.errors.mock.calls)).not.toContain(marker);
  });

  it("ignores stale HTTP results, including stale 401 responses", async () => {
    const h = harness();
    const first = deferred<Response>();
    const second = deferred<Response>();
    h.fetch
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);

    const oldResult = h.connection.login("old-marker");
    const newResult = h.connection.login("new-marker");
    first.resolve(jsonResponse({ error: "unauthorized" }, 401));
    second.resolve(jsonResponse(session));

    await expect(oldResult).resolves.toBeNull();
    await expect(newResult).resolves.toEqual(session);
    expect(h.events.tokenCleared).not.toHaveBeenCalled();
    await h.connection.createRoom("pt");
    expect(h.fetch.mock.calls[2][1].headers).toMatchObject({
      Authorization: "Bearer new-marker",
    });
  });

  it("clears the token only for a current HTTP 401", async () => {
    const h = harness();
    await h.connection.login("current-marker");
    h.fetch.mockResolvedValueOnce(jsonResponse({ error: "unauthorized" }, 401));

    await expect(h.connection.createRoom("pt")).resolves.toBeNull();

    expect(h.events.tokenCleared).toHaveBeenCalledOnce();
    expect(h.events.tokenCleared).toHaveBeenCalledWith("http_unauthorized");
    expect(h.connection.connectRoom("ABCDEF")).toBe(false);
  });

  it("aborts an HTTP request after ten seconds", async () => {
    const h = harness();
    h.fetch.mockImplementationOnce(
      (_input: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new Error("abort")), {
            once: true,
          });
        }),
    );

    const result = h.connection.login("token");
    expect([...h.timers.values()]).toEqual([
      expect.objectContaining({ delay: 10_000 }),
    ]);
    h.runTimers();

    await expect(result).resolves.toBeNull();
    expect(h.events.errors).toHaveBeenCalledWith("request_failed");
  });

  it("closes an open room socket after a current HTTP 401", async () => {
    const h = harness();
    await h.connection.login("token");
    h.connection.connectRoom("ABCDEF");
    h.fetch.mockResolvedValueOnce(jsonResponse({ error: "unauthorized" }, 401));

    await h.connection.createRoom("pt");

    expect(h.sockets[0].close).toHaveBeenCalledOnce();
    expect(h.events.tokenCleared).toHaveBeenCalledWith("http_unauthorized");
  });

  it("keeps the confirmed session when a replacement login fails", async () => {
    const h = harness();
    await h.connection.login("old-token");
    h.connection.connectRoom("ABCDEF");
    const oldSocket = h.sockets[0];
    h.fetch.mockResolvedValueOnce(jsonResponse({ error: "internal" }, 503));

    await expect(h.connection.login("new-token")).resolves.toBeNull();

    expect(h.sockets).toHaveLength(1);
    expect(oldSocket.close).not.toHaveBeenCalled();
    oldSocket.open();
    expect(JSON.parse(oldSocket.sent[0])).toEqual({
      type: "auth",
      token: "old-token",
    });
    expect(h.events.tokenCleared).not.toHaveBeenCalled();
  });

  it("keeps the live room socket during a same-token session refresh", async () => {
    const h = harness();
    await h.connection.login("token");
    h.connection.connectRoom("ABCDEF");
    const socket = h.sockets[0];
    socket.open();
    socket.message({
      type: "snapshot",
      serverTime: 1_000,
      matchId: "match-1",
      code: "ABC234",
      language: "pt",
      status: "waiting",
      phase: "waiting",
      round: 0,
      deadline: null,
      hostId: "user-1",
      maxPlayers: 10,
      roster: [],
      clues: [],
      lastResult: null,
      myVote: null,
      myRole: null,
      word: null,
      whiteId: null,
      winner: null,
    });

    await expect(h.connection.login("token")).resolves.toEqual(session);

    expect(h.sockets).toHaveLength(1);
    expect(socket.close).not.toHaveBeenCalled();
    expect(h.events.statuses).toHaveBeenLastCalledWith("connected");
  });

  it("does not report disconnected when a same-token room refresh fails", async () => {
    const h = harness();
    await h.connection.login("token");
    h.connection.connectRoom("ABCDEF");
    const socket = h.sockets[0];
    socket.open();
    socket.message({
      type: "snapshot",
      serverTime: 1_000,
      matchId: "match-1",
      code: "ABC234",
      language: "pt",
      status: "waiting",
      phase: "waiting",
      round: 0,
      deadline: null,
      hostId: "user-1",
      maxPlayers: 10,
      roster: [],
      clues: [],
      lastResult: null,
      myVote: null,
      myRole: null,
      word: null,
      whiteId: null,
      winner: null,
    });
    h.fetch.mockResolvedValueOnce(
      jsonResponse({ error: "internal" }, 503),
    );

    await expect(h.connection.login("token")).resolves.toBeNull();

    expect(h.sockets).toHaveLength(1);
    expect(socket.close).not.toHaveBeenCalled();
    expect(h.events.statuses).toHaveBeenLastCalledWith("connected");
  });

  it("keeps the old room socket open until a new-token login settles", async () => {
    const h = harness();
    await h.connection.login("old-token");
    h.connection.connectRoom("ABCDEF");
    const oldSocket = h.sockets[0];
    const response = deferred<Response>();
    h.fetch.mockImplementationOnce(() => response.promise);

    const login = h.connection.login("new-token");

    expect(oldSocket.close).not.toHaveBeenCalled();
    response.resolve(jsonResponse(session));
    await expect(login).resolves.toEqual(session);
    expect(oldSocket.close).toHaveBeenCalledOnce();
    expect(h.sockets).toHaveLength(2);
  });

  it("leaves the room before confirming a different user", async () => {
    const h = harness();
    await h.connection.login("old-token");
    h.connection.connectRoom("ABCDEF");
    const oldSocket = h.sockets[0];
    oldSocket.message({
      type: "snapshot",
      serverTime: 1_000,
      matchId: "match-1",
      code: "ABCDEF",
      language: "pt",
      status: "waiting",
      phase: "waiting",
      round: 0,
      deadline: null,
      hostId: "1",
      maxPlayers: 10,
      roster: [],
      clues: [],
      lastResult: null,
      myVote: null,
      myRole: null,
      word: null,
      whiteId: null,
      winner: null,
    });
    h.fetch.mockResolvedValueOnce(
      jsonResponse({
        ...session,
        user: {
          ...session.user,
          id: "2",
          githubId: "2",
          username: "next",
        },
      }),
    );

    await expect(h.connection.login("new-token")).resolves.toMatchObject({
      user: { id: "2" },
    });

    expect(oldSocket.sent.map((frame) => JSON.parse(frame))).toContainEqual({
      type: "leave_room",
    });
    expect(oldSocket.close).toHaveBeenCalledOnce();
    expect(h.sockets).toHaveLength(1);
    expect(h.events.exits).toHaveBeenCalledWith("leave");
    expect(h.connection.isLoggedIn()).toBe(true);
  });

  it("allows a pending login to survive the old socket being unauthorized", async () => {
    const h = harness();
    await h.connection.login("old-token");
    h.connection.connectRoom("ABCDEF");
    const oldSocket = h.sockets[0];
    const response = deferred<Response>();
    h.fetch.mockImplementationOnce(() => response.promise);

    const login = h.connection.login("new-token");
    oldSocket.message({ type: "error", code: "unauthorized" });
    response.resolve(
      jsonResponse({
        ...session,
        user: {
          ...session.user,
          id: "2",
          githubId: "2",
          username: "next",
        },
      }),
    );

    await expect(login).resolves.toMatchObject({ user: { id: "2" } });
    expect(h.events.tokenCleared).toHaveBeenCalledWith("login_unauthorized");
    await h.connection.createRoom("pt");
    expect(h.fetch.mock.calls.at(-1)?.[1].headers).toMatchObject({
      Authorization: "Bearer new-token",
    });
  });
});

describe("WebSocket generations", () => {
  it("sends only auth until the current socket receives a snapshot", async () => {
    const h = harness();
    await h.connection.login("token");
    h.connection.connectRoom("ABCDEF");
    const socket = h.sockets[0];
    socket.open();

    expect(h.connection.send({ type: "sync" })).toBe(false);
    expect(h.connection.sync()).toBe(false);
    h.connection.leaveRoom();

    expect(socket.sent.map((frame) => JSON.parse(frame))).toEqual([
      { type: "auth", token: "token" },
    ]);
    expect(socket.close).toHaveBeenCalledOnce();
  });

  it("waits for a reconnect snapshot before sending or leaving", async () => {
    const snapshot: ServerMessage = {
      type: "snapshot",
      serverTime: 1_000,
      matchId: "match-1",
      code: "ABC234",
      language: "pt",
      status: "playing",
      phase: "writing",
      round: 1,
      deadline: 41_000,
      hostId: "user-1",
      maxPlayers: 10,
      roster: [],
      clues: [],
      lastResult: null,
      myVote: null,
      myRole: "civilian",
      word: "island",
      whiteId: null,
      winner: null,
    };
    const reconnect = async () => {
      const h = harness();
      await h.connection.login("token");
      h.connection.connectRoom("ABCDEF");
      const first = h.sockets[0];
      first.open();
      first.message(snapshot);
      first.closeFromServer(1006);
      h.runTimers();
      const second = h.sockets[1];
      second.open();
      return { h, second };
    };

    const sending = await reconnect();
    expect(sending.h.connection.send({ type: "sync" })).toBe(false);
    expect(sending.h.connection.sync()).toBe(false);
    expect(sending.second.sent.map((frame) => JSON.parse(frame))).toEqual([
      { type: "auth", token: "token" },
    ]);

    sending.second.message({ ...snapshot, serverTime: 2_000 });
    expect(sending.h.connection.send({ type: "sync" })).toBe(true);

    const leaving = await reconnect();
    leaving.h.connection.leaveRoom();
    expect(leaving.second.sent.map((frame) => JSON.parse(frame))).toEqual([
      { type: "auth", token: "token" },
    ]);
    expect(leaving.second.close).toHaveBeenCalledOnce();
  });

  it("keeps the token out of the fixed socket URL and host", async () => {
    const h = harness();
    const token = "synthetic-socket-token-marker";
    await h.connection.login(token);
    h.connection.connectRoom("ABCDEF");

    const url = new URL(h.sockets[0].url);
    expect(url.origin).toBe(endpoints.wsOrigin);
    expect(url.pathname).toBe("/v1/rooms/ABCDEF/ws");
    expect(url.search).toBe("?v=1");
    expect(url.href).not.toContain(token);
  });

  it("offers cancel after the first failed room attempt", async () => {
    const h = harness();
    await h.connection.login("token");
    h.connection.connectRoom("ABCDEF");
    h.sockets[0].closeFromServer(1006);

    expect(h.events.roomRetrying).toHaveBeenCalledWith(true);
    h.connection.leaveRoom();
    expect(h.events.roomRetrying).toHaveBeenLastCalledWith(false);
    h.runTimers();
    expect(h.sockets).toHaveLength(1);
  });

  it("reconnects if a sync has no server response", async () => {
    const h = harness();
    await h.connection.login("token");
    h.connection.connectRoom("ABCDEF");
    const socket = h.sockets[0];
    socket.open();
    socket.message({
      type: "snapshot",
      serverTime: 1_000,
      matchId: "match-1",
      code: "ABC234",
      language: "pt",
      status: "playing",
      phase: "writing",
      round: 1,
      deadline: 41_000,
      hostId: "user-1",
      maxPlayers: 10,
      roster: [],
      clues: [],
      lastResult: null,
      myVote: null,
      myRole: "civilian",
      word: "island",
      whiteId: null,
      winner: null,
    });

    expect(h.connection.sync()).toBe(true);
    expect(JSON.parse(socket.sent[1])).toEqual({ type: "sync" });
    expect([...h.timers.values()]).toEqual([
      expect.objectContaining({ delay: 10_000 }),
    ]);
    h.runTimers();
    expect(socket.close).toHaveBeenCalledOnce();
    socket.closeFromServer(1006);
    expect([...h.timers.values()]).toEqual([
      expect.objectContaining({ delay: 1_000 }),
    ]);
  });

  it("clears a sync timeout when a snapshot arrives", async () => {
    const h = harness();
    await h.connection.login("token");
    h.connection.connectRoom("ABCDEF");
    const socket = h.sockets[0];
    socket.open();
    const snapshot: ServerMessage = {
      type: "snapshot",
      serverTime: 1_000,
      matchId: "match-1",
      code: "ABC234",
      language: "pt",
      status: "playing",
      phase: "writing",
      round: 1,
      deadline: 41_000,
      hostId: "user-1",
      maxPlayers: 10,
      roster: [],
      clues: [],
      lastResult: null,
      myVote: null,
      myRole: "civilian",
      word: "island",
      whiteId: null,
      winner: null,
    };
    socket.message(snapshot);
    expect(h.connection.sync()).toBe(true);
    socket.message({ ...snapshot, serverTime: 1_001 });

    expect(h.timers).toHaveLength(0);
  });

  it("starts and enforces the socket handshake limit before open", async () => {
    const h = harness();
    await h.connection.login("token");
    h.connection.connectRoom("ABCDEF");
    expect([...h.timers.values()]).toEqual([
      expect.objectContaining({ delay: 10_000 }),
    ]);

    h.runTimers();
    expect(h.sockets[0].close).toHaveBeenCalledOnce();
    h.sockets[0].closeFromServer(1006);
    expect([...h.timers.values()]).toEqual([
      expect.objectContaining({ delay: 1_000 }),
    ]);
  });

  it("closes the old room socket before joining another room", async () => {
    const h = harness();
    await h.connection.login("token");
    h.connection.connectRoom("ABCDEF");

    h.connection.connectRoom("GHJKLM");

    expect(h.sockets[0].close).toHaveBeenCalledOnce();
    expect(h.sockets[1].url).toContain("/v1/rooms/GHJKLM/ws?v=1");
  });

  it("returns false after disposal", async () => {
    const h = harness();
    await h.connection.login("token");
    h.connection.dispose();

    expect(h.connection.connectRoom("ABCDEF")).toBe(false);
  });

  it("ignores every callback and timer from an old socket", async () => {
    const h = harness();
    await h.connection.login("token");
    expect(h.connection.connectRoom("ABCDEF")).toBe(true);
    const old = h.sockets[0];
    old.open();

    expect(h.connection.connectRoom("GHJKLM")).toBe(true);
    const current = h.sockets[1];
    old.open();
    old.message({ type: "error", code: "unauthorized" });
    old.closeFromServer(1011);
    old.onerror?.();

    expect(h.sockets).toHaveLength(2);
    expect(h.events.tokenCleared).not.toHaveBeenCalled();
    expect(h.events.messages).not.toHaveBeenCalled();
    expect(old.sent).toHaveLength(1);
    expect(current.sent).toHaveLength(0);
    expect(current.close).not.toHaveBeenCalled();
    expect([...h.timers.values()]).toEqual([
      expect.objectContaining({ delay: 10_000 }),
    ]);

    current.open();
    current.message({
      type: "snapshot",
      serverTime: 1_000,
      matchId: "match-1",
      code: "GHJKLM",
      language: "pt",
      status: "waiting",
      phase: "waiting",
      round: 0,
      deadline: null,
      hostId: "user-1",
      maxPlayers: 10,
      roster: [],
      clues: [],
      lastResult: null,
      myVote: null,
      myRole: null,
      word: null,
      whiteId: null,
      winner: null,
    });
    expect(h.connection.send({ type: "sync" })).toBe(true);
  });

  it("bounds handshakes and schedules retry only from close", async () => {
    const h = harness();
    await h.connection.login("token");
    h.connection.connectRoom("ABCDEF");
    const first = h.sockets[0];
    first.open();
    expect([...h.timers.values()][0].delay).toBe(10_000);

    first.onerror?.();
    expect(h.timers).toHaveLength(1);
    first.closeFromServer(1006);
    expect([...h.timers.values()][0].delay).toBe(1_000);

    h.runTimers();
    const second = h.sockets[1];
    second.open();
    second.closeFromServer(1011);
    expect([...h.timers.values()][0].delay).toBe(2_000);
    h.runTimers();
    h.sockets[2].closeFromServer(1013);
    expect([...h.timers.values()][0].delay).toBe(4_000);
  });

  it("stops on replacement, denial, gone and flood close codes", async () => {
    for (const [code, reason] of [
      [4001, "replaced"],
      [4003, "denied"],
      [4004, "gone"],
      [4008, "flooded"],
    ] as const) {
      const h = harness();
      await h.connection.login("token");
      h.connection.connectRoom("ABCDEF");
      h.sockets[0].closeFromServer(code);
      expect(h.timers).toHaveLength(0);
      expect(h.events.exits).toHaveBeenCalledWith(reason);
      expect(h.sockets).toHaveLength(1);
    }
  });

  it("clears the token for current unauthorized login only", async () => {
    const h = harness();
    await h.connection.login("token");
    h.connection.connectRoom("ABCDEF");
    h.sockets[0].message({ type: "error", code: "unauthorized" });
    expect(h.events.tokenCleared).toHaveBeenCalledWith("login_unauthorized");
    expect(h.events.exits).toHaveBeenCalledWith("denied");
    expect(h.connection.connectRoom("ABCDEF")).toBe(false);
  });

  it("keeps the token for a full room and a forbidden room", async () => {
    for (const code of ["room_full", "forbidden"] as const) {
      const h = harness();
      await h.connection.login("token");
      h.connection.connectRoom("ABCDEF");
      h.sockets[0].message({ type: "error", code });
      h.sockets[0].closeFromServer(4003);
      expect(h.events.errors).toHaveBeenCalledWith(code);
      expect(h.events.tokenCleared).not.toHaveBeenCalled();
      expect(h.connection.connectRoom("GHJKLM")).toBe(true);
    }
  });

  it("ignores parsed null and unknown server messages", async () => {
    const h = harness();
    await h.connection.login("token");
    h.connection.connectRoom("ABCDEF");
    const socket = h.sockets[0];

    expect(() => socket.rawMessage("null")).not.toThrow();
    expect(() => socket.rawMessage('{"type":"not_protocol"}')).not.toThrow();
    expect(h.events.messages).not.toHaveBeenCalled();
  });

  it("rejoins the current room with a new token", async () => {
    const h = harness();
    await h.connection.login("old-token");
    h.connection.connectRoom("ABCDEF");
    h.sockets[0].open();
    h.events.messages.mockClear();

    await expect(h.connection.login("new-token")).resolves.toEqual(session);
    expect(h.sockets).toHaveLength(2);
    expect(h.sockets[0].close).toHaveBeenCalledOnce();
    expect(h.sockets[1].url).toContain("/v1/rooms/ABCDEF/ws?v=1");
    h.sockets[1].open();
    expect(JSON.parse(h.sockets[1].sent[0])).toEqual({
      type: "auth",
      token: "new-token",
    });
  });

  it("cancels on leave, logout and unmount without another retry", async () => {
    for (const stop of ["leave", "logout", "dispose"] as const) {
      const h = harness();
      await h.connection.login("token");
      h.connection.connectRoom("ABCDEF");
      h.sockets[0].closeFromServer(1013);
      h.connection[stop === "leave" ? "leaveRoom" : stop]();
      h.runTimers();
      expect(h.sockets).toHaveLength(1);
      if (stop === "dispose") {
        expect(h.connection.connectRoom("GHJKLM")).toBe(false);
      } else {
        expect(h.connection.connectRoom("GHJKLM")).toBe(
          stop === "leave",
        );
      }
    }
  });

  it("sends a deliberate leave before logout closes the room socket", async () => {
    const h = harness();
    await h.connection.login("token");
    h.connection.connectRoom("ABCDEF");
    const socket = h.sockets[0];
    socket.message({
      type: "snapshot",
      serverTime: 1_000,
      matchId: "match-1",
      code: "ABCDEF",
      language: "pt",
      status: "waiting",
      phase: "waiting",
      round: 0,
      deadline: null,
      hostId: "1",
      maxPlayers: 10,
      roster: [],
      clues: [],
      lastResult: null,
      myVote: null,
      myRole: null,
      word: null,
      whiteId: null,
      winner: null,
    });

    h.connection.logout();

    expect(socket.sent.map((frame) => JSON.parse(frame))).toContainEqual({
      type: "leave_room",
    });
    expect(socket.close).toHaveBeenCalledOnce();
  });

  it("uses a fixed retry sequence and stops after six retries", async () => {
    const h = harness();
    await h.connection.login("token");
    h.connection.connectRoom("ABCDEF");
    const expected = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000];
    for (let index = 0; index < expected.length; index += 1) {
      h.sockets[index].closeFromServer(1013);
      expect([...h.timers.values()][0].delay).toBe(expected[index]);
      h.runTimers();
    }
    h.sockets[6].closeFromServer(1013);
    expect(h.timers).toHaveLength(0);
    expect(h.events.errors).toHaveBeenCalledWith("retry_exhausted");
    expect(h.events.exits).toHaveBeenCalledWith("exhausted");
  });

  it("resets the retry count after a snapshot", async () => {
    const h = harness();
    await h.connection.login("token");
    h.connection.connectRoom("ABCDEF");
    h.sockets[0].closeFromServer(1013);
    expect([...h.timers.values()][0].delay).toBe(1_000);
    h.runTimers();

    const reconnected = h.sockets[1];
    reconnected.message({
      type: "snapshot",
      serverTime: 1_000,
      matchId: "match-1",
      code: "ABC234",
      language: "pt",
      status: "playing",
      phase: "writing",
      round: 1,
      deadline: 41_000,
      hostId: "user-1",
      maxPlayers: 10,
      roster: [],
      clues: [],
      lastResult: null,
      myVote: null,
      myRole: "civilian",
      word: "island",
      whiteId: null,
      winner: null,
    });
    reconnected.closeFromServer(1011);

    expect([...h.timers.values()][0].delay).toBe(1_000);
  });
});
