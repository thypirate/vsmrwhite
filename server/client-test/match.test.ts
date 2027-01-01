import { describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import type {
  ChatMessageEvent,
  GameEndMessage,
  Snapshot,
} from "../../shared/protocol";
import {
  applyMatchMessage,
  activeTypingUsers,
  clueAfterSend,
  clueText,
  createMatchState,
  countdownMilliseconds,
  guessSnapshotAfterError,
  guessSnapshotAfterSend,
  guessText,
  shouldAllowGuess,
  shouldClearTypingTimer,
  shouldSendTypingStop,
} from "../../webview-ui/src/match";

function snapshot(
  overrides: Partial<Snapshot> = {},
): Snapshot {
  return {
    type: "snapshot",
    serverTime: 60_000,
    matchId: "match-1",
    code: "ABC234",
    language: "pt",
    status: "playing",
    phase: "writing",
    round: 1,
    deadline: 100_000,
    hostId: "player-1",
    maxPlayers: 10,
    roster: [
      {
        id: "player-1",
        username: "<host>",
        avatarUrl: "https://avatars.githubusercontent.com/u/1",
        isHost: true,
        isAlive: true,
        connected: true,
      },
      {
        id: "player-2",
        username: "other",
        avatarUrl: "https://avatars.githubusercontent.com/u/2",
        isHost: false,
        isAlive: true,
        connected: true,
      },
    ],
    clues: [],
    lastResult: null,
    myVote: null,
    myRole: "civilian",
    word: "island",
    whiteId: null,
    winner: null,
    ...overrides,
  };
}

function clue(id: string, text: string): ChatMessageEvent {
  return {
    type: "chat_message",
    message: {
      id,
      playerId: "player-2",
      username: "<script>player</script>",
      avatarUrl: "http://127.0.0.1:8788/local-avatar/player-2.png",
      text,
      at: 61_000,
    },
  };
}

describe("server-owned match state", () => {
  it("clears typing timers when the match identity changes", () => {
    expect(shouldClearTypingTimer("match-1", "match-1")).toBe(false);
    expect(shouldClearTypingTimer("match-1", "match-2")).toBe(true);
  });

  it("limits guesses and reopens them after a server error", () => {
    const guessSnapshot = snapshot({ phase: "guess" });
    const submitted = guessSnapshotAfterSend(guessSnapshot, true);

    expect(guessText(` ${"a".repeat(500)} `)).toHaveLength(500);
    expect(guessText("x".repeat(501))).toBeNull();
    expect(guessSnapshotAfterError(submitted, 0, 1)).toBeNull();
  });

  it("reopens a guess when match errors advance the sequence", () => {
    const state = applyMatchMessage(
      createMatchState(),
      snapshot({ phase: "guess", myRole: "mr_white" }),
      1_000,
    );
    const submitted = guessSnapshotAfterSend(state.snapshot!, true);
    const previousErrorSequence = state.errorSequence;
    const afterError = applyMatchMessage(
      state,
      { type: "error", code: "wrong_phase" },
      2_000,
    );

    expect(afterError.errorSequence).toBe(previousErrorSequence + 1);
    const reopened = guessSnapshotAfterError(
      submitted,
      previousErrorSequence,
      afterError.errorSequence,
    );
    expect(reopened).toBeNull();
    expect(shouldAllowGuess(afterError.snapshot!, reopened)).toBe(true);
  });

  it("keeps a failed guess available and allows a retry on a new snapshot", () => {
    const guessSnapshot = snapshot({
      phase: "guess",
      deadline: 90_000,
      lastResult: {
        round: 1,
        eliminatedId: "player-1",
        captured: true,
        ballots: [],
      },
      myRole: "mr_white",
    });
    const failed = guessSnapshotAfterSend(guessSnapshot, false);
    expect(shouldAllowGuess(guessSnapshot, failed)).toBe(true);

    const sent = guessSnapshotAfterSend(guessSnapshot, true);
    expect(shouldAllowGuess(guessSnapshot, sent)).toBe(false);
    expect(
      shouldAllowGuess(
        snapshot({ ...guessSnapshot, serverTime: 61_000 }),
        sent,
      ),
    ).toBe(true);
  });

  it("keeps a clue draft after a failed send and limits its text", () => {
    expect(clueAfterSend(" clue draft ", false)).toBe(" clue draft ");
    expect(clueAfterSend(" clue draft ", true)).toBe("");
    expect(clueText(` ${"a".repeat(500)} `)).toHaveLength(500);
    expect(clueText("x".repeat(501))).toBeNull();
  });

  it("does not send typing_stop after writing has ended", () => {
    expect(shouldSendTypingStop("writing")).toBe(true);
    expect(shouldSendTypingStop("voting")).toBe(false);
    expect(shouldSendTypingStop("result")).toBe(false);
  });

  it("expires typing names locally after ten seconds", () => {
    const state = applyMatchMessage(
      createMatchState(),
      snapshot(),
      1_000,
    );
    const typing = applyMatchMessage(
      state,
      { type: "typing", userId: "player-2", username: "other" },
      2_000,
    );

    expect(activeTypingUsers(typing, 11_999)).toHaveLength(1);
    expect(activeTypingUsers(typing, 12_000)).toEqual([]);
  });

  it("uses the server deadline and clock offset for the countdown", () => {
    const state = applyMatchMessage(
      createMatchState(),
      snapshot(),
      1_000,
    );

    expect(countdownMilliseconds(state, 31_000)).toBe(10_000);
    expect(countdownMilliseconds(state, 41_000)).toBe(0);
    expect(state.snapshot?.phase).toBe("writing");
  });

  it("does not advance phase or round when local time reaches the deadline", () => {
    const state = applyMatchMessage(
      createMatchState(),
      snapshot(),
      1_000,
    );
    const afterDeadline = applyMatchMessage(
      state,
      {
        type: "error",
        code: "wrong_phase",
      },
      50_000,
    );

    expect(countdownMilliseconds(afterDeadline, 50_000)).toBe(0);
    expect(afterDeadline.snapshot).toMatchObject({
      phase: "writing",
      round: 1,
    });
  });

  it("deduplicates a clue from a snapshot and chat_message", () => {
    const started = applyMatchMessage(
      createMatchState(),
      snapshot(),
      900,
    );
    const first = applyMatchMessage(
      started,
      clue("clue-1", "<img src=x onerror=alert(1)>"),
      1_000,
    );
    const second = applyMatchMessage(
      first,
      snapshot({
        clues: [
          {
            id: "clue-1",
            playerId: "player-2",
            username: "<script>player</script>",
            avatarUrl: "http://127.0.0.1:8788/local-avatar/player-2.png",
            text: "<img src=x onerror=alert(1)>",
            at: 61_000,
          },
        ],
      }),
      2_000,
    );

    expect(second.clues).toHaveLength(1);
    expect(second.clues[0]).toMatchObject({
      id: "clue-1",
      text: "<img src=x onerror=alert(1)>",
      username: "<script>player</script>",
    });
  });

  it("deduplicates repeated chat_message events", () => {
    const started = applyMatchMessage(
      createMatchState(),
      snapshot(),
      1_000,
    );
    const first = applyMatchMessage(
      started,
      clue("clue-1", "same clue"),
      1_100,
    );
    const repeated = applyMatchMessage(
      first,
      clue("clue-1", "same clue"),
      1_200,
    );

    expect(repeated.clues).toHaveLength(1);
  });

  it("builds an ending from a finished snapshot alone", () => {
    const state = applyMatchMessage(
      createMatchState(),
      snapshot({
        status: "finished",
        phase: "finished",
        deadline: null,
        round: 3,
        winner: "civilians",
        word: "island",
        whiteId: "player-2",
        lastResult: {
          round: 3,
          eliminatedId: "player-2",
          captured: true,
          ballots: [],
        },
      }),
      1_000,
    );

    expect(state.ending).toMatchObject({
      matchId: "match-1",
      winner: "civilians",
      word: "island",
      whiteId: "player-2",
      round: 3,
    });
  });

  it("renders names and clues without a raw HTML API", async () => {
    const source = await readFile(
      new URL(
        "../../webview-ui/src/components/GameRoom.tsx",
        import.meta.url,
      ),
      "utf8",
    );
    expect(source).not.toContain("dangerouslySetInnerHTML");
    expect(source).toContain("{message.text}");
    expect(source).toContain("{message.username}");
    expect(source).toContain("<span>{player.username}</span>");
  });

  it("shows one ending for repeated messages and reconnect snapshots", () => {
    const start = applyMatchMessage(
      createMatchState(),
      snapshot(),
      1_000,
    );
    const end: GameEndMessage = {
      type: "game_end",
      matchId: "match-1",
      winner: "civilians",
      word: "island",
      whiteId: "player-2",
      round: 3,
      at: 90_000,
      lastResult: {
        round: 3,
        eliminatedId: "player-2",
        captured: true,
        ballots: [],
      },
    };
    const first = applyMatchMessage(start, end, 2_000);
    const repeated = applyMatchMessage(first, { ...end }, 3_000);
    const reconnect = applyMatchMessage(
      repeated,
      snapshot({
        status: "finished",
        phase: "finished",
        round: 3,
        deadline: null,
        winner: "civilians",
        word: "island",
        whiteId: "player-2",
      }),
      4_000,
    );

    expect(first.ending).toBe(end);
    expect(repeated.ending).toBe(first.ending);
    expect(reconnect.ending).toBe(first.ending);
  });

  it("ignores an ending from an old match", () => {
    const old = applyMatchMessage(
      createMatchState(),
      snapshot(),
      1_000,
    );
    const current = applyMatchMessage(
      old,
      snapshot({
        matchId: "match-2",
        code: "ZX9876",
      }),
      2_000,
    );

    expect(
      applyMatchMessage(
        current,
        {
          type: "game_end",
          matchId: "match-1",
          winner: "mr_white",
          word: "old",
          whiteId: "player-2",
          round: 9,
          at: 90_000,
          lastResult: {
            round: 9,
            eliminatedId: "player-1",
            captured: false,
            ballots: [],
          },
        },
        3_000,
      ).ending,
    ).toBeNull();
  });

  it("clears clues, typing and endings when the room or match changes", () => {
    let state = createMatchState();
    state = applyMatchMessage(state, snapshot(), 1_000);
    state = applyMatchMessage(
      state,
      clue("clue-1", "first room"),
      1_100,
    );
    state = applyMatchMessage(
      state,
      { type: "typing", userId: "player-2", username: "other" },
      1_200,
    );
    state = applyMatchMessage(
      state,
      {
        type: "game_end",
        matchId: "match-1",
        winner: "mr_white",
        word: "island",
        whiteId: "player-2",
        round: 1,
        at: 90_000,
        lastResult: {
          round: 1,
          eliminatedId: "player-1",
          captured: false,
          ballots: [],
        },
      },
      1_300,
    );

    const next = applyMatchMessage(
      state,
      snapshot({
        matchId: "match-2",
        code: "ZX9876",
        phase: "waiting",
        status: "waiting",
        deadline: null,
      }),
      2_000,
    );

    expect(next.clues).toEqual([]);
    expect(next.typingUsers).toEqual([]);
    expect(next.ending).toBeNull();
  });
});
