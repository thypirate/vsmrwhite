import type { LeaderboardEntryDTO, Language } from "../../shared/protocol";
import {
  ROOM_CODE_ALPHABET,
  ROOM_CODE_LENGTH,
  ROOM_CODE_PATTERN,
} from "../../shared/protocol";
import {
  AuthError,
  authErrorResponse,
  githubVerifier,
  bearerToken,
  isTokenCandidate,
  type TokenCandidate,
  type TokenVerifier,
} from "./auth";
import { createRoomClass } from "./room";
import { Scoreboard } from "./scoreboard";

export class Room extends createRoomClass(githubVerifier) {}
export { Scoreboard };

export interface WorkerOptions {
  generateCode?: () => string;
  maxCreateAttempts?: number;
  /** Local entry only: relax the token shape for its bounded fake verifier. */
  acceptToken?: TokenCandidate;
}

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Cache-Control": "no-store",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
    },
  });
}

export function randomRoomCode(): string {
  const bytes = new Uint8Array(ROOM_CODE_LENGTH);
  crypto.getRandomValues(bytes);
  let code = "";
  for (const byte of bytes) {
    code += ROOM_CODE_ALPHABET[byte % ROOM_CODE_ALPHABET.length];
  }
  return code;
}

async function verifyRequest(
  request: Request,
  verifier: TokenVerifier,
  env: Env,
  acceptToken: TokenCandidate,
): Promise<
  | { user: NonNullable<Awaited<ReturnType<TokenVerifier["verify"]>>> }
  | { response: Response }
> {
  const token = bearerToken(request, acceptToken);
  if (!token) {
    return { response: json({ error: "unauthorized" }, 401) };
  }
  try {
    const user = await verifier.verify(token, env);
    return { user };
  } catch (error) {
    if (error instanceof AuthError) {
      const mapped = authErrorResponse(error);
      return { response: json({ error: mapped.code }, mapped.status) };
    }
    return { response: json({ error: "internal" }, 503) };
  }
}

export function createWorker(
  verifier: TokenVerifier,
  options: WorkerOptions = {},
): ExportedHandler<Env> {
  const generateCode = options.generateCode ?? randomRoomCode;
  const maxCreateAttempts = options.maxCreateAttempts ?? 5;
  const acceptToken = options.acceptToken ?? isTokenCandidate;

  return {
    async fetch(request: Request, env: Env): Promise<Response> {
      try {
        const url = new URL(request.url);

        if (request.method === "OPTIONS") {
          return new Response(null, {
            status: 204,
            headers: {
              ...CORS_HEADERS,
              "Access-Control-Allow-Methods": "POST, OPTIONS",
              "Access-Control-Allow-Headers": "Authorization, Content-Type",
            },
          });
        }

        if (request.method === "GET" && url.pathname === "/health") {
          return json({ ok: true }, 200);
        }

        if (request.method === "POST" && url.pathname === "/v1/session") {
          const auth = await verifyRequest(
            request,
            verifier,
            env,
            acceptToken,
          );
          if ("response" in auth) return auth.response;

          let leaderboard: LeaderboardEntryDTO[] | null = [];
          try {
            const stub = env.SCOREBOARD.get(
              env.SCOREBOARD.idFromName("global"),
            );
            leaderboard = await stub.leaderboard();
          } catch {
            leaderboard = null;
          }
          return json({ user: auth.user, leaderboard }, 200);
        }

        if (request.method === "POST" && url.pathname === "/v1/rooms") {
          const auth = await verifyRequest(
            request,
            verifier,
            env,
            acceptToken,
          );
          if ("response" in auth) return auth.response;

          let body: unknown = {};
          const raw = await request.text();
          if (raw.trim() !== "") {
            try {
              body = JSON.parse(raw);
            } catch {
              return json({ error: "bad_request" }, 400);
            }
          }
          if (body === null || typeof body !== "object" || Array.isArray(body)) {
            return json({ error: "bad_request" }, 400);
          }
          const langValue = (body as Record<string, unknown>).lang;
          let language: Language = "pt";
          if (langValue !== undefined) {
            if (langValue !== "pt" && langValue !== "en") {
              return json({ error: "bad_request" }, 400);
            }
            language = langValue;
          }

          for (let attempt = 0; attempt < maxCreateAttempts; attempt += 1) {
            const code = generateCode();
            if (!ROOM_CODE_PATTERN.test(code)) continue;
            const stub = env.ROOM.get(env.ROOM.idFromName(code));
            const result = await stub.create({
              code,
              creator: auth.user,
              language,
            });
            if (result.created) return json({ code }, 200);
          }
          return json({ error: "internal" }, 503);
        }

        const wsMatch = /^\/v1\/rooms\/([^/]+)\/ws$/.exec(url.pathname);
        if (wsMatch) {
          if (request.method !== "GET") {
            return json({ error: "not_found" }, 404);
          }
          if (
            request.headers.get("Upgrade")?.toLowerCase() !== "websocket"
          ) {
            return json({ error: "bad_request" }, 400);
          }
          if (url.searchParams.get("v") !== "1") {
            return json({ error: "bad_request" }, 400);
          }
          const code = wsMatch[1];
          if (!ROOM_CODE_PATTERN.test(code)) {
            return json({ error: "bad_request" }, 400);
          }
          const stub = env.ROOM.get(env.ROOM.idFromName(code));
          return await stub.fetch(request);
        }

        return json({ error: "not_found" }, 404);
      } catch {
        return json({ error: "internal" }, 500);
      }
    },
  };
}

export default createWorker(githubVerifier);
