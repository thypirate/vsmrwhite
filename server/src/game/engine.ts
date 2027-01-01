/**
 * Pure game rules for Mr. White.
 *
 * The engine owns the match state machine and every rule from plan section 5.
 * It performs no I/O, no clocks and no randomness of its own: the caller
 * passes the current server time and an injectable random source, so every
 * transition is deterministic in tests and the Worker can pass a secure
 * source in production.
 *
 * The engine never mutates the state passed in. It deep-clones the JSON-safe
 * state first and returns the clone. The Durable Object layer must still
 * reload storage after any outside await before calling the engine again.
 */

import {
  CLUES_IN_SNAPSHOT,
  CLUE_MAX_LENGTH,
  MAX_PLAYERS,
  MIN_PLAYERS_TO_START,
  type ErrorCode,
  type Language,
  type SnapshotPhase,
  type Winner,
} from "../../../shared/protocol";
import { drawWord } from "./words";

/* ------------------------------------------------------------------ */
/* Timing and bounds (plan section 5 "Rules" and alarm table)          */
/* ------------------------------------------------------------------ */

export const WRITING_MS = 40_000;
export const VOTING_MS = 60_000;
export const RESULT_MS = 6_000;
export const GUESS_MS = 30_000;
/** How long an empty/dead room waits for a return before deletion. */
export const ABANDON_GRACE_MS = 60_000;
/** Empty waiting room, and finished rooms kept for reconnects. */
export const EMPTY_TTL_MS = 10 * 60_000;
export const FINISHED_TTL_MS = 10 * 60_000;

export const MAX_CLUES = CLUES_IN_SNAPSHOT;
export const CLUE_LIMIT = CLUE_MAX_LENGTH;
export const SEAT_LIMIT = MAX_PLAYERS;
export const START_MIN = MIN_PLAYERS_TO_START;

const USERNAME_MAX = 64;
const AVATAR_MAX = 512;

/* ------------------------------------------------------------------ */
/* State                                                               */
/* ------------------------------------------------------------------ */

export type ActivePhase = "writing" | "voting" | "result" | "guess";

export interface Seat {
  /** Verified GitHub numeric id as a string. */
  id: string;
  username: string;
  avatarUrl: string;
  /** Join order timestamp; the seats array itself stays in join order. */
  joinedAt: number;
  alive: boolean;
  /** Deliberate leave in an active match. A dropped socket never sets it. */
  left: boolean;
  /** Current authenticated socket attachment id; null when offline. */
  connectionId: string | null;
}

export interface Clue {
  id: string;
  playerId: string;
  text: string;
  at: number;
}

export interface Ballot {
  voterId: string;
  targetId: string;
  at: number;
}

export type ResolutionReason = "majority" | "tie" | "no_votes";

export interface VoteResolution {
  round: number;
  eliminatedId: string;
  captured: boolean;
  /** Copy of every valid ballot used for this resolution. */
  ballots: Ballot[];
  reason: ResolutionReason;
  /** Tied leaders (D4) or all living seats (D5), in join order. */
  candidates: string[];
  at: number;
}

/**
 * The single structured value stored under the Durable Object `state` key.
 * It is JSON-safe so it round-trips through SQLite storage and restarts.
 */
export interface GameState {
  version: 1;
  code: string;
  matchId: string;
  language: Language;
  createdAt: number;
  hostId: string | null;
  status: "waiting" | "playing" | "finished";
  /** Null in the waiting room and after finish. */
  phase: ActivePhase | null;
  /** 0 in the waiting room, 1+ during a match. */
  round: number;
  /** Absolute deadline of the active phase, in server ms. */
  deadline: number | null;
  /** Absolute end of the no-connection grace window, or null. */
  abandonAt: number | null;
  /** Join-ordered seats. Never removed during play. */
  seats: Seat[];
  /** Secret until the match starts; null before then. */
  word: string | null;
  /** Secret until capture/finish; null before the match starts. */
  whiteId: string | null;
  clues: Clue[];
  /** Ballots for the current vote only; cleared on resolution. */
  ballots: Ballot[];
  lastResult: VoteResolution | null;
  winner: Winner | null;
  endedAt: number | null;
  /** Absolute time at which an empty/finished room may be deleted. */
  cleanupAt: number | null;
  /** Next score delivery attempt; null when nothing is pending. */
  scoreRetryAt: number | null;
  /** The caught White has used their single guess. */
  guessUsed: boolean;
}

export interface SeatProfile {
  id: string;
  username: string;
  avatarUrl: string;
}

/* ------------------------------------------------------------------ */
/* Events and results                                                  */
/* ------------------------------------------------------------------ */

export type Rng = () => number;

export interface EngineContext {
  now: number;
  rng: Rng;
}

/** The match, round and expected phase stamped on every gameplay action. */
export interface ActionStamp {
  matchId: string;
  round: number;
  phase: SnapshotPhase;
}

export type GameEvent =
  | { type: "addSeat"; connectionId: string; seat: SeatProfile }
  | { type: "start"; seatId: string; connectionId: string } & ActionStamp
  | {
      type: "clue";
      seatId: string;
      connectionId: string;
      clueId: string;
      text: string;
    } & ActionStamp
  | {
      type: "typing";
      seatId: string;
      connectionId: string;
      active: boolean;
    } & ActionStamp
  | { type: "startVote"; seatId: string; connectionId: string } & ActionStamp
  | {
      type: "vote";
      seatId: string;
      connectionId: string;
      targetId: string;
    } & ActionStamp
  | { type: "guess"; seatId: string; connectionId: string; text: string } & ActionStamp
  | { type: "leave"; seatId: string; connectionId: string }
  | { type: "disconnect"; seatId: string; connectionId: string }
  | { type: "reconnect"; seatId: string; connectionId: string }
  | { type: "tick" };

export interface StepResult {
  /** A fresh state object; the input state is never mutated. */
  state: GameState;
  /** Set when the event was rejected. The room sends this fixed code. */
  error?: ErrorCode;
  /** The room reached the abandonment deletion time: delete without score. */
  abandoned?: boolean;
  /** This call moved the match into the finished status. */
  becameFinished?: boolean;
}

/* ------------------------------------------------------------------ */
/* Construction and small pure helpers                                 */
/* ------------------------------------------------------------------ */

export function createWaitingState(input: {
  code: string;
  matchId: string;
  language: Language;
  now: number;
}): GameState {
  return {
    version: 1,
    code: input.code,
    matchId: input.matchId,
    language: input.language,
    createdAt: input.now,
    hostId: null,
    status: "waiting",
    phase: null,
    round: 0,
    deadline: null,
    abandonAt: null,
    seats: [],
    word: null,
    whiteId: null,
    clues: [],
    ballots: [],
    lastResult: null,
    winner: null,
    endedAt: null,
    cleanupAt: input.now + EMPTY_TTL_MS,
    scoreRetryAt: null,
    guessUsed: false,
  };
}

function cloneState(state: GameState): GameState {
  // The state is JSON-safe by design; a JSON clone keeps the engine pure
  // and survives the same round trip the Durable Object storage uses.
  return JSON.parse(JSON.stringify(state)) as GameState;
}

function clampBound(value: string, max: number): string {
  return (typeof value === "string" ? value : "").slice(0, max);
}

/** Uniform index in [0, length) using the injected source. */
export function pickIndex(length: number, rng: Rng): number {
  if (length <= 0) throw new Error("pickIndex requires a non-empty list");
  return Math.min(length - 1, Math.floor(rng() * length));
}

/**
 * Fold a guess/word for comparison: lower case, strip accents and other
 * diacritics (NFD splits them into combining marks), turn hyphens into
 * spaces, then collapse repeated whitespace.
 */
export function normalizeGuess(input: string): string {
  return input
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/-/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function seatById(state: GameState, id: string): Seat | undefined {
  return state.seats.find((seat) => seat.id === id);
}

function connectedSeats(state: GameState): Seat[] {
  return state.seats.filter((seat) => seat.connectionId !== null);
}

/**
 * Current-binding check for actions that require an authenticated socket.
 * Stale sockets are normally dropped by the room before reaching the engine;
 * this is the second line of defence.
 */
function actorSeat(
  state: GameState,
  seatId: string,
  connectionId: string,
): { seat?: Seat; error?: ErrorCode } {
  const seat = seatById(state, seatId);
  if (!seat) return { error: "not_in_room" };
  if (seat.connectionId !== connectionId) return { error: "forbidden" };
  return { seat };
}

/**
 * Choose the host from the first connected living seat in join order.
 * Keeps an existing eligible host; callers invoke this after departure,
 * elimination and return.
 */
function recomputeHost(state: GameState): void {
  const current = state.hostId ? seatById(state, state.hostId) : undefined;
  if (current && current.alive && current.connectionId !== null) return;
  const next = state.seats.find(
    (seat) => seat.alive && seat.connectionId !== null,
  );
  state.hostId = next ? next.id : null;
}

function currentSnapshotPhase(state: GameState): SnapshotPhase {
  if (state.status === "waiting") return "waiting";
  if (state.status === "finished") return "finished";
  return state.phase ?? "writing";
}

/**
 * Reject a gameplay action stamped for another match, round or phase. Called
 * after due time has been settled. A stale guess gets the same fixed refusal
 * as any other disallowed guess and never uses up the single try.
 */
function stampError(state: GameState, event: GameEvent): ErrorCode | undefined {
  switch (event.type) {
    case "start":
    case "clue":
    case "typing":
    case "startVote":
    case "vote":
    case "guess":
      if (
        event.matchId !== state.matchId ||
        event.round !== state.round ||
        event.phase !== currentSnapshotPhase(state)
      ) {
        return event.type === "guess" ? "guess_not_allowed" : "wrong_phase";
      }
      return undefined;
    default:
      return undefined;
  }
}

/* ------------------------------------------------------------------ */
/* Phase transitions                                                   */
/* ------------------------------------------------------------------ */

function beginVoting(state: GameState, now: number): void {
  state.phase = "voting";
  state.ballots = [];
  state.deadline = now + VOTING_MS;
}

function beginNextRound(state: GameState, now: number): void {
  state.round += 1;
  state.phase = "writing";
  state.deadline = now + WRITING_MS;
  // Clear the previous round's result; word, roles and clues persist.
  state.lastResult = null;
}

function finishMatch(state: GameState, winner: Winner, now: number): void {
  state.status = "finished";
  state.phase = null;
  state.deadline = null;
  state.abandonAt = null;
  state.winner = winner;
  state.endedAt = now;
  state.ballots = [];
  // Keep cleanupAt null while anyone is connected. It is armed for ten
  // minutes empty when the last seat drops or leaves, or immediately from
  // finish when nobody is connected.
  state.cleanupAt =
    connectedSeats(state).length === 0 ? now + FINISHED_TTL_MS : null;
  // Queue scoring once. The room reserves the retry time before the call.
  state.scoreRetryAt = now;
}

/**
 * Count ballots, apply D4 (random among tied leaders) or D5 (random living
 * player with no ballots), mark exactly one living seat out, then take the
 * capture-first decision:
 *   captured White -> guess phase;
 *   civilian out with at most one living civilian left -> White escapes;
 *   otherwise -> six-second result phase.
 */
function resolveVote(state: GameState, now: number, rng: Rng): void {
  const ballots = state.ballots.map((ballot) => ({ ...ballot }));
  const living = state.seats.filter((seat) => seat.alive);

  let eliminatedId: string;
  let reason: ResolutionReason;
  let candidates: string[];

  if (ballots.length === 0) {
    // D5: nobody voted, so a random living player goes out.
    candidates = living.map((seat) => seat.id);
    eliminatedId = candidates[pickIndex(candidates.length, rng)];
    reason = "no_votes";
  } else {
    const tally = new Map<string, number>();
    for (const ballot of ballots) {
      tally.set(ballot.targetId, (tally.get(ballot.targetId) ?? 0) + 1);
    }
    let maxVotes = 0;
    for (const count of tally.values()) maxVotes = Math.max(maxVotes, count);
    const leaders = new Set(
      [...tally.entries()]
        .filter(([, count]) => count === maxVotes)
        .map(([id]) => id),
    );
    // Join order makes the candidate order stable for tests and draws.
    candidates = state.seats
      .map((seat) => seat.id)
      .filter((id) => leaders.has(id));
    if (candidates.length === 1) {
      eliminatedId = candidates[0];
      reason = "majority";
    } else {
      // D4: random player among the tied leaders.
      eliminatedId = candidates[pickIndex(candidates.length, rng)];
      reason = "tie";
    }
  }

  const eliminated = seatById(state, eliminatedId);
  if (!eliminated || !eliminated.alive) {
    // Defensive: a validated vote always targets a living seat.
    throw new Error("vote resolution selected a non-living seat");
  }
  eliminated.alive = false;

  state.lastResult = {
    round: state.round,
    eliminatedId,
    captured: eliminatedId === state.whiteId,
    ballots,
    reason,
    candidates,
    at: now,
  };
  state.ballots = [];

  recomputeHost(state);

  if (eliminatedId === state.whiteId) {
    // Capture first: the caught White gets the final guess.
    state.phase = "guess";
    state.deadline = now + GUESS_MS;
    state.guessUsed = false;
    return;
  }

  const livingCivilians = state.seats.filter(
    (seat) => seat.alive && seat.id !== state.whiteId,
  ).length;

  if (livingCivilians <= 1) {
    // Last chance rule: with at most one civilian left, White escapes now.
    finishMatch(state, "mr_white", now);
    return;
  }

  state.phase = "result";
  state.deadline = now + RESULT_MS;
}

/**
 * D6: voting ends early only when every living seat that has not
 * deliberately left has a ballot. A dropped player still owes a vote, so
 * drops and returns never call this; only a vote or a deliberate leave do.
 */
function maybeResolveEarly(state: GameState, now: number, rng: Rng): void {
  if (state.phase !== "voting") return;
  const owed = state.seats.filter((seat) => seat.alive && !seat.left);
  if (owed.length === 0) return; // require at least one owed voter
  const voted = new Set(state.ballots.map((ballot) => ballot.voterId));
  if (owed.every((seat) => voted.has(seat.id))) {
    resolveVote(state, now, rng);
  }
}

/**
 * Advance every due phase once. At a deadline with zero connected seats the
 * transition is deferred for ABANDON_GRACE_MS; the original deadline stays
 * in the past and remains closed to input. Returns abandoned=true when the
 * grace window has expired and the room must delete without scoring.
 */
function settle(state: GameState, now: number, rng: Rng): { abandoned: boolean } {
  if (state.status !== "playing") return { abandoned: false };

  if (state.abandonAt !== null && now >= state.abandonAt) {
    return { abandoned: true };
  }

  let guard = 0;
  while (
    state.status === "playing" &&
    state.phase !== null &&
    state.deadline !== null &&
    now >= state.deadline &&
    guard < 8
  ) {
    guard += 1;

    if (state.abandonAt !== null) {
      // Grace is scheduled and not expired (checked above): hold.
      break;
    }

    if (connectedSeats(state).length === 0) {
      const graceEnd = state.deadline + ABANDON_GRACE_MS;
      if (now >= graceEnd) return { abandoned: true };
      state.abandonAt = graceEnd;
      break;
    }

    // Any connected seat (including an eliminated spectator) keeps time
    // moving, so a pending grace is cleared.
    state.abandonAt = null;

    switch (state.phase) {
      case "writing":
        beginVoting(state, now);
        break;
      case "voting":
        resolveVote(state, now, rng);
        break;
      case "result":
        beginNextRound(state, now);
        break;
      case "guess":
        // No correct guess before the deadline: civilians win.
        finishMatch(state, "civilians", now);
        break;
    }
  }

  return { abandoned: false };
}

/* ------------------------------------------------------------------ */
/* Roster changes                                                      */
/* ------------------------------------------------------------------ */

function removeWaitingSeat(state: GameState, seatId: string, now: number): void {
  state.seats = state.seats.filter((seat) => seat.id !== seatId);
  recomputeHost(state);
  if (state.seats.length === 0) {
    state.hostId = null;
    state.cleanupAt = now + EMPTY_TTL_MS;
  }
}

function applyAddSeat(
  state: GameState,
  event: Extract<GameEvent, { type: "addSeat" }>,
  now: number,
): ErrorCode | undefined {
  if (state.status !== "waiting") return "forbidden";
  if (seatById(state, event.seat.id)) return "bad_request";
  if (state.seats.length >= SEAT_LIMIT) return "room_full";

  state.seats.push({
    id: event.seat.id,
    username: clampBound(event.seat.username, USERNAME_MAX),
    avatarUrl: clampBound(event.seat.avatarUrl, AVATAR_MAX),
    joinedAt: now,
    alive: true,
    left: false,
    connectionId: event.connectionId,
  });
  if (state.hostId === null) state.hostId = event.seat.id;
  state.cleanupAt = null;
  return undefined;
}

function applyDisconnect(
  state: GameState,
  event: Extract<GameEvent, { type: "disconnect" }>,
  now: number,
): void {
  const seat = seatById(state, event.seatId);
  if (!seat) return; // already gone: idempotent
  if (seat.connectionId !== event.connectionId) return; // stale socket

  seat.connectionId = null;
  if (state.status === "waiting") {
    removeWaitingSeat(state, seat.id, now);
    return;
  }
  // In play the seat, life and ballot are kept. No D6 check after a drop.
  recomputeHost(state);
  if (state.status === "finished") {
    state.cleanupAt =
      connectedSeats(state).length === 0 ? now + FINISHED_TTL_MS : null;
  }
}

function applyLeave(
  state: GameState,
  event: Extract<GameEvent, { type: "leave" }>,
  ctx: EngineContext,
): void {
  const seat = seatById(state, event.seatId);
  if (!seat) return;
  if (seat.connectionId !== event.connectionId) return; // stale socket

  if (state.status === "waiting") {
    removeWaitingSeat(state, seat.id, ctx.now);
    return;
  }

  // Deliberate leave in play: keep the seat, life and ballot, but mark the
  // player as no longer owing a vote.
  seat.left = true;
  seat.connectionId = null;
  recomputeHost(state);

  if (state.status === "finished") {
    state.cleanupAt =
      connectedSeats(state).length === 0
        ? ctx.now + FINISHED_TTL_MS
        : null;
    return;
  }

  if (state.status === "playing" && state.phase === "voting") {
    maybeResolveEarly(state, ctx.now, ctx.rng);
  }
}

function applyReconnect(
  state: GameState,
  event: Extract<GameEvent, { type: "reconnect" }>,
  ctx: EngineContext,
): { error?: ErrorCode; abandoned?: boolean } {
  const seat = seatById(state, event.seatId);
  if (!seat) return { error: "not_in_room" };

  // Expiry is checked again here because the pre-settle may have just
  // computed the grace end for a very late alarm.
  if (state.abandonAt !== null && ctx.now >= state.abandonAt) {
    return { abandoned: true };
  }

  seat.connectionId = event.connectionId;
  seat.left = false;
  if (state.hostId === null) recomputeHost(state);
  if (state.status === "finished") state.cleanupAt = null;

  if (state.abandonAt !== null) {
    // A verified seat returned inside the grace window: clear it and settle
    // the overdue phase immediately, with no extra guess/phase time.
    state.abandonAt = null;
    const result = settle(state, ctx.now, ctx.rng);
    if (result.abandoned) return { abandoned: true };
  }
  return {};
}

/* ------------------------------------------------------------------ */
/* Gameplay actions                                                    */
/* ------------------------------------------------------------------ */

function applyStart(
  state: GameState,
  event: Extract<GameEvent, { type: "start" }>,
  ctx: EngineContext,
): ErrorCode | undefined {
  if (state.status !== "waiting") return "wrong_phase";
  const actor = actorSeat(state, event.seatId, event.connectionId);
  if (actor.error) return actor.error;
  if (state.hostId !== event.seatId) return "not_host";

  const connected = state.seats.filter((seat) => seat.connectionId !== null);
  if (
    state.seats.length < START_MIN ||
    state.seats.length > SEAT_LIMIT ||
    connected.length !== state.seats.length
  ) {
    return "bad_request";
  }

  // Draw order is fixed for deterministic scripted randomness: White first,
  // then the word.
  const whiteId = state.seats[pickIndex(state.seats.length, ctx.rng)].id;
  const word = drawWord(state.language, ctx.rng);

  state.status = "playing";
  state.phase = "writing";
  state.round = 1;
  state.deadline = ctx.now + WRITING_MS;
  state.word = word;
  state.whiteId = whiteId;
  state.clues = [];
  state.ballots = [];
  state.lastResult = null;
  state.winner = null;
  state.endedAt = null;
  state.abandonAt = null;
  state.cleanupAt = null;
  state.scoreRetryAt = null;
  state.guessUsed = false;
  return undefined;
}

function applyClue(
  state: GameState,
  event: Extract<GameEvent, { type: "clue" }>,
  now: number,
): ErrorCode | undefined {
  if (state.status !== "playing" || state.phase !== "writing") {
    return "wrong_phase";
  }
  const actor = actorSeat(state, event.seatId, event.connectionId);
  if (actor.error) return actor.error;
  if (!actor.seat!.alive) return "not_alive";

  const text = event.text.trim();
  if (!text) return "bad_request";
  if (text.length > CLUE_LIMIT) return "bad_request";

  state.clues.push({
    id: event.clueId,
    playerId: event.seatId,
    text,
    at: now,
  });
  if (state.clues.length > MAX_CLUES) {
    state.clues.splice(0, state.clues.length - MAX_CLUES);
  }
  return undefined;
}

function applyTyping(
  state: GameState,
  event: Extract<GameEvent, { type: "typing" }>,
): ErrorCode | undefined {
  if (state.status !== "playing" || state.phase !== "writing") {
    return "wrong_phase";
  }
  const actor = actorSeat(state, event.seatId, event.connectionId);
  if (actor.error) return actor.error;
  if (!actor.seat!.alive) return "not_alive";
  // Typing is transient: the room relays it but the engine stores nothing.
  return undefined;
}

function applyStartVote(
  state: GameState,
  event: Extract<GameEvent, { type: "startVote" }>,
  now: number,
): ErrorCode | undefined {
  if (state.status !== "playing" || state.phase !== "writing") {
    return "wrong_phase";
  }
  const actor = actorSeat(state, event.seatId, event.connectionId);
  if (actor.error) return actor.error;
  if (!actor.seat!.alive) return "not_alive";
  if (state.hostId !== event.seatId) return "not_host";
  beginVoting(state, now);
  return undefined;
}

function applyVote(
  state: GameState,
  event: Extract<GameEvent, { type: "vote" }>,
  ctx: EngineContext,
): ErrorCode | undefined {
  if (state.status !== "playing" || state.phase !== "voting") {
    return "wrong_phase";
  }
  const actor = actorSeat(state, event.seatId, event.connectionId);
  if (actor.error) return actor.error;
  const voter = actor.seat!;
  if (!voter.alive) return "not_alive";
  if (event.targetId === voter.id) return "invalid_target";

  const target = seatById(state, event.targetId);
  if (!target || !target.alive) return "invalid_target";
  if (state.ballots.some((ballot) => ballot.voterId === voter.id)) {
    return "already_voted";
  }

  state.ballots.push({
    voterId: voter.id,
    targetId: event.targetId,
    at: ctx.now,
  });

  // D6 is checked only after a vote (and after a deliberate leave).
  maybeResolveEarly(state, ctx.now, ctx.rng);
  return undefined;
}

function applyGuess(
  state: GameState,
  event: Extract<GameEvent, { type: "guess" }>,
  ctx: EngineContext,
): ErrorCode | undefined {
  // Before capture a guess from ANY seat gets the same fixed response, so
  // the server never reveals White by treating White differently.
  if (state.status !== "playing" || state.phase !== "guess") {
    return "guess_not_allowed";
  }
  const actor = actorSeat(state, event.seatId, event.connectionId);
  if (actor.error) return actor.error;
  if (event.seatId !== state.whiteId) return "guess_not_allowed";
  if (state.guessUsed) return "guess_not_allowed";

  const text = event.text.trim();
  if (!text) return "bad_request";

  state.guessUsed = true;
  const word = state.word ?? "";
  const correct = normalizeGuess(text) === normalizeGuess(word);
  finishMatch(state, correct ? "mr_white" : "civilians", ctx.now);
  return undefined;
}

/* ------------------------------------------------------------------ */
/* Public entry point                                                  */
/* ------------------------------------------------------------------ */

/**
 * Apply one event at the given server time. Due phases are settled first so
 * that time wins over a late action. The input state is never mutated.
 */
export function handleEvent(
  input: GameState,
  event: GameEvent,
  ctx: EngineContext,
): StepResult {
  const wasFinished = input.status === "finished";
  const state = cloneState(input);
  let error: ErrorCode | undefined;
  let abandoned = false;

  if (event.type === "tick") {
    const result = settle(state, ctx.now, ctx.rng);
    abandoned = result.abandoned;
  } else if (event.type === "reconnect") {
    // Settle overdue time first; while nobody is bound this schedules the
    // grace window, then applyReconnect clears it and settles immediately.
    const pre = settle(state, ctx.now, ctx.rng);
    if (pre.abandoned) {
      return { state, abandoned: true };
    }
    const result = applyReconnect(state, event, ctx);
    error = result.error;
    abandoned = result.abandoned ?? false;
  } else if (event.type === "disconnect") {
    // A disconnect only unbinds the seat. It never settles time: the room
    // unbinds every missing socket first and then ticks once.
    applyDisconnect(state, event, ctx.now);
  } else {
    // Every other client action settles due time before it is accepted.
    const pre = settle(state, ctx.now, ctx.rng);
    if (pre.abandoned) {
      return { state, abandoned: true };
    }

    error = stampError(state, event);
    if (!error) {
      switch (event.type) {
        case "addSeat":
          error = applyAddSeat(state, event, ctx.now);
          break;
        case "start":
          error = applyStart(state, event, ctx);
          break;
        case "clue":
          error = applyClue(state, event, ctx.now);
          break;
        case "typing":
          error = applyTyping(state, event);
          break;
        case "startVote":
          error = applyStartVote(state, event, ctx.now);
          break;
        case "vote":
          error = applyVote(state, event, ctx);
          break;
        case "guess":
          error = applyGuess(state, event, ctx);
          break;
        case "leave":
          applyLeave(state, event, ctx);
          break;
      }
    }
  }

  const becameFinished = !wasFinished && state.status === "finished";
  return { state, error, abandoned, becameFinished };
}

/** Advance due phases without a client action (the alarm path). */
export function tick(
  state: GameState,
  now: number,
  rng: Rng,
): StepResult {
  return handleEvent(state, { type: "tick" }, { now, rng });
}
