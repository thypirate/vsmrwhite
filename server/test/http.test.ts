import { env } from "cloudflare:workers";
import {
  createExecutionContext,
  listDurableObjectIds,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import type { LeaderboardEntryDTO, UserDTO } from "../../shared/protocol";
import { createGithubVerifier, type TokenVerifier } from "../src/auth";
import worker, { createWorker, randomRoomCode } from "../src/index";
import type { RoomRecord } from "../src/room";

async function call(
  handler: ExportedHandler<Env>,
  request: Request,
  targetEnv: Env = env,
): Promise<Response> {
  const fetchHandler = handler.fetch as (
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ) => Response | Promise<Response>;
  return await fetchHandler(request, targetEnv, createExecutionContext());
}

function withEnv(extra: Record<string, unknown>): Env {
  return new Proxy(env as unknown as Record<PropertyKey, unknown>, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && prop in extra) {
        return extra[prop];
      }
      return Reflect.get(target, prop, receiver);
    },
  }) as unknown as Env;
}

function githubResponse(
  id: number,
  login = "octocat",
  avatar = "https://avatars.example/octocat.png",
): Response {
  return new Response(JSON.stringify({ id, login, avatar_url: avatar }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function post(path: string, token: string | null, body?: string): Request {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token !== null) headers.Authorization = `Bearer ${token}`;
  return new Request(`https://worker.test${path}`, {
    method: "POST",
    headers,
    body,
  });
}

function wsRequest(code: string, query = "v=1"): Request {
  return new Request(`https://worker.test/v1/rooms/${code}/ws?${query}`, {
    method: "GET",
    headers: { Upgrade: "websocket" },
  });
}

async function readRecord(code: string): Promise<{
  record: RoomRecord | undefined;
  alarm: number | null;
  keys: string[];
}> {
  const stub = env.ROOM.get(env.ROOM.idFromName(code));
  return runInDurableObject(stub, async (_instance, state) => ({
    record: state.storage.kv.get<RoomRecord>("state"),
    alarm: await state.storage.getAlarm(),
    keys: Array.from(state.storage.kv.list()).map(([key]) => key),
  }));
}

describe("HTTP identity and routes", () => {
  it("verifies GitHub once with the fixed request shape and returns session data", async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const verifier = createGithubVerifier({
      fetchImpl: async (input, init) => {
        calls.push({ url: String(input), init });
        return githubResponse(12345, "alice", "https://avatars.example/a.png");
      },
    });
    const handler = createWorker(verifier);

    const response = await call(handler, post("/v1/session", "real-token"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      user: {
        id: "12345",
        githubId: "12345",
        username: "alice",
        avatarUrl: "https://avatars.example/a.png",
      },
      leaderboard: [],
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.github.com/user");
    expect(calls[0].init?.method).toBe("GET");
    expect(calls[0].init?.redirect).toBe("manual");
    const headers = calls[0].init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer real-token");
    expect(headers["User-Agent"]).toBe("mr-white-server");
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Set-Cookie")).toBeNull();
  });

  it("returns Scoreboard leaderboard and still allows play when ranking fails", async () => {
    const verifier: TokenVerifier = {
      verify: async () => ({
        id: "77",
        githubId: "77",
        username: "player",
        avatarUrl: "https://avatars.example/77.png",
      }),
    };
    const handler = createWorker(verifier);

    const failing = withEnv({
      SCOREBOARD: {
        idFromName: () => "id",
        get: () => ({
          leaderboard: async () => {
            throw new Error("ranking down");
          },
        }),
      },
    });
    const fallback = await call(
      handler,
      post("/v1/session", "token"),
      failing,
    );
    expect(fallback.status).toBe(200);
    expect(await fallback.json()).toEqual({
      user: {
        id: "77",
        githubId: "77",
        username: "player",
        avatarUrl: "https://avatars.example/77.png",
      },
      leaderboard: null,
    });

    const entry: LeaderboardEntryDTO = {
      githubId: "77",
      username: "player",
      avatarUrl: "https://avatars.example/77.png",
      gamesPlayed: 2,
      gamesWonAsCivilian: 1,
      gamesWonAsMrWhite: 0,
      totalWins: 1,
    };
    const ranked = withEnv({
      SCOREBOARD: {
        idFromName: () => "id",
        get: () => ({ leaderboard: async () => [entry] }),
      },
    });
    const response = await call(handler, post("/v1/session", "token"), ranked);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      user: {
        id: "77",
        githubId: "77",
        username: "player",
        avatarUrl: "https://avatars.example/77.png",
      },
      leaderboard: [entry],
    });
  });

  it("maps GitHub redirects, 401, 403, timeout and outage without leaking", async () => {
    const cases: Array<{
      name: string;
      fetchImpl: (init?: RequestInit) => Promise<Response>;
      status: number;
      code: string;
      timeoutMs?: number;
    }> = [
      {
        name: "401",
        fetchImpl: async () => new Response("bad token", { status: 401 }),
        status: 401,
        code: "unauthorized",
      },
      {
        name: "redirect",
        fetchImpl: async () =>
          new Response(null, {
            status: 302,
            headers: { Location: "https://attacker.example/steal" },
          }),
        status: 401,
        code: "unauthorized",
      },
      {
        name: "403",
        fetchImpl: async () => new Response("rate limited", { status: 403 }),
        status: 503,
        code: "internal",
      },
      {
        name: "outage",
        fetchImpl: async () => {
          throw new Error("network down");
        },
        status: 503,
        code: "internal",
      },
      {
        name: "timeout",
        fetchImpl: (init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () =>
              reject(new Error("aborted")),
            );
          }),
        status: 503,
        code: "internal",
        timeoutMs: 20,
      },
    ];

    for (const item of cases) {
      let calls = 0;
      const verifier = createGithubVerifier({
        timeoutMs: item.timeoutMs,
        fetchImpl: async (_input, init) => {
          calls += 1;
          return item.fetchImpl(init);
        },
      });
      const handler = createWorker(verifier);
      const response = await call(
        handler,
        post("/v1/session", "SECRET-TOKEN-MARKER"),
      );
      expect(response.status, item.name).toBe(item.status);
      const text = await response.text();
      expect(JSON.parse(text), item.name).toEqual({ error: item.code });
      expect(text, item.name).not.toContain("SECRET-TOKEN-MARKER");
      expect(text, item.name).not.toContain("attacker.example");
      expect(calls, item.name).toBe(1);
    }
  });

  it("keeps the GitHub timeout active until the JSON body is parsed", async () => {
    const verifier = createGithubVerifier({
      timeoutMs: 20,
      fetchImpl: (_input, init) =>
        Promise.resolve(
          new Response(
            new ReadableStream({
              start(controller) {
                init?.signal?.addEventListener("abort", () => {
                  controller.error(new Error("body aborted by timeout"));
                });
              },
            }),
            {
              status: 200,
              headers: { "Content-Type": "application/json" },
            },
          ),
        ),
    });

    const started = Date.now();
    await expect(verifier.verify("slow-body-token", env)).rejects.toMatchObject({
      failure: "unavailable",
    });
    expect(Date.now() - started).toBeLessThan(500);
  }, 1000);

  it("rejects missing, malformed and dev credentials on both POSTs with DEV_LOGIN=1", async () => {
    const fetchSpy = vi.fn(async () => githubResponse(1));
    const verifier = createGithubVerifier({ fetchImpl: fetchSpy });
    const handler = createWorker(verifier);
    const hostile = withEnv({
      DEV_LOGIN: "1",
      Host: "attacker.example",
      "X-Forwarded-User": "admin",
      "X-Forwarded-Host": "attacker.example",
    });

    for (const path of ["/v1/session", "/v1/rooms"]) {
      for (const token of [null, "", "dev:alice", "dev:", "dev:bad name"]) {
        const response = await call(handler, post(path, token), hostile);
        expect(response.status, `${path} ${String(token)}`).toBe(401);
        expect(await response.json()).toEqual({ error: "unauthorized" });
      }
      const created = await call(
        handler,
        post(path, "dev:alice", "{}"),
        hostile,
      );
      expect(created.status, `${path} dev`).toBe(401);
      expect(created.headers.get("Access-Control-Allow-Origin")).toBe("*");
    }
    expect(fetchSpy).not.toHaveBeenCalled();

    // The production default entry rejects dev tokens before any fetch too.
    for (const path of ["/v1/session", "/v1/rooms"]) {
      const response = await call(
        worker,
        post(path, "dev:alice", "{}"),
        hostile,
      );
      expect(response.status, `default ${path}`).toBe(401);
    }
  });

  it("answers CORS preflight for POST, Authorization and Content-Type", async () => {
    const verifier: TokenVerifier = { verify: async () => githubUser(1) };
    const handler = createWorker(verifier);
    const response = await call(
      handler,
      new Request("https://worker.test/v1/rooms", {
        method: "OPTIONS",
        headers: {
          Origin: "https://webview.example",
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Headers": "authorization, content-type",
        },
      }),
    );
    expect(response.status).toBe(204);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(response.headers.get("Access-Control-Allow-Methods")).toContain(
      "POST",
    );
    expect(response.headers.get("Access-Control-Allow-Headers")).toContain(
      "Authorization",
    );
    expect(response.headers.get("Access-Control-Allow-Headers")).toContain(
      "Content-Type",
    );
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Set-Cookie")).toBeNull();

    const missing = await call(handler, new Request("https://worker.test/nope"));
    expect(missing.status).toBe(404);
    expect(missing.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(missing.headers.get("Cache-Control")).toBe("no-store");
  });

  it("creates a room with a creator reservation and cleans it up when abandoned", async () => {
    const verifier: TokenVerifier = {
      verify: async () => githubUser(501, "creator"),
    };
    const codes = ["ABC234", "BCD234"];
    let index = 0;
    const handler = createWorker(verifier, {
      generateCode: () => codes[index++],
    });

    const response = await call(handler, post("/v1/rooms", "token", "{"));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "bad_request" });

    for (const badBody of ['{"lang":"fr"}', "null", "[]", "5"]) {
      const bad = await call(handler, post("/v1/rooms", "token", badBody));
      expect(bad.status, badBody).toBe(400);
    }

    const created = await call(handler, post("/v1/rooms", "token", "{}"));
    expect(created.status).toBe(200);
    expect(created.headers.get("Cache-Control")).toBe("no-store");
    expect(created.headers.get("Set-Cookie")).toBeNull();
    const body = (await created.json()) as { code: string };
    expect(body.code).toBe("ABC234");
    expect(body.code).toMatch(/^[A-HJ-NP-Z2-9]{6}$/);

    const stored = await readRecord(body.code);
    expect(stored.keys).toEqual(["state"]);
    expect(stored.record?.creatorId).toBe("501");
    expect(stored.record?.game.status).toBe("waiting");
    expect(stored.record?.game.language).toBe("pt");
    expect(stored.record?.game.seats).toEqual([]);
    expect(stored.record?.game.hostId).toBeNull();
    expect(stored.record?.game.matchId).toMatch(/^[0-9a-f-]{36}$/);
    expect(stored.alarm).toBe(stored.record?.game.cleanupAt);

    const secondRoom = await call(handler, post("/v1/rooms", "token", "{}"));
    expect(secondRoom.status).toBe(200);
    expect(((await secondRoom.json()) as { code: string }).code).toBe("BCD234");
    const storedSecond = await readRecord("BCD234");
    expect(storedSecond.record?.game.language).toBe("pt");
    expect(storedSecond.record?.game.matchId).not.toBe(
      stored.record?.game.matchId,
    );

    // Creating over an existing code collides without replacing state.
    const colliding = createWorker(verifier, {
      generateCode: () => "ABC234",
      maxCreateAttempts: 2,
    });
    const collision = await call(colliding, post("/v1/rooms", "token", "{}"));
    expect(collision.status).toBe(503);
    const firstRoom = await readRecord("ABC234");
    expect(firstRoom.record).toEqual(stored.record);
    expect(firstRoom.alarm).toBe(stored.alarm);

    const english = createWorker(verifier, {
      generateCode: () => "CDE234",
    });
    const secondLang = await call(
      english,
      post("/v1/rooms", "token", '{"lang":"en"}'),
    );
    expect(secondLang.status).toBe(200);
    expect(((await secondLang.json()) as { code: string }).code).toBe("CDE234");
    const storedEnglish = await readRecord("CDE234");
    expect(storedEnglish.record?.game.language).toBe("en");
    expect(storedEnglish.record?.game.matchId).not.toBe(
      stored.record?.game.matchId,
    );

    // Even the creator does not exist as a phantom seat before the socket joins.
    expect(firstRoom.record?.game.seats).toEqual([]);
    expect(firstRoom.record?.game.hostId).toBeNull();

    // Early alarm leaves the room alone and re-arms.
    const stub = env.ROOM.get(env.ROOM.idFromName("ABC234"));
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const afterEarly = await readRecord("ABC234");
    expect(afterEarly.record?.game.status).toBe("waiting");
    expect(afterEarly.alarm).toBe(afterEarly.record?.game.cleanupAt);

    // A due empty room is deleted with its alarm.
    await runInDurableObject(stub, async (_instance, state) => {
      const record = state.storage.kv.get<RoomRecord>("state")!;
      record.game.cleanupAt = Date.now() - 1000;
      state.storage.kv.put("state", record);
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const afterDue = await readRecord("ABC234");
    expect(afterDue.record).toBeUndefined();
    expect(afterDue.alarm).toBeNull();
    expect(afterDue.keys).toEqual([]);
  });

  it("retries code collisions a bounded number of times", async () => {
    const verifier: TokenVerifier = {
      verify: async () => githubUser(88, "maker"),
    };
    const first = createWorker(verifier, {
      generateCode: () => "XYZ234",
      maxCreateAttempts: 2,
    });
    const one = await call(first, post("/v1/rooms", "token", "{}"));
    expect(one.status).toBe(200);
    expect(((await one.json()) as { code: string }).code).toBe("XYZ234");
    const before = await readRecord("XYZ234");

    const collisionSpy = vi.fn(() => "XYZ234");
    const colliding = createWorker(verifier, {
      generateCode: collisionSpy,
      maxCreateAttempts: 3,
    });
    const failed = await call(colliding, post("/v1/rooms", "token", "{}"));
    expect(failed.status).toBe(503);
    expect(await failed.json()).toEqual({ error: "internal" });
    expect(collisionSpy).toHaveBeenCalledTimes(3);
    const after = await readRecord("XYZ234");
    expect(after.record).toEqual(before.record);
    expect(after.alarm).toBe(before.alarm);

    const sequence = ["XYZ234", "QRS234"];
    let n = 0;
    const retrying = createWorker(verifier, {
      generateCode: () => sequence[n++],
      maxCreateAttempts: 3,
    });
    const succeeded = await call(retrying, post("/v1/rooms", "token", "{}"));
    expect(succeeded.status).toBe(200);
    expect(((await succeeded.json()) as { code: string }).code).toBe("QRS234");
    expect(n).toBe(2);
    expect(randomRoomCode()).toMatch(/^[A-HJ-NP-Z2-9]{6}$/);
  });

  it("rejects bad websocket routes before lookup and unknown rooms with no write", async () => {
    const verifier: TokenVerifier = { verify: async () => githubUser(1) };
    const handler = createWorker(verifier);

    const idsBefore = await listDurableObjectIds(env.ROOM);
    const malformed = [
      await call(
        handler,
        new Request("https://worker.test/v1/rooms/ABC234/ws?v=1"),
      ),
      await call(handler, wsRequest("ABC234", "v=2")),
      await call(handler, wsRequest("ABC234", "")),
      await call(handler, wsRequest("BAD")),
    ];
    expect(malformed.map((r) => r.status)).toEqual([400, 400, 400, 400]);
    for (const response of malformed) {
      expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
      expect(await response.json()).toEqual({ error: "bad_request" });
    }
    const idsAfter = await listDurableObjectIds(env.ROOM);
    expect(idsAfter.length).toBe(idsBefore.length);

    const unknown = await call(handler, wsRequest("ZZZ234"));
    expect(unknown.status).toBe(404);
    const stored = await readRecord("ZZZ234");
    expect(stored.record).toBeUndefined();
    expect(stored.alarm).toBeNull();
    expect(stored.keys).toEqual([]);
  });
});

function githubUser(id: number, username = "user"): UserDTO {
  return {
    id: String(id),
    githubId: String(id),
    username,
    avatarUrl: `https://avatars.example/${id}.png`,
  };
}
