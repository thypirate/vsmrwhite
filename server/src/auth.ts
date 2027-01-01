import type { UserDTO } from "../../shared/protocol";

export type AuthFailure = "unauthorized" | "unavailable";

export class AuthError extends Error {
  readonly failure: AuthFailure;

  constructor(failure: AuthFailure) {
    super(failure);
    this.name = "AuthError";
    this.failure = failure;
  }
}

export interface TokenVerifier {
  verify(token: string, env: Env): Promise<UserDTO>;
}

export type TokenCandidate = (token: unknown) => token is string;

const GITHUB_USER_URL = "https://api.github.com/user";
const MAX_TOKEN_LENGTH = 4096;
const USERNAME_MAX = 64;
const AVATAR_MAX = 512;

/**
 * True only for a plausible real bearer token. Development tokens and tokens
 * with whitespace or control characters are rejected before any verifier call.
 */
export function isTokenCandidate(token: unknown): token is string {
  return (
    typeof token === "string" &&
    token.length > 0 &&
    token.length <= MAX_TOKEN_LENGTH &&
    !token.startsWith("dev:") &&
    !/[\s\u0000-\u001f\u007f]/.test(token)
  );
}

/** Extract a non-empty Bearer token from the Authorization header. */
export function bearerToken(
  request: Request,
  acceptToken: TokenCandidate = isTokenCandidate,
): string | null {
  const header = request.headers.get("Authorization");
  if (!header) return null;
  const match = /^Bearer[ ]+([^\s]+)$/i.exec(header.trim());
  if (!match) return null;
  const token = match[1];
  return acceptToken(token) ? token : null;
}

export interface GithubVerifierOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/**
 * Verify a GitHub bearer token with one GET /user call. Redirects are never
 * followed, temporary failures stay retryable, and the raw response is never
 * returned or stored.
 */
export function createGithubVerifier(
  options: GithubVerifierOptions = {},
): TokenVerifier {
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const timeoutMs = options.timeoutMs ?? 5000;

  return {
    async verify(token: string, _env: Env): Promise<UserDTO> {
      if (!isTokenCandidate(token)) {
        throw new AuthError("unauthorized");
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        let response: Response;
        try {
          response = await fetchImpl(GITHUB_USER_URL, {
            method: "GET",
            headers: {
              Authorization: `Bearer ${token}`,
              "User-Agent": "mr-white-server",
              Accept: "application/vnd.github+json",
            },
            redirect: "manual",
            signal: controller.signal,
          });
        } catch {
          throw new AuthError("unavailable");
        }

        if (response.status === 401) {
          throw new AuthError("unauthorized");
        }
        if (
          (response.type as string) === "opaqueredirect" ||
          (response.status >= 300 && response.status < 400)
        ) {
          throw new AuthError("unauthorized");
        }
        if (
          response.status === 403 ||
          response.status === 429 ||
          response.status >= 500
        ) {
          throw new AuthError("unavailable");
        }
        if (!response.ok) {
          throw new AuthError("unauthorized");
        }

        let body: unknown;
        try {
          // Keep the timeout armed through body consumption. Headers arriving
          // first must not leave an unbounded JSON read.
          body = await response.json();
        } catch {
          throw new AuthError("unavailable");
        }

        const record =
          body !== null && typeof body === "object"
            ? (body as Record<string, unknown>)
            : null;
        const id = record?.id;
        const login = record?.login;
        const avatar = record?.avatar_url;
        if (
          typeof id !== "number" ||
          !Number.isSafeInteger(id) ||
          id <= 0 ||
          typeof login !== "string" ||
          login.length === 0 ||
          typeof avatar !== "string"
        ) {
          throw new AuthError("unauthorized");
        }

        const idText = String(id);
        return {
          id: idText,
          githubId: idText,
          username: login.slice(0, USERNAME_MAX),
          avatarUrl: avatar.slice(0, AVATAR_MAX),
        };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export const githubVerifier = createGithubVerifier();

/** Map an authentication failure to a fixed HTTP response. */
export function authErrorResponse(error: unknown): {
  status: number;
  code: "unauthorized" | "internal";
} {
  if (error instanceof AuthError) {
    if (error.failure === "unauthorized") {
      return { status: 401, code: "unauthorized" };
    }
    return { status: 503, code: "internal" };
  }
  return { status: 503, code: "internal" };
}
