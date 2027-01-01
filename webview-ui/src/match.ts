import type {
  ClueView,
  GameEndMessage,
  ServerMessage,
  Snapshot,
} from "../../shared/protocol";
import { CLUE_MAX_LENGTH as MAX_CLUE_LENGTH } from "../../shared/protocol";

export interface TypingUser {
  id: string;
  username: string;
  lastSeenAt: number;
}

export interface MatchState {
  snapshot: Snapshot | null;
  clues: ClueView[];
  typingUsers: TypingUser[];
  ending: GameEndMessage | null;
  serverOffsetMs: number;
  errorSequence: number;
}

export function createMatchState(): MatchState {
  return {
    snapshot: null,
    clues: [],
    typingUsers: [],
    ending: null,
    serverOffsetMs: 0,
    errorSequence: 0,
  };
}

export function applyMatchMessage(
  state: MatchState,
  message: ServerMessage,
  receivedAt = Date.now(),
): MatchState {
  if (message.type === "snapshot") {
    const sameMatch =
      state.snapshot?.matchId === message.matchId &&
      state.snapshot?.code === message.code;
    const ending =
      sameMatch && state.ending
        ? state.ending
        : snapshotEnding(message);
    return {
      snapshot: message,
      clues: mergeClues(sameMatch ? state.clues : [], message.clues),
      typingUsers: [],
      ending,
      serverOffsetMs: message.serverTime - receivedAt,
      errorSequence: state.errorSequence,
    };
  }

  if (!state.snapshot) return state;

  switch (message.type) {
    case "chat_message":
      return {
        ...state,
        clues: mergeClues(state.clues, [message.message]),
      };
    case "typing":
      return {
        ...state,
        typingUsers: [
          ...state.typingUsers.filter(
            (player) => player.id !== message.userId,
          ),
          {
            id: message.userId,
            username: message.username,
            lastSeenAt: receivedAt,
          },
        ],
      };
    case "stop_typing":
      return {
        ...state,
        typingUsers: state.typingUsers.filter(
          (player) => player.id !== message.userId,
        ),
      };
    case "game_end":
      if (
        message.matchId !== state.snapshot.matchId ||
        state.ending
      ) {
        return state;
      }
      return { ...state, ending: message };
    case "error":
      return { ...state, errorSequence: state.errorSequence + 1 };
  }
}

export function countdownMilliseconds(
  state: MatchState,
  localNow = Date.now(),
): number {
  const deadline = state.snapshot?.deadline;
  if (deadline == null) return 0;
  return Math.max(
    0,
    deadline - (localNow + state.serverOffsetMs),
  );
}

export function activeTypingUsers(
  state: MatchState,
  now = Date.now(),
): TypingUser[] {
  return state.typingUsers.filter(
    (player) => now - player.lastSeenAt < 10_000,
  );
}

export function shouldSendTypingStop(
  phase: Snapshot["phase"],
): boolean {
  return phase === "writing";
}

export function shouldClearTypingTimer(
  previousMatchId: string,
  currentMatchId: string,
): boolean {
  return previousMatchId !== currentMatchId;
}

export function clueText(value: string): string | null {
  const text = value.trim();
  if (!text || text.length > MAX_CLUE_LENGTH) return null;
  return text;
}

export function clueAfterSend(
  draft: string,
  sent: boolean,
): string {
  return sent ? "" : draft;
}

export function guessText(value: string): string | null {
  return clueText(value);
}

export function guessSnapshotAfterSend(
  snapshot: Snapshot,
  sent: boolean,
): Snapshot | null {
  return sent ? snapshot : null;
}

export function guessSnapshotAfterError(
  submittedSnapshot: Snapshot | null,
  previousErrorSequence: number,
  currentErrorSequence: number,
): Snapshot | null {
  return currentErrorSequence > previousErrorSequence
    ? null
    : submittedSnapshot;
}

export function shouldAllowGuess(
  snapshot: Snapshot,
  submittedSnapshot: Snapshot | null,
): boolean {
  return (
    snapshot.phase === "guess" &&
    submittedSnapshot !== snapshot
  );
}

function mergeClues(
  first: ClueView[],
  second: ClueView[],
): ClueView[] {
  const byId = new Map<string, ClueView>();
  for (const clue of first) byId.set(clue.id, clue);
  for (const clue of second) byId.set(clue.id, clue);
  return [...byId.values()].slice(-200);
}

function snapshotEnding(snapshot: Snapshot): GameEndMessage | null {
  if (
    snapshot.status !== "finished" ||
    snapshot.winner === null ||
    snapshot.word === null ||
    snapshot.whiteId === null ||
    snapshot.lastResult === null
  ) {
    return null;
  }
  return {
    type: "game_end",
    matchId: snapshot.matchId,
    winner: snapshot.winner,
    word: snapshot.word,
    whiteId: snapshot.whiteId,
    round: snapshot.round,
    at: snapshot.serverTime,
    lastResult: snapshot.lastResult,
  };
}
