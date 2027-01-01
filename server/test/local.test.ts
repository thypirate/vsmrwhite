import { env } from "cloudflare:workers";
import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { ROOM_CODE_PATTERN } from "../../shared/protocol";
import localWorker from "../src/local";
import { createDevVerifier, isDevTokenCandidate } from "../src/local-auth";
import { STATE_KEY, type RoomRecord } from "../src/room";

async function callLocal(
  request: Request,
  targetEnv: Env = env,
): Promise<Response> {
  const fetchHandler = localWorker.fetch as (
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ) => Response | Promise<Response>;
  return await fetchHandler(request, targetEnv, createExecutionContext());
}

function post(path: string, token: string, body = "{}"): Request {
  return new Request(`https://local.test${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body,
  });
}

describe("local-only fake login", () => {
  it("accepts only bounded dev:name tokens", () => {
    expect(isDevTokenCandidate("dev:alice")).toBe(true);
    expect(isDevTokenCandidate("dev:bot_1-2")).toBe(true);
    expect(isDevTokenCandidate("dev:")).toBe(false);
    expect(isDevTokenCandidate("dev:bad name")).toBe(false);
    expect(isDevTokenCandidate("dev:".padEnd(40, "a"))).toBe(false);
    expect(isDevTokenCandidate("real-token")).toBe(false);
    expect(isDevTokenCandidate(null)).toBe(false);
  });

  it("maps a valid fake token to a bounded local user without GitHub", async () => {
    const verifier = createDevVerifier();
    const user = await verifier.verify("dev:alice", env);
    expect(user).toEqual({
      id: "local-alice",
      githubId: "local-alice",
      username: "alice",
      avatarUrl:
        "http://127.0.0.1:8788/local-avatar/alice.png",
    });
    await expect(verifier.verify("dev:bad name", env)).rejects.toMatchObject({
      failure: "unauthorized",
    });
  });

  it("accepts fake credentials on local POSTs and creates a real Room", async () => {
    const githubFetch = vi.fn(async () => {
      throw new Error("local auth must not call GitHub");
    });
    vi.stubGlobal("fetch", githubFetch);

    const session = await callLocal(post("/v1/session", "dev:alice"));
    expect(session.status).toBe(200);
    const sessionBody = (await session.json()) as {
      user: { id: string; username: string };
    };
    expect(sessionBody.user).toMatchObject({
      id: "local-alice",
      username: "alice",
    });
    expect(githubFetch).not.toHaveBeenCalled();

    const created = await callLocal(
      post("/v1/rooms", "dev:alice", JSON.stringify({ lang: "en" })),
    );
    expect(created.status).toBe(200);
    const body = (await created.json()) as { code: string };
    expect(ROOM_CODE_PATTERN.test(body.code)).toBe(true);

    const record = await runInDurableObject(
      env.ROOM.get(env.ROOM.idFromName(body.code)),
      (_instance, state) => state.storage.kv.get<RoomRecord>(STATE_KEY),
    );
    expect(record?.creatorId).toBe("local-alice");
    expect(record?.game.code).toBe(body.code);
    vi.unstubAllGlobals();
  });

  it("exposes local Scoreboard diagnostics only from the local entry", async () => {
    const response = await callLocal(
      new Request("https://local.test/local/scoreboard"),
    );
    expect(response.status).toBe(200);
    const stats = (await response.json()) as {
      matches: unknown[];
      players: unknown[];
    };
    expect(Array.isArray(stats.matches)).toBe(true);
    expect(Array.isArray(stats.players)).toBe(true);
  });
});
