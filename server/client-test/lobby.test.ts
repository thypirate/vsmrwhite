import { describe, expect, it } from "vitest";
import type { Snapshot } from "../../shared/protocol";
import {
  connectionCopy,
  errorCopy,
  exitCopy,
  joinRetryCopy,
  lobbyActionsBlocked,
  normalizeRoomCode,
  safeAvatarSource,
  snapshotToRoom,
  viewAfterLogin,
} from "../../webview-ui/src/lobby";

const snapshot: Snapshot = {
  type: "snapshot",
  serverTime: 1_000,
  matchId: "match-1",
  code: "ABC234",
  language: "pt",
  status: "waiting",
  phase: "waiting",
  round: 0,
  deadline: null,
  hostId: "player-1",
  maxPlayers: 10,
  roster: [
    {
      id: "player-1",
      username: "<host>",
      avatarUrl: "http://127.0.0.1:8788/local-avatar/host.png",
      isHost: true,
      isAlive: true,
      connected: true,
    },
  ],
  clues: [],
  lastResult: null,
  myVote: null,
  myRole: null,
  word: null,
  whiteId: null,
  winner: null,
};

describe("lobby protocol rules", () => {
  it("blocks room actions while busy or joining", () => {
    expect(lobbyActionsBlocked(false, false)).toBe(false);
    expect(lobbyActionsBlocked(true, false)).toBe(true);
    expect(lobbyActionsBlocked(false, true)).toBe(true);
  });

  it("shows fixed reconnect and exit reasons", () => {
    expect(connectionCopy("disconnected")).toBe(
      "Connection lost. Reconnecting…",
    );
    expect(connectionCopy("connected")).toBeNull();
    expect(exitCopy("gone")).toBe(
      "This room is no longer available.",
    );
    expect(exitCopy("flooded")).toBe(
      "The connection sent too many messages. Rejoin when ready.",
    );
    expect(exitCopy("denied")).toBe(
      "The server denied the room connection. You can sign in or try again.",
    );
    expect(joinRetryCopy()).toBe(
      "Could not join. Check the code. Still trying…",
    );
  });

  it("accepts only a complete six-character room code", () => {
    expect(normalizeRoomCode(" ab c234 ")).toBe("ABC234");
    expect(normalizeRoomCode("abc23")).toBeNull();
    expect(normalizeRoomCode("ABC23I")).toBeNull();
    expect(normalizeRoomCode("ABC2347")).toBeNull();
  });

  it("derives the host and roster only from the current snapshot", () => {
    const room = snapshotToRoom(snapshot);
    expect(room).toMatchObject({
      code: "ABC234",
      hostId: "player-1",
      players: snapshot.roster,
    });

    const transferred = snapshotToRoom({
      ...snapshot,
      hostId: "player-2",
      roster: [
        { ...snapshot.roster[0], isHost: false },
        {
          ...snapshot.roster[0],
          id: "player-2",
          username: "next host",
          isHost: true,
        },
      ],
    });
    expect(transferred.hostId).toBe("player-2");
    expect(transferred.players[1].isHost).toBe(true);
  });

  it("preserves the room screen when a login refreshes an active session", () => {
    expect(viewAfterLogin("lobby", true)).toBe("lobby");
    expect(viewAfterLogin("game", true)).toBe("game");
    expect(viewAfterLogin("loading", false)).toBe("lobby");
  });

  it("keeps fixed reasons for denied rooms without exposing server text", () => {
    const marker = "secret-server-marker";
    expect(errorCopy("room_full")).toBe(
      "This room is full. Leave it or try another code.",
    );
    expect(errorCopy("forbidden")).toBe(
      "That room cannot accept you now. Return to the lobby or try later.",
    );
    expect(errorCopy("bad_request")).toBe(
      "The server could not accept that request.",
    );
    expect(errorCopy("room_full")).not.toContain(marker);
  });

  it("uses a data fallback for local or untrusted avatar URLs", () => {
    expect(
      safeAvatarSource(
        "https://avatars.githubusercontent.com/u/123",
        "GitHub user",
      ),
    ).toBe("https://avatars.githubusercontent.com/u/123");
    const fallback = safeAvatarSource(
      "http://127.0.0.1:8788/local-avatar/local.png",
      "<local>",
    );
    expect(fallback.startsWith("data:image/svg+xml;charset=utf-8,")).toBe(true);
    expect(decodeURIComponent(fallback)).not.toContain("<local>");
  });

  it("distinguishes a failed leaderboard from an empty leaderboard", () => {
    expect(errorCopy("leaderboard_failed")).toBe(
      "Scores could not load. Retry.",
    );
    expect(errorCopy("leaderboard_empty")).toBeNull();
  });
});
