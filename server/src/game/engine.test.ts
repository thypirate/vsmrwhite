import { describe, expect, it } from "vitest";
import type { SnapshotPhase } from "../../../shared/protocol";
import {
  createWaitingState,
  handleEvent,
  normalizeGuess,
  tick,
  type GameEvent,
  type GameState,
  type Rng,
} from "./engine";
import { snapshotFor } from "./views";

/* ------------------------------------------------------------------ */
/* Test helpers                                                        */
/* ------------------------------------------------------------------ */

const T0 = 10_000;
const zero: Rng = () => 0;

/** Scripted random source: one value per draw, throws if over-used. */
function seq(...values: number[]): Rng {
  let i = 0;
  return () => {
    if (i >= values.length) throw new Error("rng queue exhausted");
    return values[i++];
  };
}

interface P {
  id: string;
  conn: string;
  name: string;
  avatar: string;
}

function players(n: number): P[] {
  return "ABCDEFGHIJ".slice(0, n).split("").map((id) => ({
    id,
    conn: `conn-${id}`,
    name: `Player ${id}`,
    avatar: `https://avatars.example/${id}.png`,
  }));
}

function makeWaiting(n: number, language: "pt" | "en" = "en") {
  const ps = players(n);
  let state = createWaitingState({
    code: "ABC234",
    matchId: "match-1",
    language,
    now: T0,
  });
  for (const p of ps) {
    const r = handleEvent(
      state,
      {
        type: "addSeat",
        connectionId: p.conn,
        seat: { id: p.id, username: p.name, avatarUrl: p.avatar },
      },
      { now: T0 + 1, rng: zero },
    );
    if (r.error) throw new Error(`addSeat ${p.id} failed: ${r.error}`);
    state = r.state;
  }
  return { state, ps };
}

function currentPhase(state: GameState): SnapshotPhase {
  if (state.status === "waiting") return "waiting";
  if (state.status === "finished") return "finished";
  return state.phase ?? "writing";
}

type StripStamp<T> = T extends { matchId: string }
  ? Omit<T, "matchId" | "round" | "phase">
  : T;
type EventInput = StripStamp<GameEvent>;

/** Add the live match/round/phase stamp that a client would send. */
function stamped(state: GameState, event: EventInput): GameEvent {
  switch (event.type) {
    case "start":
    case "clue":
    case "typing":
    case "startVote":
    case "vote":
    case "guess":
      return {
        ...event,
        matchId: state.matchId,
        round: state.round,
        phase: currentPhase(state),
      } as GameEvent;
    default:
      return event as GameEvent;
  }
}

/** Start as the current host and force the White seat by id. */
function startWithWhite(
  state: GameState,
  host: P,
  whiteId: string,
  now = 20_000,
): GameState {
  const idx = state.seats.findIndex((s) => s.id === whiteId);
  if (idx < 0) throw new Error("white id not in seats");
  const r = handleEvent(
    state,
    stamped(state, { type: "start", seatId: host.id, connectionId: host.conn }),
    { now, rng: seq((idx + 0.5) / state.seats.length, 0.37) },
  );
  expect(r.error, `start failed: ${r.error}`).toBeUndefined();
  return r.state;
}

function send(
  state: GameState,
  event: EventInput,
  now: number,
  rng: Rng = zero,
): GameState {
  const r = handleEvent(state, stamped(state, event), { now, rng });
  if (r.error) throw new Error(`unexpected ${r.error} for ${event.type}`);
  if (r.abandoned) throw new Error(`unexpected abandonment for ${event.type}`);
  return r.state;
}

function trySend(
  state: GameState,
  event: EventInput,
  now: number,
  rng: Rng = zero,
) {
  return handleEvent(state, stamped(state, event), { now, rng });
}

/** Jump just past the current phase deadline and settle once. */
function tickPast(state: GameState, rng: Rng = zero): GameState {
  if (state.deadline === null) throw new Error("tickPast requires a deadline");
  const r = tick(state, state.deadline + 1, rng);
  if (r.abandoned) throw new Error("unexpected abandonment in tickPast");
  return r.state;
}

function vote(state: GameState, voter: P, targetId: string, now: number): GameState {
  return send(
    state,
    { type: "vote", seatId: voter.id, connectionId: voter.conn, targetId },
    now,
  );
}

function deadIds(state: GameState): string[] {
  return state.seats.filter((s) => !s.alive).map((s) => s.id);
}

function expectHealthy(state: GameState) {
  if (state.status === "playing") {
    expect(state.phase).not.toBeNull();
    expect(state.deadline).not.toBeNull();
  } else if (state.status === "finished") {
    expect(state.phase).toBeNull();
    expect(state.deadline).toBeNull();
    expect(state.winner).not.toBeNull();
  }
}

/* ------------------------------------------------------------------ */
/* Waiting room and start                                              */
/* ------------------------------------------------------------------ */

describe("waiting room and start", () => {
  it("creates an empty room with the empty timer armed", () => {
    const s = createWaitingState({
      code: "ABC234",
      matchId: "m",
      language: "en",
      now: 1_000,
    });
    expect(s.status).toBe("waiting");
    expect(s.seats).toEqual([]);
    expect(s.hostId).toBeNull();
    expect(s.cleanupAt).toBe(1_000 + 10 * 60_000);
  });

  it("makes the first seat host and transfers host on waiting departure", () => {
    const { state: s0, ps } = makeWaiting(3);
    expect(s0.hostId).toBe("A");

    let s = send(s0, { type: "leave", seatId: "A", connectionId: ps[0].conn }, 2_000);
    expect(s.seats.map((x) => x.id)).toEqual(["B", "C"]);
    expect(s.hostId).toBe("B");

    s = send(s, { type: "leave", seatId: "B", connectionId: ps[1].conn }, 3_000);
    expect(s.hostId).toBe("C");

    s = send(s, { type: "leave", seatId: "C", connectionId: ps[2].conn }, 4_000);
    expect(s.seats).toEqual([]);
    expect(s.hostId).toBeNull();
    expect(s.cleanupAt).toBe(4_000 + 10 * 60_000);
  });

  it("caps the room at ten seats", () => {
    const { state: s0 } = makeWaiting(10);
    const r = trySend(
      s0,
      {
        type: "addSeat",
        connectionId: "conn-K",
        seat: { id: "K", username: "K", avatarUrl: "https://x/K.png" },
      },
      5_000,
    );
    expect(r.error).toBe("room_full");
  });

  it("rejects start below three players, by non-host, and twice", () => {
    const two = makeWaiting(2);
    const few = handleEvent(
      two.state,
      stamped(two.state, { type: "start", seatId: "A", connectionId: two.ps[0].conn }),
      { now: 20_000, rng: zero },
    );
    expect(few.error).toBe("bad_request");

    const { state, ps } = makeWaiting(4);
    const nonHost = handleEvent(
      state,
      stamped(state, { type: "start", seatId: "B", connectionId: ps[1].conn }),
      { now: 20_000, rng: zero },
    );
    expect(nonHost.error).toBe("not_host");

    const started = startWithWhite(state, ps[0], "D");
    const again = handleEvent(
      started,
      stamped(started, { type: "start", seatId: "A", connectionId: ps[0].conn }),
      { now: 21_000, rng: zero },
    );
    expect(again.error).toBe("wrong_phase");
  });

  it("draws White and a word and starts round 1 writing", () => {
    const { state, ps } = makeWaiting(4);
    const s = startWithWhite(state, ps[0], "C");
    expect(s.status).toBe("playing");
    expect(s.phase).toBe("writing");
    expect(s.round).toBe(1);
    expect(s.whiteId).toBe("C");
    expect(s.word).not.toBeNull();
    expect(s.deadline).toBe(20_000 + 40_000);
    expect(s.seats).toHaveLength(4);
  });
});

/* ------------------------------------------------------------------ */
/* Clues and typing                                                    */
/* ------------------------------------------------------------------ */

describe("clues and typing", () => {
  it("accepts trimmed nonblank clues in writing and bounds length", () => {
    const { state, ps } = makeWaiting(3);
    const s = startWithWhite(state, ps[0], "C");
    const withClue = send(
      s,
      { type: "clue", seatId: "A", connectionId: ps[0].conn, clueId: "clue-1", text: "  hello  " },
      21_000,
    );
    expect(withClue.clues).toHaveLength(1);
    expect(withClue.clues[0].text).toBe("hello");
    expect(withClue.clues[0].playerId).toBe("A");

    const blank = trySend(
      withClue,
      { type: "clue", seatId: "A", connectionId: ps[0].conn, clueId: "c2", text: "   " },
      21_100,
    );
    expect(blank.error).toBe("bad_request");

    const long = trySend(
      withClue,
      { type: "clue", seatId: "A", connectionId: ps[0].conn, clueId: "c3", text: "x".repeat(501) },
      21_200,
    );
    expect(long.error).toBe("bad_request");
  });

  it("keeps only the last 200 clues", () => {
    const { state, ps } = makeWaiting(3);
    let s = startWithWhite(state, ps[0], "C");
    for (let i = 0; i < 205; i++) {
      s = send(
        s,
        { type: "clue", seatId: "A", connectionId: ps[0].conn, clueId: `c${i}`, text: `clue ${i}` },
        21_000 + i,
      );
    }
    expect(s.clues).toHaveLength(200);
    expect(s.clues[0].id).toBe("c5");
    expect(s.clues[199].id).toBe("c204");
  });

  it("rejects clues and typing outside writing", () => {
    const { state, ps } = makeWaiting(3);
    let s = startWithWhite(state, ps[0], "C");
    s = send(s, { type: "startVote", seatId: "A", connectionId: ps[0].conn }, 30_000);

    const clue = trySend(
      s,
      { type: "clue", seatId: "A", connectionId: ps[0].conn, clueId: "x", text: "late" },
      31_000,
    );
    expect(clue.error).toBe("wrong_phase");

    const typing = trySend(
      s,
      { type: "typing", seatId: "A", connectionId: ps[0].conn, active: true },
      31_000,
    );
    expect(typing.error).toBe("wrong_phase");
  });

  it("rejects clues and typing from a dead seat during writing", () => {
    const { state, ps } = makeWaiting(4);
    let s = startWithWhite(state, ps[0], "D");
    s = send(s, { type: "startVote", seatId: "A", connectionId: ps[0].conn }, 30_000);
    s = vote(s, ps[0], "B", 31_000);
    s = vote(s, ps[1], "C", 32_000);
    s = vote(s, ps[2], "B", 33_000);
    s = vote(s, ps[3], "B", 34_000);
    expect(s.lastResult?.eliminatedId).toBe("B");
    expect(s.phase).toBe("result");
    s = tickPast(s); // round 2 writing, B dead but still connected
    expect(s.phase).toBe("writing");
    expect(s.seats.find((seat) => seat.id === "B")?.alive).toBe(false);

    const clue = trySend(
      s,
      {
        type: "clue",
        seatId: "B",
        connectionId: ps[1].conn,
        clueId: "dead-clue",
        text: "ghost clue",
      },
      s.deadline! - 1_000,
    );
    expect(clue.error).toBe("not_alive");
    expect(clue.state.clues.some((c) => c.id === "dead-clue")).toBe(false);

    const typing = trySend(
      s,
      { type: "typing", seatId: "B", connectionId: ps[1].conn, active: true },
      s.deadline! - 900,
    );
    expect(typing.error).toBe("not_alive");
  });
});

/* ------------------------------------------------------------------ */
/* Vote validation                                                     */
/* ------------------------------------------------------------------ */

describe("vote validation", () => {
  function votingState() {
    const { state, ps } = makeWaiting(4);
    let s = startWithWhite(state, ps[0], "D");
    s = send(s, { type: "startVote", seatId: "A", connectionId: ps[0].conn }, 30_000);
    return { s, ps };
  }

  it("rejects self, dead target, dead voter, duplicate and wrong phase", () => {
    const { s, ps } = votingState();

    const selfVote = trySend(s, { type: "vote", seatId: "A", connectionId: ps[0].conn, targetId: "A" }, 31_000);
    expect(selfVote.error).toBe("invalid_target");

    const second = send(s, { type: "vote", seatId: "A", connectionId: ps[0].conn, targetId: "B" }, 31_000);
    const duplicate = trySend(
      second,
      { type: "vote", seatId: "A", connectionId: ps[0].conn, targetId: "C" },
      32_000,
    );
    expect(duplicate.error).toBe("already_voted");

    // Eliminate B to make a dead target/voter setup via a resolution.
    let resolved = second;
    resolved = send(resolved, { type: "vote", seatId: "B", connectionId: ps[1].conn, targetId: "C" }, 33_000);
    resolved = send(resolved, { type: "vote", seatId: "C", connectionId: ps[2].conn, targetId: "B" }, 34_000);
    resolved = send(resolved, { type: "vote", seatId: "D", connectionId: ps[3].conn, targetId: "B" }, 35_000);
    // All four voted: early resolution. B has A,D votes (2) vs C one -> B out.
    expect(resolved.lastResult?.eliminatedId).toBe("B");

    const deadTarget = trySend(
      resolved,
      { type: "vote", seatId: "C", connectionId: ps[2].conn, targetId: "B" },
      36_000,
    );
    // Phase moved to result, so the action is stale/wrong phase first.
    expect(["wrong_phase", "invalid_target"]).toContain(deadTarget.error);
  });

  it("rejects actions from a replaced (stale) connection", () => {
    const { s, ps } = votingState();
    // A reconnects with a new binding.
    const rejoined = send(
      s,
      { type: "reconnect", seatId: "A", connectionId: "conn-A-new" },
      30_500,
    );
    const stale = trySend(
      rejoined,
      { type: "vote", seatId: "A", connectionId: ps[0].conn, targetId: "B" },
      31_000,
    );
    expect(stale.error).toBe("forbidden");
  });

  it("only the host may start voting and only once", () => {
    const { state, ps } = makeWaiting(4);
    const s = startWithWhite(state, ps[0], "D");
    const nonHost = trySend(
      s,
      { type: "startVote", seatId: "B", connectionId: ps[1].conn },
      21_000,
    );
    expect(nonHost.error).toBe("not_host");

    const voting = send(s, { type: "startVote", seatId: "A", connectionId: ps[0].conn }, 22_000);
    const again = trySend(
      voting,
      { type: "startVote", seatId: "A", connectionId: ps[0].conn },
      23_000,
    );
    expect(again.error).toBe("wrong_phase");
    expect(voting.deadline).toBe(22_000 + 60_000);
  });

  it("rejects a dead voter and a dead target in a later voting round", () => {
    const { state: w, ps } = makeWaiting(4);
    let s = startWithWhite(w, ps[0], "D");
    s = send(s, { type: "startVote", seatId: "A", connectionId: ps[0].conn }, 30_000);

    // Round 1: B is voted out (B votes C; A/C/D vote B).
    s = vote(s, ps[0], "B", 31_000);
    s = vote(s, ps[1], "C", 32_000);
    s = vote(s, ps[2], "B", 33_000);
    s = vote(s, ps[3], "B", 34_000);
    expect(s.lastResult?.eliminatedId).toBe("B");
    expect(s.phase).toBe("result");

    // Advance to round 2 voting. B stays dead but keeps its old binding.
    s = tickPast(s);
    s = send(
      s,
      { type: "startVote", seatId: "A", connectionId: ps[0].conn },
      s.deadline! - 1_000,
    );
    expect(s.phase).toBe("voting");

    const deadVoter = trySend(
      s,
      { type: "vote", seatId: "B", connectionId: ps[1].conn, targetId: "C" },
      s.deadline! - 500,
    );
    expect(deadVoter.error).toBe("not_alive");

    const deadTarget = trySend(
      s,
      { type: "vote", seatId: "A", connectionId: ps[0].conn, targetId: "B" },
      s.deadline! - 400,
    );
    expect(deadTarget.error).toBe("invalid_target");
  });

  it("clears the deliberate-leave flag when the seat returns", () => {
    const { state: w, ps } = makeWaiting(3);
    let s = startWithWhite(w, ps[0], "C");
    s = send(s, { type: "leave", seatId: "B", connectionId: ps[1].conn }, 25_000);
    expect(s.seats.find((x) => x.id === "B")?.left).toBe(true);

    s = send(
      s,
      { type: "reconnect", seatId: "B", connectionId: "conn-B-r" },
      26_000,
    );
    const b = s.seats.find((x) => x.id === "B");
    expect(b?.left).toBe(false);
    expect(b?.connectionId).toBe("conn-B-r");
  });

  it("accepts a vote for a living but offline target", () => {
    const { s, ps } = votingState(); // White D
    const dropped = send(
      s,
      { type: "disconnect", seatId: "B", connectionId: ps[1].conn },
      31_000,
    );
    expect(dropped.phase).toBe("voting");
    expect(dropped.seats.find((seat) => seat.id === "B")?.connectionId).toBeNull();

    const voted = trySend(
      dropped,
      { type: "vote", seatId: "A", connectionId: ps[0].conn, targetId: "B" },
      32_000,
    );
    expect(voted.error).toBeUndefined();
    expect(voted.state.ballots).toHaveLength(1);
    expect(voted.state.ballots[0]).toMatchObject({
      voterId: "A",
      targetId: "B",
    });
  });
});

/* ------------------------------------------------------------------ */
/* D6: early voting end                                                */
/* ------------------------------------------------------------------ */

describe("D6 early voting end", () => {
  it("resolves as soon as every living non-left player has voted", () => {
    const { state, ps } = makeWaiting(4);
    let s = startWithWhite(state, ps[0], "D");
    s = send(s, { type: "startVote", seatId: "A", connectionId: ps[0].conn }, 30_000);

    s = vote(s, ps[0], "B", 31_000);
    s = vote(s, ps[1], "C", 32_000);
    expect(s.phase).toBe("voting");
    s = vote(s, ps[2], "B", 33_000);
    expect(s.phase).toBe("voting"); // D still owes
    s = vote(s, ps[3], "B", 34_000);
    expect(s.phase).not.toBe("voting");
    expect(s.lastResult).not.toBeNull();
  });

  it("does not end early when the last nonvoter has dropped before the last vote", () => {
    const { state, ps } = makeWaiting(4);
    let s = startWithWhite(state, ps[0], "D");
    s = send(s, { type: "startVote", seatId: "A", connectionId: ps[0].conn }, 30_000);

    s = vote(s, ps[0], "B", 31_000);
    // B has not voted and drops (not a deliberate leave).
    s = send(s, { type: "disconnect", seatId: "B", connectionId: ps[1].conn }, 32_000);
    s = vote(s, ps[2], "B", 33_000);
    s = vote(s, ps[3], "B", 34_000); // the last vote, while B is offline
    expect(s.phase).toBe("voting");
    expect(s.ballots).toHaveLength(3);

    // The offline nonvoter still owes a vote, so only the deadline resolves.
    s = tickPast(s);
    expect(s.lastResult?.eliminatedId).toBe("B");
  });

  it("does not end early when a player drops after the other votes", () => {
    const { state, ps } = makeWaiting(4);
    let s = startWithWhite(state, ps[0], "D");
    s = send(s, { type: "startVote", seatId: "A", connectionId: ps[0].conn }, 30_000);

    s = vote(s, ps[0], "D", 31_000);
    s = vote(s, ps[1], "D", 32_000);
    s = vote(s, ps[2], "D", 33_000);
    // D has not voted and now drops (not a deliberate leave).
    s = send(s, { type: "disconnect", seatId: "D", connectionId: ps[3].conn }, 34_000);
    expect(s.phase).toBe("voting");
    expect(s.ballots).toHaveLength(3);

    // The deadline resolves it instead.
    s = tickPast(s);
    expect(s.lastResult?.eliminatedId).toBe("D");
  });

  it("does not resolve when every living player has deliberately left", () => {
    const { state, ps } = makeWaiting(4);
    let s = startWithWhite(state, ps[0], "D");
    s = send(s, { type: "startVote", seatId: "A", connectionId: ps[0].conn }, 30_000);

    s = vote(s, ps[0], "B", 31_000); // A -> B
    s = send(s, { type: "leave", seatId: "A", connectionId: ps[0].conn }, 32_000);
    expect(s.phase).toBe("voting");
    s = send(s, { type: "leave", seatId: "B", connectionId: ps[1].conn }, 33_000);
    expect(s.phase).toBe("voting");
    s = send(s, { type: "leave", seatId: "C", connectionId: ps[2].conn }, 34_000);
    expect(s.phase).toBe("voting");
    // The last leave leaves zero owed voters.
    s = send(s, { type: "leave", seatId: "D", connectionId: ps[3].conn }, 35_000);
    expect(s.seats.every((seat) => seat.left)).toBe(true);
    expect(s.phase).toBe("voting");
    expect(s.lastResult).toBeNull();
    expect(deadIds(s)).toEqual([]);
    expect(s.ballots).toHaveLength(1);
  });

  it("requires the last nonvoter's ID, not just a matching ballot count", () => {
    const { state, ps } = makeWaiting(4);
    let s = startWithWhite(state, ps[0], "D");
    s = send(s, { type: "startVote", seatId: "A", connectionId: ps[0].conn }, 30_000);

    s = vote(s, ps[0], "B", 31_000); // A -> B
    s = send(s, { type: "leave", seatId: "A", connectionId: ps[0].conn }, 32_000);
    expect(s.phase).toBe("voting");
    expect(s.ballots).toHaveLength(1);

    s = vote(s, ps[1], "C", 33_000);
    expect(s.phase).toBe("voting");
    s = vote(s, ps[2], "B", 34_000);
    // Three ballots now equals the three owed voters, but D has not voted.
    expect(s.phase).toBe("voting");
    expect(s.ballots).toHaveLength(3);

    // D votes; A's retained ballot still counts and B is eliminated.
    s = vote(s, ps[3], "A", 35_000);
    expect(s.phase).not.toBe("voting");
    expect(s.lastResult?.eliminatedId).toBe("B");
    expect(s.lastResult?.ballots.map((b) => [b.voterId, b.targetId])).toEqual([
      ["A", "B"],
      ["B", "C"],
      ["C", "B"],
      ["D", "A"],
    ]);
  });

  it("ends early after a deliberate leave removes the last owed vote", () => {
    const { state, ps } = makeWaiting(4);
    let s = startWithWhite(state, ps[0], "A"); // White A, target D is civilian
    s = send(s, { type: "startVote", seatId: "A", connectionId: ps[0].conn }, 30_000);

    s = vote(s, ps[0], "D", 31_000);
    s = vote(s, ps[1], "D", 32_000);
    s = vote(s, ps[2], "D", 33_000);
    const before = s.phase;
    const r = trySend(
      s,
      { type: "leave", seatId: "D", connectionId: ps[3].conn },
      34_000,
    );
    expect(before).toBe("voting");
    expect(r.error).toBeUndefined();
    expect(r.state.phase).not.toBe("voting");
    expect(r.state.lastResult?.eliminatedId).toBe("D");
    expect(r.state.seats.find((x) => x.id === "D")?.left).toBe(true);
  });

  it("keeps the vote open across a restart until the missing votes arrive", () => {
    const { state, ps } = makeWaiting(4);
    let s = startWithWhite(state, ps[0], "D");
    s = send(s, { type: "startVote", seatId: "A", connectionId: ps[0].conn }, 30_000);
    s = vote(s, ps[0], "B", 31_000);

    // Every socket drops.
    for (const p of ps) {
      s = send(s, { type: "disconnect", seatId: p.id, connectionId: p.conn }, 32_000);
    }

    // Simulate a Durable Object restart: state is reloaded from storage.
    s = JSON.parse(JSON.stringify(s)) as GameState;
    expect(s.phase).toBe("voting");
    expect(s.ballots).toHaveLength(1);

    // A returns first. The return must not resolve the vote.
    s = send(s, { type: "reconnect", seatId: "A", connectionId: "conn-A-r" }, 40_000);
    expect(s.phase).toBe("voting");
    expect(s.ballots).toHaveLength(1);

    // The others return and vote.
    s = send(s, { type: "reconnect", seatId: "B", connectionId: "conn-B-r" }, 41_000);
    s = send(s, { type: "reconnect", seatId: "C", connectionId: "conn-C-r" }, 42_000);
    s = send(s, { type: "reconnect", seatId: "D", connectionId: "conn-D-r" }, 43_000);

    s = send(s, { type: "vote", seatId: "B", connectionId: "conn-B-r", targetId: "C" }, 44_000);
    s = send(s, { type: "vote", seatId: "C", connectionId: "conn-C-r", targetId: "A" }, 45_000);
    expect(s.phase).toBe("voting"); // D still owes
    s = send(s, { type: "vote", seatId: "D", connectionId: "conn-D-r", targetId: "B" }, 46_000);
    expect(s.phase).not.toBe("voting");
    expect(deadIds(s)).toHaveLength(1);
  });
});

/* ------------------------------------------------------------------ */
/* Resolution: desk traces 1 and 2                                     */
/* ------------------------------------------------------------------ */

describe("resolution desk traces", () => {
  it("3 players: B goes out and White C escapes immediately", () => {
    const { state, ps } = makeWaiting(3);
    let s = startWithWhite(state, ps[0], "C");
    s = send(s, { type: "startVote", seatId: "A", connectionId: ps[0].conn }, 30_000);

    s = vote(s, ps[0], "B", 31_000); // A -> B
    s = vote(s, ps[2], "B", 32_000); // C -> B
    const finalVote = handleEvent(
      s,
      stamped(s, {
        type: "vote",
        seatId: "B",
        connectionId: ps[1].conn,
        targetId: "C",
      }),
      { now: 33_000, rng: zero },
    ); // B -> C completes the vote and triggers the escape finish
    expect(finalVote.error).toBeUndefined();
    expect(finalVote.becameFinished).toBe(true);
    s = finalVote.state;

    expect(s.lastResult).toMatchObject({
      round: 1,
      eliminatedId: "B",
      captured: false,
      reason: "majority",
    });
    expect(s.lastResult?.ballots).toHaveLength(3);
    // One civilian left (A) with White C: escape, no result phase.
    expect(s.status).toBe("finished");
    expect(s.winner).toBe("mr_white");
    expect(s.phase).toBeNull();
    expect(s.deadline).toBeNull();
    expect(s.scoreRetryAt).toBe(33_000);
    expect(deadIds(s)).toEqual(["B"]);

    // A repeated/late tick changes nothing.
    const again = tick(s, 999_999, zero);
    expect(again.state.winner).toBe("mr_white");
    expect(again.becameFinished).toBe(false);
  });

  it("3 players: C is caught, drops and returns at +29s, then guesses once", () => {
    const { state, ps } = makeWaiting(3);
    let s = startWithWhite(state, ps[0], "C");
    s = send(s, { type: "startVote", seatId: "A", connectionId: ps[0].conn }, 30_000);

    s = vote(s, ps[0], "C", 31_000);
    s = vote(s, ps[1], "C", 32_000);
    s = vote(s, ps[2], "A", 33_000); // C votes A; C still caught 2-1
    expect(s.lastResult?.captured).toBe(true);
    expect(s.lastResult?.eliminatedId).toBe("C");
    expect(s.phase).toBe("guess");
    const guessDeadline = s.deadline!;
    expect(guessDeadline).toBe(33_000 + 30_000);

    // C drops and returns just before the 30 s guess deadline.
    s = send(s, { type: "disconnect", seatId: "C", connectionId: ps[2].conn }, 34_000);
    s = send(s, { type: "reconnect", seatId: "C", connectionId: "conn-C-r" }, guessDeadline - 1_000);

    const word = s.word!;
    const guessed = send(
      s,
      { type: "guess", seatId: "C", connectionId: "conn-C-r", text: word },
      guessDeadline - 500,
    );
    expect(guessed.status).toBe("finished");
    expect(guessed.winner).toBe("mr_white");

    // Only one guess: the match is over.
    const second = trySend(
      guessed,
      { type: "guess", seatId: "C", connectionId: "conn-C-r", text: word },
      guessDeadline,
    );
    expect(second.error).toBe("guess_not_allowed");
  });

  it("3 players: a wrong guess wins for civilians", () => {
    const { state, ps } = makeWaiting(3);
    let s = startWithWhite(state, ps[0], "C");
    s = send(s, { type: "startVote", seatId: "A", connectionId: ps[0].conn }, 30_000);
    s = vote(s, ps[0], "C", 31_000);
    s = vote(s, ps[1], "C", 32_000);
    s = vote(s, ps[2], "A", 33_000);

    const wrong = send(
      s,
      { type: "guess", seatId: "C", connectionId: ps[2].conn, text: "totally wrong" },
      34_000,
    );
    expect(wrong.status).toBe("finished");
    expect(wrong.winner).toBe("civilians");
  });

  it("3 players: guess timeout wins for civilians and a guess at the deadline loses", () => {
    const { state, ps } = makeWaiting(3);
    let s = startWithWhite(state, ps[0], "C");
    s = send(s, { type: "startVote", seatId: "A", connectionId: ps[0].conn }, 30_000);
    s = vote(s, ps[0], "C", 31_000);
    s = vote(s, ps[1], "C", 32_000);
    s = vote(s, ps[2], "A", 33_000);
    const deadline = s.deadline!;
    const word = s.word!;
    expect(deadline).toBe(33_000 + 30_000);

    // A correct guess at exactly +30 s settles the timeout first.
    const late = trySend(
      s,
      { type: "guess", seatId: "C", connectionId: ps[2].conn, text: word },
      deadline,
    );
    expect(late.state.status).toBe("finished");
    expect(late.state.winner).toBe("civilians");
    expect(late.error).toBe("guess_not_allowed");
    expect(late.state.guessUsed).toBe(false);

    // A repeated alarm at the same time resolves nothing twice.
    const again = tick(late.state, deadline, zero);
    expect(again.state.winner).toBe("civilians");
    expect(again.becameFinished).toBe(false);

    // A timeout tick also signals the one finish transition.
    const timeout = tick(s, deadline, zero);
    expect(timeout.becameFinished).toBe(true);
    expect(timeout.state.status).toBe("finished");
    expect(timeout.state.winner).toBe("civilians");
  });

  it("3 players: a correct guess strictly after the deadline loses to the timeout", () => {
    const { state, ps } = makeWaiting(3);
    let s = startWithWhite(state, ps[0], "C");
    s = send(s, { type: "startVote", seatId: "A", connectionId: ps[0].conn }, 30_000);
    s = vote(s, ps[0], "C", 31_000);
    s = vote(s, ps[1], "C", 32_000);
    s = vote(s, ps[2], "A", 33_000);
    const deadline = s.deadline!;
    const word = s.word!;

    // A correct guess after expiry settles the timeout first.
    const late = trySend(
      s,
      { type: "guess", seatId: "C", connectionId: ps[2].conn, text: word },
      deadline + 1,
    );
    expect(late.state.status).toBe("finished");
    expect(late.state.winner).toBe("civilians");
    expect(late.error).toBe("guess_not_allowed");
    expect(late.state.guessUsed).toBe(false);

    // A repeated alarm at the same time resolves nothing twice.
    const again = tick(late.state, deadline + 1, zero);
    expect(again.state.winner).toBe("civilians");
    expect(again.becameFinished).toBe(false);
  });

  it("signals becameFinished once for a wrong guess after capture", () => {
    const { state, ps } = makeWaiting(3);
    let s = startWithWhite(state, ps[0], "C");
    s = send(s, { type: "startVote", seatId: "A", connectionId: ps[0].conn }, 30_000);
    s = vote(s, ps[0], "C", 31_000);
    s = vote(s, ps[1], "C", 32_000);
    s = vote(s, ps[2], "A", 33_000);
    expect(s.phase).toBe("guess");

    const wrong = handleEvent(
      s,
      stamped(s, {
        type: "guess",
        seatId: "C",
        connectionId: ps[2].conn,
        text: "definitely wrong",
      }),
      { now: 34_000, rng: zero },
    );
    expect(wrong.error).toBeUndefined();
    expect(wrong.becameFinished).toBe(true);
    expect(wrong.state.status).toBe("finished");
    expect(wrong.state.winner).toBe("civilians");

    const repeat = tick(wrong.state, 999_999, zero);
    expect(repeat.becameFinished).toBe(false);
  });

  it("rejects civilian and blank guesses without using White's single try", () => {
    const { state, ps } = makeWaiting(3);
    let s = startWithWhite(state, ps[0], "C");
    s = send(s, { type: "startVote", seatId: "A", connectionId: ps[0].conn }, 30_000);
    s = vote(s, ps[0], "C", 31_000);
    s = vote(s, ps[1], "C", 32_000);
    s = vote(s, ps[2], "A", 33_000);
    expect(s.phase).toBe("guess");
    const word = s.word!;

    const civilian = trySend(
      s,
      { type: "guess", seatId: "A", connectionId: ps[0].conn, text: word },
      34_000,
    );
    expect(civilian.error).toBe("guess_not_allowed");
    expect(civilian.state.status).toBe("playing");
    expect(civilian.state.phase).toBe("guess");
    expect(civilian.state.guessUsed).toBe(false);
    expect(civilian.state.winner).toBeNull();

    const blank = trySend(
      s,
      { type: "guess", seatId: "C", connectionId: ps[2].conn, text: "   " },
      34_100,
    );
    expect(blank.error).toBe("bad_request");
    expect(blank.state.phase).toBe("guess");
    expect(blank.state.guessUsed).toBe(false);

    const good = handleEvent(
      s,
      stamped(s, {
        type: "guess",
        seatId: "C",
        connectionId: ps[2].conn,
        text: word,
      }),
      { now: 34_200, rng: zero },
    );
    expect(good.error).toBeUndefined();
    expect(good.becameFinished).toBe(true);
    expect(good.state.status).toBe("finished");
    expect(good.state.winner).toBe("mr_white");
  });

  it("4 players: tie 2-2 picks A, host moves to C, then round 2 catches D", () => {
    const { state: w0, ps } = makeWaiting(4);
    const A = ps[0];
    const B = ps[1];
    const C = ps[2];
    const D = ps[3];

    // Host A leaves in the waiting room; B takes over; A rejoins at the end.
    let s = send(w0, { type: "leave", seatId: "A", connectionId: A.conn }, 2_000);
    expect(s.hostId).toBe("B");
    s = send(
      s,
      {
        type: "addSeat",
        connectionId: "conn-A2",
        seat: { id: "A", username: "Player A", avatarUrl: A.avatar },
      },
      3_000,
    );
    expect(s.seats.map((x) => x.id)).toEqual(["B", "C", "D", "A"]);

    s = startWithWhite(s, B, "D", 20_000);
    s = send(s, { type: "startVote", seatId: "B", connectionId: B.conn }, 30_000);

    s = vote(s, B, "A", 31_000); // B -> A, then B drops
    s = send(s, { type: "disconnect", seatId: "B", connectionId: B.conn }, 32_000);
    expect(s.hostId).toBe("C"); // transferred on B's drop
    s = vote(s, C, "A", 33_000);
    s = vote(s, D, "C", 34_000);

    // A votes C last; the tie is A/C. rng index 1 in [C,A] picks A.
    const tied = handleEvent(
      s,
      stamped(s, {
        type: "vote",
        seatId: "A",
        connectionId: "conn-A2",
        targetId: "C",
      }),
      { now: 35_000, rng: seq(0.75) },
    );
    expect(tied.error).toBeUndefined();
    s = tied.state;
    expect(s.lastResult?.reason).toBe("tie");
    expect(s.lastResult?.candidates).toEqual(["C", "A"]);
    expect(s.lastResult?.eliminatedId).toBe("A");
    expect(s.hostId).toBe("C");
    expect(s.phase).toBe("result");

    // Six seconds later round 2 begins with the same word and roles.
    const word = s.word;
    const white = s.whiteId;
    s = tickPast(s);
    expect(s.phase).toBe("writing");
    expect(s.round).toBe(2);
    expect(s.word).toBe(word);
    expect(s.whiteId).toBe(white);

    // B returns.
    s = send(s, { type: "reconnect", seatId: "B", connectionId: "conn-B2" }, 42_000);
    expect(s.hostId).toBe("C"); // rejoining does not take the host

    s = send(s, { type: "startVote", seatId: "C", connectionId: C.conn }, 43_000);
    s = send(s, { type: "vote", seatId: "B", connectionId: "conn-B2", targetId: "D" }, 44_000);
    s = vote(s, C, "D", 45_000);
    s = vote(s, D, "B", 46_000);
    expect(s.lastResult?.eliminatedId).toBe("D");
    expect(s.lastResult?.captured).toBe(true);

    // D times out in the guess phase: civilians win.
    s = tickPast(s);
    expect(s.status).toBe("finished");
    expect(s.winner).toBe("civilians");
    // Every starting seat is still recorded for scoring.
    expect(s.seats.map((x) => x.id).sort()).toEqual(["A", "B", "C", "D"]);
    expect(s.scoreRetryAt).not.toBeNull();
  });

  it("4 players: the other tie winner is C and host then moves to D", () => {
    const { state: w0, ps } = makeWaiting(4);
    const A = ps[0];
    const B = ps[1];
    const C = ps[2];
    const D = ps[3];

    let s = send(w0, { type: "leave", seatId: "A", connectionId: A.conn }, 2_000);
    s = send(
      s,
      {
        type: "addSeat",
        connectionId: "conn-A2",
        seat: { id: "A", username: "Player A", avatarUrl: A.avatar },
      },
      3_000,
    );
    s = startWithWhite(s, B, "D", 20_000);
    s = send(s, { type: "startVote", seatId: "B", connectionId: B.conn }, 30_000);
    s = vote(s, B, "A", 31_000);
    s = send(s, { type: "disconnect", seatId: "B", connectionId: B.conn }, 32_000);
    s = vote(s, C, "A", 33_000);
    s = vote(s, D, "C", 34_000);

    const tied = handleEvent(
      s,
      stamped(s, {
        type: "vote",
        seatId: "A",
        connectionId: "conn-A2",
        targetId: "C",
      }),
      { now: 35_000, rng: seq(0.25) }, // index 0 in [C,A] -> C
    );
    s = tied.state;
    expect(s.lastResult?.eliminatedId).toBe("C");
    expect(s.hostId).toBe("D");
  });

  it("clears lastResult at the six-second transition into round 2", () => {
    const { state, ps } = makeWaiting(4);
    let s = startWithWhite(state, ps[0], "D");
    s = send(s, { type: "startVote", seatId: "A", connectionId: ps[0].conn }, 30_000);
    s = vote(s, ps[0], "B", 31_000);
    s = vote(s, ps[1], "C", 32_000);
    s = vote(s, ps[2], "B", 33_000);
    s = vote(s, ps[3], "B", 34_000);
    expect(s.phase).toBe("result");
    expect(s.lastResult?.eliminatedId).toBe("B");
    expect(s.lastResult?.round).toBe(1);
    const resolvedAt = s.lastResult!.at;
    expect(s.deadline).toBe(resolvedAt + 6_000);

    // Tick at exactly +6 s starts round 2 writing and clears the result.
    const next = tick(s, s.deadline!, zero);
    expect(next.abandoned).toBe(false);
    expect(next.state.phase).toBe("writing");
    expect(next.state.round).toBe(2);
    expect(next.state.lastResult).toBeNull();
    s = next.state;

    s = send(
      s,
      { type: "startVote", seatId: "A", connectionId: ps[0].conn },
      s.deadline! - 1_000,
    );
    expect(s.phase).toBe("voting");
    expect(s.lastResult).toBeNull();
    const snapshot = snapshotFor(
      s,
      { seatId: "A", connectionId: ps[0].conn },
      s.deadline!,
    )!;
    expect(snapshot.round).toBe(2);
    expect(snapshot.lastResult).toBeNull();
  });

  it("resolves no-vote timeouts with D5 over every living seat", () => {
    const { state, ps } = makeWaiting(4);
    let s = startWithWhite(state, ps[0], "D");
    s = send(s, { type: "startVote", seatId: "A", connectionId: ps[0].conn }, 30_000);
    s = tickPast(s, zero);
    expect(s.lastResult?.reason).toBe("no_votes");
    expect(s.lastResult?.candidates).toEqual(["A", "B", "C", "D"]);
    expect(s.lastResult?.eliminatedId).toBe("A"); // zero rng -> first
    expect(deadIds(s)).toEqual(["A"]);
  });

  it("uses the injected draw for D5 instead of always picking the first", () => {
    const { state, ps } = makeWaiting(4);
    let s = startWithWhite(state, ps[0], "D");
    s = send(s, { type: "startVote", seatId: "A", connectionId: ps[0].conn }, 30_000);
    s = tickPast(s, seq(0.6)); // floor(0.6 * 4) = 2 -> C
    expect(s.lastResult?.reason).toBe("no_votes");
    expect(s.lastResult?.candidates).toEqual(["A", "B", "C", "D"]);
    expect(s.lastResult?.eliminatedId).toBe("C");
    expect(deadIds(s)).toEqual(["C"]);
  });

  it("pins the literal writing, voting and result phase lengths", () => {
    const { state, ps } = makeWaiting(4);
    let s = startWithWhite(state, ps[0], "D", 20_000);
    expect(s.deadline).toBe(60_000); // 40 s writing

    s = send(s, { type: "startVote", seatId: "A", connectionId: ps[0].conn }, 21_000);
    expect(s.deadline).toBe(81_000); // 60 s voting

    s = vote(s, ps[0], "B", 22_000);
    s = vote(s, ps[1], "C", 22_100);
    s = vote(s, ps[2], "B", 22_200);
    s = vote(s, ps[3], "B", 22_300);
    expect(s.phase).toBe("result");
    expect(s.deadline).toBe(22_300 + 6_000); // 6 s result

    const before = tick(s, 22_300 + 6_000 - 1, zero);
    expect(before.state.phase).toBe("result");
    const after = tick(s, 22_300 + 6_000, zero);
    expect(after.state.phase).toBe("writing");
    expect(after.state.round).toBe(2);
    expect(after.state.deadline).toBe(22_300 + 6_000 + 40_000);
  });
});

/* ------------------------------------------------------------------ */
/* Abandonment grace and spectators                                    */
/* ------------------------------------------------------------------ */

describe("empty room abandonment", () => {
  function abandonedVotingRoom() {
    const built = makeWaiting(4);
    let s = startWithWhite(built.state, built.ps[0], "D");
    s = send(s, { type: "startVote", seatId: "A", connectionId: built.ps[0].conn }, 30_000);
    s = vote(s, built.ps[0], "B", 31_000);
    for (const p of built.ps) {
      s = send(s, { type: "disconnect", seatId: p.id, connectionId: p.conn }, 32_000);
    }
    return { s, ps: built.ps, votingDeadline: 30_000 + 60_000 };
  }

  it("defers at the deadline, then a return at +59s settles it once", () => {
    const { s: initial, votingDeadline } = abandonedVotingRoom();

    let r = tick(initial, votingDeadline + 1, zero);
    expect(r.abandoned).toBe(false);
    let s = r.state;
    expect(s.phase).toBe("voting");
    expect(s.abandonAt).toBe(votingDeadline + 60_000);
    expect(deadIds(s)).toEqual([]);

    // A tick inside the grace window changes nothing.
    s = tick(s, votingDeadline + 30_000, zero).state;
    expect(s.abandonAt).toBe(votingDeadline + 60_000);
    expect(s.phase).toBe("voting");

    // Return at deadline + 59 s (one second before the grace end).
    r = handleEvent(
      s,
      { type: "reconnect", seatId: "A", connectionId: "conn-A-r" },
      { now: votingDeadline + 59_000, rng: zero },
    );
    expect(r.abandoned).toBeFalsy();
    s = r.state;
    expect(s.phase).not.toBe("voting");
    expect(deadIds(s)).toEqual(["B"]); // A's stored ballot resolves B
    expect(s.abandonAt).toBeNull();
  });

  it("deletes without scoring at +60s and on a very late first tick", () => {
    const { s: initial, votingDeadline } = abandonedVotingRoom();

    // Grace was scheduled by an earlier tick.
    let s = tick(initial, votingDeadline + 1, zero).state;
    const expired = tick(s, votingDeadline + 60_000, zero);
    expect(expired.abandoned).toBe(true);
    expect(expired.state.phase).toBe("voting");
    expect(deadIds(expired.state)).toEqual([]);

    // A first tick that is already past the grace end abandons immediately.
    const late = tick(initial, votingDeadline + 60_000 + 10_000, zero);
    expect(late.abandoned).toBe(true);
  });

  it("refuses a return at exactly the +60s grace end", () => {
    const { s: initial, votingDeadline } = abandonedVotingRoom();
    const graceEnd = votingDeadline + 60_000;

    // With grace already scheduled by a prior tick.
    const scheduled = tick(initial, votingDeadline + 1, zero).state;
    expect(scheduled.abandonAt).toBe(graceEnd);
    const atEnd = handleEvent(
      scheduled,
      { type: "reconnect", seatId: "A", connectionId: "conn-A-r" },
      { now: graceEnd, rng: zero },
    );
    expect(atEnd.abandoned).toBe(true);
    expect(atEnd.state.phase).toBe("voting");
    expect(atEnd.state.seats.find((seat) => seat.id === "A")?.connectionId).toBeNull();
    expect(deadIds(atEnd.state)).toEqual([]);
    expect(atEnd.state.lastResult).toBeNull();

    // On a late wake, without an earlier tick.
    const lateWake = handleEvent(
      initial,
      { type: "reconnect", seatId: "A", connectionId: "conn-A-r" },
      { now: graceEnd, rng: zero },
    );
    expect(lateWake.abandoned).toBe(true);
    expect(lateWake.state.phase).toBe("voting");
    expect(lateWake.state.seats.find((seat) => seat.id === "A")?.connectionId).toBeNull();
    expect(deadIds(lateWake.state)).toEqual([]);
  });

  it("does not settle against stale bindings when disconnects arrive at deadline +1ms", () => {
    const built = makeWaiting(3);
    let s = startWithWhite(built.state, built.ps[0], "C");
    s = send(s, { type: "startVote", seatId: "A", connectionId: built.ps[0].conn }, 30_000);
    s = vote(s, built.ps[0], "B", 31_000); // A -> B is the only ballot
    const deadline = s.deadline!;

    // All sockets were lost on a restart; replay their disconnects late from
    // the bindings still in persisted state. None of them may settle time.
    for (const p of built.ps) {
      const r = handleEvent(
        s,
        { type: "disconnect", seatId: p.id, connectionId: p.conn },
        { now: deadline + 1, rng: zero },
      );
      expect(r.abandoned).toBeFalsy();
      expect(r.becameFinished).toBe(false);
      expect(r.state.status).toBe("playing");
      expect(r.state.phase).toBe("voting");
      expect(r.state.lastResult).toBeNull();
      expect(r.state.scoreRetryAt).toBeNull();
      expect(deadIds(r.state)).toEqual([]);
      s = r.state;
    }
    expect(s.seats.every((seat) => seat.connectionId === null)).toBe(true);

    // The room then ticks once and enters the normal empty-room grace.
    const ticked = tick(s, deadline + 1, zero);
    expect(ticked.abandoned).toBe(false);
    expect(ticked.state.phase).toBe("voting");
    expect(ticked.state.abandonAt).toBe(deadline + 60_000);
    expect(ticked.state.lastResult).toBeNull();
    expect(deadIds(ticked.state)).toEqual([]);
  });

  it("drops before the deadline and sets grace through deadline +60s", () => {
    const built = makeWaiting(3);
    let s = startWithWhite(built.state, built.ps[0], "C");
    s = send(s, { type: "startVote", seatId: "A", connectionId: built.ps[0].conn }, 30_000);
    s = vote(s, built.ps[0], "B", 31_000);
    const deadline = s.deadline!;

    for (const p of built.ps) {
      s = send(
        s,
        { type: "disconnect", seatId: p.id, connectionId: p.conn },
        deadline - 1_000,
      );
    }
    expect(s.phase).toBe("voting");
    expect(s.lastResult).toBeNull();

    const r = tick(s, deadline + 1, zero);
    expect(r.abandoned).toBe(false);
    expect(r.state.phase).toBe("voting");
    expect(r.state.abandonAt).toBe(deadline + 60_000);
    expect(r.state.lastResult).toBeNull();
    expect(deadIds(r.state)).toEqual([]);
    expect(r.state.scoreRetryAt).toBeNull();
  });

  it("keeps time moving when only eliminated spectators stay connected", () => {
    const built = makeWaiting(5);
    let s = startWithWhite(built.state, built.ps[0], "E");

    // Round 1: vote A out (A votes B; B-E vote A).
    s = send(s, { type: "startVote", seatId: "A", connectionId: built.ps[0].conn }, 21_000);
    s = vote(s, built.ps[0], "B", 22_000);
    s = vote(s, built.ps[1], "A", 22_100);
    s = vote(s, built.ps[2], "A", 22_200);
    s = vote(s, built.ps[3], "A", 22_300);
    s = vote(s, built.ps[4], "A", 22_400);
    expect(s.lastResult?.eliminatedId).toBe("A");
    s = tickPast(s); // result -> writing round 2
    expect(s.round).toBe(2);

    // Drop every living seat; dead A keeps its socket (spectator).
    const writingDeadline = s.deadline!;
    for (const p of [built.ps[1], built.ps[2], built.ps[3], built.ps[4]]) {
      s = send(s, { type: "disconnect", seatId: p.id, connectionId: p.conn }, writingDeadline - 1_000);
    }
    const connected = s.seats.filter((x) => x.connectionId !== null).map((x) => x.id);
    expect(connected).toEqual(["A"]);

    s = tickPast(s); // writing -> voting despite no living connections
    expect(s.phase).toBe("voting");
    expect(s.abandonAt).toBeNull();

    s = tickPast(s, zero); // voting timeout resolves via D5
    expect(s.abandonAt).toBeNull();
    expect(deadIds(s)).toHaveLength(2);
  });
});

/* ------------------------------------------------------------------ */
/* Finished room cleanup                                               */
/* ------------------------------------------------------------------ */

describe("finished room cleanup", () => {
  function finishedEscape() {
    const built = makeWaiting(3);
    let s = startWithWhite(built.state, built.ps[0], "C");
    s = send(s, { type: "startVote", seatId: "A", connectionId: built.ps[0].conn }, 30_000);
    s = vote(s, built.ps[0], "B", 31_000);
    s = vote(s, built.ps[2], "B", 32_000);
    s = vote(s, built.ps[1], "C", 33_000); // escape finish at 33 s
    expect(s.status).toBe("finished");
    expect(s.winner).toBe("mr_white");
    expect(s.endedAt).toBe(33_000);
    return { s, ps: built.ps };
  }

  it("keeps cleanupAt null while seats are connected, then arms +10 min on the last drop", () => {
    const { s: finished, ps } = finishedEscape();
    expect(finished.cleanupAt).toBeNull();

    // Simulate a stored score acknowledgement before any drop.
    let s: GameState = { ...finished, scoreRetryAt: null };
    const lastDrop = finished.endedAt! + 9 * 60_000;
    for (const p of ps.slice(0, 2)) {
      const r = handleEvent(
        s,
        { type: "disconnect", seatId: p.id, connectionId: p.conn },
        { now: lastDrop, rng: zero },
      );
      expect(r.state.cleanupAt).toBeNull();
      s = r.state;
    }
    const last = handleEvent(
      s,
      { type: "disconnect", seatId: ps[2].id, connectionId: ps[2].conn },
      { now: lastDrop, rng: zero },
    );
    expect(last.state.cleanupAt).toBe(lastDrop + 10 * 60_000);
    expect(last.state.scoreRetryAt).toBeNull();
  });

  it("clears cleanup on a return and re-arms ten minutes after the last leave", () => {
    const { s: finished, ps } = finishedEscape();
    const lastDrop = finished.endedAt! + 9 * 60_000;
    let s = finished;
    for (const p of ps) {
      s = send(
        s,
        { type: "disconnect", seatId: p.id, connectionId: p.conn },
        lastDrop,
      );
    }
    expect(s.cleanupAt).toBe(lastDrop + 10 * 60_000);

    // Returning keeps the room alive: cleanupAt is null while connected.
    const returnAt = finished.endedAt! + 10 * 60_000;
    s = send(
      s,
      { type: "reconnect", seatId: "A", connectionId: "conn-A-return" },
      returnAt,
    );
    expect(s.cleanupAt).toBeNull();

    const leaveAt = finished.endedAt! + 11 * 60_000;
    const left = handleEvent(
      s,
      { type: "leave", seatId: "A", connectionId: "conn-A-return" },
      { now: leaveAt, rng: zero },
    );
    expect(left.state.cleanupAt).toBe(leaveAt + 10 * 60_000);
    expect(left.state.cleanupAt!).toBeGreaterThan(leaveAt);
  });

  it("arms finish +10 min when nobody is connected at finish", () => {
    const built = makeWaiting(3);
    let s = startWithWhite(built.state, built.ps[0], "C");
    s = send(s, { type: "startVote", seatId: "A", connectionId: built.ps[0].conn }, 30_000);
    s = vote(s, built.ps[0], "B", 31_000); // A -> B
    s = send(
      s,
      { type: "disconnect", seatId: "A", connectionId: built.ps[0].conn },
      31_500,
    );
    s = vote(s, built.ps[1], "C", 32_000); // B -> C
    s = send(
      s,
      { type: "disconnect", seatId: "B", connectionId: built.ps[1].conn },
      32_500,
    );
    // C is the last connected seat and leaves without voting. D6 resolves
    // A->B and B->C as a tie; a zero draw picks B, leaving one civilian (A)
    // and giving White the escape. Nobody is connected at finish.
    const r = handleEvent(
      s,
      { type: "leave", seatId: "C", connectionId: built.ps[2].conn },
      { now: 33_000, rng: zero },
    );
    expect(r.error).toBeUndefined();
    expect(r.becameFinished).toBe(true);
    expect(r.state.status).toBe("finished");
    expect(r.state.winner).toBe("mr_white");
    expect(r.state.seats.every((seat) => seat.connectionId === null)).toBe(true);
    expect(r.state.cleanupAt).toBe(33_000 + 10 * 60_000);
  });
});

/* ------------------------------------------------------------------ */
/* Ten-player desk trace                                               */
/* ------------------------------------------------------------------ */

describe("10 player desk trace", () => {
  function playToFinalThree(): GameState {
    const built = makeWaiting(10);
    let s = startWithWhite(built.state, built.ps[0], "J");

    // Host A drops; B takes over. No votes; D5 removes offline A.
    s = send(s, { type: "disconnect", seatId: "A", connectionId: "conn-A" }, 21_000);
    expect(s.hostId).toBe("B");
    s = tickPast(s); // writing -> voting
    expect(s.phase).toBe("voting");
    s = tickPast(s, zero); // no votes -> D5 -> A
    expect(s.lastResult?.eliminatedId).toBe("A");
    expect(s.lastResult?.reason).toBe("no_votes");
    expect(deadIds(s)).toHaveLength(1);

    // Rounds 2-7 remove B..G by vote, passing the host each time.
    for (const target of ["B", "C", "D", "E", "F", "G"]) {
      s = tickPast(s); // result -> writing
      expect(s.phase).toBe("writing");
      const host = built.ps.find((p) => p.id === s.hostId)!;
      s = send(
        s,
        { type: "startVote", seatId: host.id, connectionId: host.conn },
        s.deadline! - 1_000,
      );
      const voters = s.seats.filter((seat) => seat.alive && seat.id !== target);
      for (const voter of voters) {
        const p = built.ps.find((x) => x.id === voter.id)!;
        s = send(
          s,
          { type: "vote", seatId: voter.id, connectionId: p.conn, targetId: target },
          s.deadline! - 500,
        );
      }
      const before = deadIds(s).length;
      s = tickPast(s); // target is the one missing voter, so timeout resolves
      expect(s.lastResult?.eliminatedId).toBe(target);
      expect(deadIds(s)).toHaveLength(before + 1);
      expectHealthy(s);
    }

    expect(s.seats.filter((x) => x.alive).map((x) => x.id)).toEqual(["H", "I", "J"]);
    expect(s.hostId).toBe("H");
    return s;
  }

  it("removes one seat per round and J escapes when H goes out", () => {
    let s = playToFinalThree();
    s = tickPast(s); // result -> writing round 8
    expect(s.round).toBe(8);

    s = send(s, { type: "startVote", seatId: "H", connectionId: "conn-H" }, s.deadline! - 1_000);
    s = send(s, { type: "vote", seatId: "I", connectionId: "conn-I", targetId: "H" }, s.deadline! - 500);
    s = send(s, { type: "vote", seatId: "J", connectionId: "conn-J", targetId: "H" }, s.deadline! - 400);
    s = tickPast(s);

    expect(s.lastResult?.eliminatedId).toBe("H");
    expect(s.status).toBe("finished");
    expect(s.winner).toBe("mr_white"); // only I civilian left with J
    expect(deadIds(s)).toEqual(["A", "B", "C", "D", "E", "F", "G", "H"]);

    const again = tick(s, s.endedAt! + 999_999, zero);
    expect(again.becameFinished).toBe(false);
    expect(again.state.winner).toBe("mr_white");
  });

  it("gives J one guess when J is voted out instead", () => {
    let s = playToFinalThree();
    s = tickPast(s); // writing round 8
    s = send(s, { type: "startVote", seatId: "H", connectionId: "conn-H" }, s.deadline! - 1_000);
    s = send(s, { type: "vote", seatId: "H", connectionId: "conn-H", targetId: "J" }, s.deadline! - 600);
    s = send(s, { type: "vote", seatId: "I", connectionId: "conn-I", targetId: "J" }, s.deadline! - 500);
    // J is the target and does not vote; timeout resolves.
    s = tickPast(s);
    expect(s.lastResult?.eliminatedId).toBe("J");
    expect(s.lastResult?.captured).toBe(true);
    expect(s.phase).toBe("guess");

    s = tickPast(s); // guess timeout
    expect(s.status).toBe("finished");
    expect(s.winner).toBe("civilians");
    expect(deadIds(s)).toContain("J");
  });
});

/* ------------------------------------------------------------------ */
/* Guess normalization                                                 */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* Action stamps and stale actions                                     */
/* ------------------------------------------------------------------ */

describe("action stamps and stale actions", () => {
  it("rejects a held round-1 vote delivered in round-2 voting", () => {
    const { state: w, ps } = makeWaiting(4);
    let s = startWithWhite(w, ps[0], "D");
    s = send(s, { type: "startVote", seatId: "A", connectionId: ps[0].conn }, 30_000);
    s = vote(s, ps[0], "C", 31_000); // A -> C, held
    s = vote(s, ps[2], "B", 32_000); // C -> B; timeout tie picks B
    s = tickPast(s);
    expect(s.lastResult?.eliminatedId).toBe("B");
    s = tickPast(s); // result -> round 2 writing
    expect(s.phase).toBe("writing");
    expect(s.round).toBe(2);
    s = send(
      s,
      { type: "startVote", seatId: "A", connectionId: ps[0].conn },
      s.deadline! - 1_000,
    );
    expect(s.phase).toBe("voting");
    expect(s.ballots).toEqual([]);
    const deadline = s.deadline!;

    // The held round-1 message still carries its full round-1 stamp.
    const stale = handleEvent(
      s,
      {
        type: "vote",
        seatId: "A",
        connectionId: ps[0].conn,
        targetId: "C",
        matchId: "match-1",
        round: 1,
        phase: "voting",
      },
      { now: deadline - 500, rng: zero },
    );
    expect(stale.error).toBe("wrong_phase");
    expect(stale.state.ballots).toEqual([]);
    expect(stale.state.phase).toBe("voting");

    const base = {
      type: "vote" as const,
      seatId: "A",
      connectionId: ps[0].conn,
      targetId: "C",
    };
    const wrongMatch = handleEvent(
      s,
      { ...base, matchId: "other-match", round: 2, phase: "voting" },
      { now: deadline - 400, rng: zero },
    );
    expect(wrongMatch.error).toBe("wrong_phase");
    expect(wrongMatch.state.ballots).toEqual([]);

    const wrongPhase = handleEvent(
      s,
      { ...base, matchId: "match-1", round: 2, phase: "writing" },
      { now: deadline - 300, rng: zero },
    );
    expect(wrongPhase.error).toBe("wrong_phase");
    expect(wrongPhase.state.ballots).toEqual([]);

    const current = handleEvent(
      s,
      { ...base, matchId: "match-1", round: 2, phase: "voting" },
      { now: deadline - 200, rng: zero },
    );
    expect(current.error).toBeUndefined();
    expect(current.state.ballots).toHaveLength(1);
    expect(current.state.ballots[0]).toMatchObject({ voterId: "A", targetId: "C" });
  });

  it("does not let a guess stamped for voting consume White's try after capture", () => {
    const { state: w, ps } = makeWaiting(4);
    let s = startWithWhite(w, ps[0], "D");
    s = send(s, { type: "startVote", seatId: "A", connectionId: ps[0].conn }, 30_000);
    s = vote(s, ps[0], "D", 31_000);
    s = vote(s, ps[1], "D", 32_000);
    s = vote(s, ps[2], "A", 33_000); // D catches 2 votes; D has not voted
    const votingDeadline = s.deadline!;

    // Delivered at the voting deadline: time settles into capture (guess).
    const stale = handleEvent(
      s,
      {
        type: "guess",
        seatId: "D",
        connectionId: ps[3].conn,
        text: "STALE-WRONG-GUESS",
        matchId: "match-1",
        round: 1,
        phase: "voting",
      },
      { now: votingDeadline, rng: zero },
    );
    expect(stale.error).toBe("guess_not_allowed");
    expect(stale.state.phase).toBe("guess");
    expect(stale.state.lastResult?.captured).toBe(true);
    expect(stale.state.guessUsed).toBe(false);
    expect(stale.state.status).toBe("playing");
    expect(stale.state.winner).toBeNull();

    // A guess with a stale match or round during guess is refused too.
    for (const over of [
      { matchId: "other-match", round: 1, phase: "guess" as const },
      { matchId: "match-1", round: 2, phase: "guess" as const },
      { matchId: "match-1", round: 1, phase: "voting" as const },
    ]) {
      const refused = handleEvent(
        stale.state,
        {
          type: "guess",
          seatId: "D",
          connectionId: ps[3].conn,
          text: "STALE-AGAIN",
          ...over,
        },
        { now: votingDeadline + 500, rng: zero },
      );
      expect(refused.error).toBe("guess_not_allowed");
      expect(refused.state.guessUsed).toBe(false);
      expect(refused.state.phase).toBe("guess");
    }

    const word = stale.state.word!;
    const valid = handleEvent(
      stale.state,
      {
        type: "guess",
        seatId: "D",
        connectionId: ps[3].conn,
        text: word,
        matchId: "match-1",
        round: 1,
        phase: "guess",
      },
      { now: votingDeadline + 1_000, rng: zero },
    );
    expect(valid.error).toBeUndefined();
    expect(valid.state.status).toBe("finished");
    expect(valid.state.winner).toBe("mr_white");
  });

  it("rejects stale start, clue, typing and start-vote stamps, after settling", () => {
    const waiting = makeWaiting(4);
    const staleStart = handleEvent(
      waiting.state,
      {
        type: "start",
        seatId: "A",
        connectionId: waiting.ps[0].conn,
        matchId: "other-match",
        round: 0,
        phase: "waiting",
      },
      { now: 20_000, rng: zero },
    );
    expect(staleStart.error).toBe("wrong_phase");
    expect(staleStart.state.status).toBe("waiting");

    let s = startWithWhite(waiting.state, waiting.ps[0], "D");
    const staleClue = handleEvent(
      s,
      {
        type: "clue",
        seatId: "A",
        connectionId: waiting.ps[0].conn,
        clueId: "stale-clue",
        text: "late",
        matchId: "match-1",
        round: 1,
        phase: "voting",
      },
      { now: 21_000, rng: zero },
    );
    expect(staleClue.error).toBe("wrong_phase");
    expect(staleClue.state.clues).toEqual([]);

    const staleTyping = handleEvent(
      s,
      {
        type: "typing",
        seatId: "A",
        connectionId: waiting.ps[0].conn,
        active: true,
        matchId: "match-1",
        round: 1,
        phase: "voting",
      },
      { now: 21_000, rng: zero },
    );
    expect(staleTyping.error).toBe("wrong_phase");

    const staleStartVote = handleEvent(
      s,
      {
        type: "startVote",
        seatId: "A",
        connectionId: waiting.ps[0].conn,
        matchId: "match-1",
        round: 0,
        phase: "waiting",
      },
      { now: 21_000, rng: zero },
    );
    expect(staleStartVote.error).toBe("wrong_phase");
    expect(staleStartVote.state.phase).toBe("writing");

    // A writing-stamped clue delivered at the writing deadline settles into
    // voting first, so the now-stale stamp is refused.
    const atDeadline = handleEvent(
      s,
      {
        type: "clue",
        seatId: "A",
        connectionId: waiting.ps[0].conn,
        clueId: "deadline-clue",
        text: "too late",
        matchId: "match-1",
        round: 1,
        phase: "writing",
      },
      { now: s.deadline!, rng: zero },
    );
    expect(atDeadline.error).toBe("wrong_phase");
    expect(atDeadline.state.phase).toBe("voting");
    expect(atDeadline.state.clues).toEqual([]);
  });

  it("still lets a deliberate leave work across a phase transition", () => {
    const { state, ps } = makeWaiting(3);
    let s = startWithWhite(state, ps[0], "C");
    const writingDeadline = s.deadline!;

    const left = handleEvent(
      s,
      { type: "leave", seatId: "B", connectionId: ps[1].conn },
      { now: writingDeadline, rng: zero },
    );
    expect(left.error).toBeUndefined();
    expect(left.state.phase).toBe("voting");
    expect(left.state.deadline).toBe(writingDeadline + 60_000);
    const b = left.state.seats.find((x) => x.id === "B");
    expect(b?.left).toBe(true);
    expect(b?.connectionId).toBeNull();
    s = left.state;
    expect(s.phase).toBe("voting");
  });

  it("rejects start with any stamp field missing or with no stamp", () => {
    const waiting = makeWaiting(4);
    const events = [
      // Missing matchId.
      {
        type: "start",
        seatId: "A",
        connectionId: waiting.ps[0].conn,
        round: 0,
        phase: "waiting",
      },
      // Missing round.
      {
        type: "start",
        seatId: "A",
        connectionId: waiting.ps[0].conn,
        matchId: "match-1",
        phase: "waiting",
      },
      // Missing phase.
      {
        type: "start",
        seatId: "A",
        connectionId: waiting.ps[0].conn,
        matchId: "match-1",
        round: 0,
      },
      // No stamp at all.
      {
        type: "start",
        seatId: "A",
        connectionId: waiting.ps[0].conn,
      },
    ] as unknown as GameEvent[];

    for (const event of events) {
      const r = handleEvent(waiting.state, event, { now: 20_000, rng: zero });
      expect(r.error).toBe("wrong_phase");
      expect(r.state.status).toBe("waiting");
      expect(r.state.phase).toBeNull();
      expect(r.state.round).toBe(0);
    }
  });

  it("rejects clue, typing and startVote with any stamp field missing or no stamp", () => {
    const built = makeWaiting(4);
    const writing = startWithWhite(built.state, built.ps[0], "D");
    const writingDeadline = writing.deadline!;

    const clueEvents = [
      {
        type: "clue",
        seatId: "A",
        connectionId: built.ps[0].conn,
        clueId: "no-match",
        text: "hello",
        round: 1,
        phase: "writing",
      },
      {
        type: "clue",
        seatId: "A",
        connectionId: built.ps[0].conn,
        clueId: "no-round",
        text: "hello",
        matchId: "match-1",
        phase: "writing",
      },
      {
        type: "clue",
        seatId: "A",
        connectionId: built.ps[0].conn,
        clueId: "no-phase",
        text: "hello",
        matchId: "match-1",
        round: 1,
      },
      {
        type: "clue",
        seatId: "A",
        connectionId: built.ps[0].conn,
        clueId: "no-stamp",
        text: "hello",
      },
    ] as unknown as GameEvent[];

    for (const event of clueEvents) {
      const r = handleEvent(writing, event, { now: 21_000, rng: zero });
      expect(r.error).toBe("wrong_phase");
      expect(r.state.clues).toEqual([]);
    }

    const typingEvents = [
      {
        type: "typing",
        seatId: "A",
        connectionId: built.ps[0].conn,
        active: true,
        round: 1,
        phase: "writing",
      },
      {
        type: "typing",
        seatId: "A",
        connectionId: built.ps[0].conn,
        active: true,
        matchId: "match-1",
        phase: "writing",
      },
      {
        type: "typing",
        seatId: "A",
        connectionId: built.ps[0].conn,
        active: true,
        matchId: "match-1",
        round: 1,
      },
      {
        type: "typing",
        seatId: "A",
        connectionId: built.ps[0].conn,
        active: true,
      },
    ] as unknown as GameEvent[];

    for (const event of typingEvents) {
      const r = handleEvent(writing, event, { now: 21_000, rng: zero });
      expect(r.error).toBe("wrong_phase");
    }

    const startVoteEvents = [
      {
        type: "startVote",
        seatId: "A",
        connectionId: built.ps[0].conn,
        round: 1,
        phase: "writing",
      },
      {
        type: "startVote",
        seatId: "A",
        connectionId: built.ps[0].conn,
        matchId: "match-1",
        phase: "writing",
      },
      {
        type: "startVote",
        seatId: "A",
        connectionId: built.ps[0].conn,
        matchId: "match-1",
        round: 1,
      },
      {
        type: "startVote",
        seatId: "A",
        connectionId: built.ps[0].conn,
      },
    ] as unknown as GameEvent[];

    for (const event of startVoteEvents) {
      const r = handleEvent(writing, event, { now: 22_000, rng: zero });
      expect(r.error).toBe("wrong_phase");
      expect(r.state.phase).toBe("writing");
      expect(r.state.deadline).toBe(writingDeadline);
    }
  });

  it("rejects vote with any stamp field missing or no stamp", () => {
    const built = makeWaiting(4);
    const writing = startWithWhite(built.state, built.ps[0], "D");
    const voting = send(
      writing,
      { type: "startVote", seatId: "A", connectionId: built.ps[0].conn },
      30_000,
    );

    const events = [
      {
        type: "vote",
        seatId: "A",
        connectionId: built.ps[0].conn,
        targetId: "B",
        round: 1,
        phase: "voting",
      },
      {
        type: "vote",
        seatId: "A",
        connectionId: built.ps[0].conn,
        targetId: "B",
        matchId: "match-1",
        phase: "voting",
      },
      {
        type: "vote",
        seatId: "A",
        connectionId: built.ps[0].conn,
        targetId: "B",
        matchId: "match-1",
        round: 1,
      },
      {
        type: "vote",
        seatId: "A",
        connectionId: built.ps[0].conn,
        targetId: "B",
      },
    ] as unknown as GameEvent[];

    for (const event of events) {
      const r = handleEvent(voting, event, { now: 31_000, rng: zero });
      expect(r.error).toBe("wrong_phase");
      expect(r.state.ballots).toEqual([]);
      expect(r.state.phase).toBe("voting");
    }
  });

  it("refuses a guess with any stamp field missing or no stamp without using the try", () => {
    const built = makeWaiting(3);
    let s = startWithWhite(built.state, built.ps[0], "C");
    s = send(s, { type: "startVote", seatId: "A", connectionId: built.ps[0].conn }, 30_000);
    s = vote(s, built.ps[0], "C", 31_000);
    s = vote(s, built.ps[1], "C", 32_000);
    s = vote(s, built.ps[2], "A", 33_000);
    expect(s.phase).toBe("guess");
    const word = s.word!;

    const events = [
      {
        type: "guess",
        seatId: "C",
        connectionId: built.ps[2].conn,
        text: word,
        round: 1,
        phase: "guess",
      },
      {
        type: "guess",
        seatId: "C",
        connectionId: built.ps[2].conn,
        text: word,
        matchId: "match-1",
        phase: "guess",
      },
      {
        type: "guess",
        seatId: "C",
        connectionId: built.ps[2].conn,
        text: word,
        matchId: "match-1",
        round: 1,
      },
      {
        type: "guess",
        seatId: "C",
        connectionId: built.ps[2].conn,
        text: word,
      },
    ] as unknown as GameEvent[];

    for (const event of events) {
      const r = handleEvent(s, event, { now: 34_000, rng: zero });
      expect(r.error).toBe("guess_not_allowed");
      expect(r.state.status).toBe("playing");
      expect(r.state.phase).toBe("guess");
      expect(r.state.guessUsed).toBe(false);
      expect(r.state.winner).toBeNull();
    }

    // The single try is still available with a full stamp.
    const accepted = handleEvent(
      s,
      {
        type: "guess",
        seatId: "C",
        connectionId: built.ps[2].conn,
        text: word,
        matchId: "match-1",
        round: 1,
        phase: "guess",
      },
      { now: 35_000, rng: zero },
    );
    expect(accepted.error).toBeUndefined();
    expect(accepted.state.status).toBe("finished");
    expect(accepted.state.winner).toBe("mr_white");
  });
});

describe("guess normalization", () => {
  it("folds case, accents, hyphens and repeated spaces", () => {
    expect(normalizeGuess("ARCO-IRIS")).toBe("arco iris");
    expect(normalizeGuess("arco   íris")).toBe("arco iris");
    expect(normalizeGuess("Arco-Íris")).toBe("arco iris");
    expect(normalizeGuess("Pára-Quedas")).toBe("para quedas");
    expect(normalizeGuess("PARA  QUEDAS")).toBe("para quedas");
    expect(normalizeGuess("  chocolate  ")).toBe("chocolate");
    expect(normalizeGuess("pão-de-ló")).toBe("pao de lo");
  });

  it("accepts a normalized PT guess through the engine", () => {
    const built = makeWaiting(3, "pt");
    let s = startWithWhite(built.state, built.ps[0], "C");
    s = send(s, { type: "startVote", seatId: "A", connectionId: "conn-A" }, 30_000);
    s = vote(s, built.ps[0], "C", 31_000);
    s = vote(s, built.ps[1], "C", 32_000);
    s = vote(s, built.ps[2], "A", 33_000);
    expect(s.phase).toBe("guess");

    // Use a known accented/hyphenated word regardless of the draw.
    s.word = "arco-íris";
    const correct = send(
      s,
      { type: "guess", seatId: "C", connectionId: "conn-C", text: "  ARCO   IRIS " },
      34_000,
    );
    expect(correct.winner).toBe("mr_white");

    // A wrong normalized guess loses.
    const built2 = makeWaiting(3, "pt");
    let s2 = startWithWhite(built2.state, built2.ps[0], "C");
    s2 = send(s2, { type: "startVote", seatId: "A", connectionId: "conn-A" }, 30_000);
    s2 = vote(s2, built2.ps[0], "C", 31_000);
    s2 = vote(s2, built2.ps[1], "C", 32_000);
    s2 = vote(s2, built2.ps[2], "A", 33_000);
    s2.word = "arco-íris";
    const wrong = send(
      s2,
      { type: "guess", seatId: "C", connectionId: "conn-C", text: "arco iris azul" },
      34_000,
    );
    expect(wrong.winner).toBe("civilians");
  });
});
