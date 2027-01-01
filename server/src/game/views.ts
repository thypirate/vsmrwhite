/**
 * Private views and wire serializers for Mr. White.
 *
 * This is the only place stored game state becomes wire data. Every payload
 * is built field by field from an allowlist; the engine state is never spread
 * into a message. Each viewer gets their own snapshot with only their own
 * role and vote, and the White identity/word stay hidden until the plan
 * allows them.
 */

import {
  MAX_PLAYERS,
  type BallotView,
  type ChatMessageEvent,
  type ClueView,
  type ErrorCode,
  type ErrorMessage,
  type GameEndMessage,
  type PlayerView,
  type Snapshot,
  type StopTypingEvent,
  type TypingEvent,
  type VoteResultView,
} from "../../../shared/protocol";
import type { Clue, GameState, Seat, VoteResolution } from "./engine";

/** The authenticated socket a snapshot is built for. */
export interface Viewer {
  seatId: string;
  connectionId: string;
}

/** True only when this connection is still the seat's current binding. */
export function isCurrentViewer(state: GameState, viewer: Viewer): boolean {
  const seat = state.seats.find((candidate) => candidate.id === viewer.seatId);
  return !!seat && seat.connectionId === viewer.connectionId;
}

function toPlayerView(seat: Seat, hostId: string | null): PlayerView {
  return {
    id: seat.id,
    username: seat.username,
    avatarUrl: seat.avatarUrl,
    isHost: seat.id === hostId,
    isAlive: seat.alive,
    connected: seat.connectionId !== null,
  };
}

function toClueView(state: GameState, clue: Clue): ClueView {
  const author = state.seats.find((seat) => seat.id === clue.playerId);
  return {
    id: clue.id,
    playerId: clue.playerId,
    username: author?.username ?? "",
    avatarUrl: author?.avatarUrl ?? "",
    text: clue.text,
    at: clue.at,
  };
}

function toVoteResultView(result: VoteResolution): VoteResultView {
  const ballots: BallotView[] = result.ballots.map((ballot) => ({
    voterId: ballot.voterId,
    targetId: ballot.targetId,
  }));
  return {
    round: result.round,
    eliminatedId: result.eliminatedId,
    captured: result.captured,
    ballots,
  };
}

/**
 * Build the private snapshot for one current seat. Returns null for an
 * unknown seat or a replaced/stale connection; the room sends nothing to
 * those sockets.
 */
export function snapshotFor(
  state: GameState,
  viewer: Viewer,
  now: number,
): Snapshot | null {
  const seat = state.seats.find((candidate) => candidate.id === viewer.seatId);
  if (!seat || seat.connectionId !== viewer.connectionId) return null;

  const finished = state.status === "finished";
  // Capture is public the moment the vote resolves into the guess phase.
  const whiteRevealed =
    finished || (state.status === "playing" && state.phase === "guess");
  const isWhite = state.whiteId !== null && viewer.seatId === state.whiteId;

  let phase: Snapshot["phase"];
  if (state.status === "waiting") phase = "waiting";
  else if (finished) phase = "finished";
  else phase = state.phase ?? "writing";

  const myVote =
    state.phase === "voting"
      ? (state.ballots.find((ballot) => ballot.voterId === viewer.seatId)
          ?.targetId ?? null)
      : null;

  let myRole: Snapshot["myRole"] = null;
  let word: string | null = null;
  if (state.status !== "waiting") {
    myRole = isWhite ? "mr_white" : "civilian";
    // Civilians see the word during play. White sees null through the guess
    // phase and only receives the word once the match is finished.
    if (finished || !isWhite) word = state.word;
  }

  const snapshot: Snapshot = {
    type: "snapshot",
    serverTime: now,
    matchId: state.matchId,
    code: state.code,
    language: state.language,
    status: state.status,
    phase,
    round: state.round,
    deadline: state.deadline,
    hostId: state.hostId,
    maxPlayers: MAX_PLAYERS,
    roster: state.seats.map((candidate) =>
      toPlayerView(candidate, state.hostId),
    ),
    clues: state.clues.map((clue) => toClueView(state, clue)),
    lastResult: state.lastResult ? toVoteResultView(state.lastResult) : null,
    myVote,
    myRole,
    word,
    whiteId: whiteRevealed ? state.whiteId : null,
    winner: state.winner,
  };

  return snapshot;
}

/** The terminal message sent once per current seat on the end transition. */
export function buildGameEnd(state: GameState, at?: number): GameEndMessage {
  if (
    state.status !== "finished" ||
    state.winner === null ||
    state.word === null ||
    state.whiteId === null ||
    state.lastResult === null
  ) {
    throw new Error(
      "game_end requires a finished match with word, White and a resolved vote",
    );
  }
  return {
    type: "game_end",
    matchId: state.matchId,
    winner: state.winner,
    word: state.word,
    whiteId: state.whiteId,
    round: state.round,
    at: at ?? state.endedAt ?? 0,
    lastResult: toVoteResultView(state.lastResult),
  };
}

export function buildClueEvent(
  state: GameState,
  clue: Clue,
): ChatMessageEvent {
  return { type: "chat_message", message: toClueView(state, clue) };
}

export function buildTypingEvent(
  state: GameState,
  seatId: string,
): TypingEvent | null {
  const seat = state.seats.find((candidate) => candidate.id === seatId);
  if (!seat) return null;
  return { type: "typing", userId: seat.id, username: seat.username };
}

export function buildStopTypingEvent(userId: string): StopTypingEvent {
  return { type: "stop_typing", userId };
}

/** Fixed code-only error frame. It never carries input or exception text. */
export function buildError(code: ErrorCode): ErrorMessage {
  return { type: "error", code };
}
