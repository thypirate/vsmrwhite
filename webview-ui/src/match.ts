import type {
  ClueView,
  GameEndMessage,
  ServerMessage,
  Snapshot,
} from "../../shared/protocol";

export interface TypingUser {
  id: string;
  username: string;
}

export interface MatchState {
  snapshot: Snapshot | null;
  clues: ClueView[];
  typingUsers: TypingUser[];
  ending: GameEndMessage | null;
  serverOffsetMs: number;
}

export function createMatchState(): MatchState {
  return {
    snapshot: null,
    clues: [],
    typingUsers: [],
    ending: null,
    serverOffsetMs: 0,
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
      if (
        state.typingUsers.some(
          (player) => player.id === message.userId,
        )
      ) {
        return state;
      }
      return {
        ...state,
        typingUsers: [
          ...state.typingUsers,
          { id: message.userId, username: message.username },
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
      return state;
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
