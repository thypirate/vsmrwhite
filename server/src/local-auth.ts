import type { UserDTO } from "../../shared/protocol";
import { AuthError, type TokenVerifier } from "./auth";

/**
 * Local-only fake identity support. This module is imported only by
 * `src/local.ts`; the production Worker entry never imports it.
 */
export const DEV_TOKEN_PREFIX = "dev:";
const DEV_NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

/** Accept only bounded `dev:name` tokens for the separate local entry. */
export function isDevTokenCandidate(token: unknown): token is string {
  return (
    typeof token === "string" &&
    token.startsWith(DEV_TOKEN_PREFIX) &&
    DEV_NAME_PATTERN.test(token.slice(DEV_TOKEN_PREFIX.length))
  );
}

/** Deterministic fake users; no GitHub call and no claimed identity. */
export function createDevVerifier(): TokenVerifier {
  return {
    async verify(token: string): Promise<UserDTO> {
      if (!isDevTokenCandidate(token)) {
        throw new AuthError("unauthorized");
      }
      const name = token.slice(DEV_TOKEN_PREFIX.length);
      const id = `local-${name}`;
      return {
        id,
        githubId: id,
        username: name,
        avatarUrl: `http://127.0.0.1:8788/local-avatar/${encodeURIComponent(name)}.png`,
      };
    },
  };
}

export const devVerifier = createDevVerifier();
