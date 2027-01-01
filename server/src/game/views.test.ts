import { describe, expect, it, vi } from "vitest";
import {
  CLOSE_CODE,
  type ClueView,
  type PlayerView,
  type Snapshot,
  type SnapshotPhase,
  type VoteResultView,
} from "../../../shared/protocol";
import {
  createWaitingState,
  handleEvent,
  type GameState,
  type Seat,
  type VoteResolution,
} from "./engine";
import {
  buildClueEvent,
  buildError,
  buildGameEnd,
  buildStopTypingEvent,
  buildTypingEvent,
  isCurrentViewer,
  snapshotFor,
} from "./views";

/* ------------------------------------------------------------------ */
/* Fixed fixture world. Unique markers make accidental leaks visible.  */
/* ------------------------------------------------------------------ */

const NOW = 5_000_000;
const CODE = "ABC234";
const MATCH = "match-marker-42";
const WORD = "SECRET-WORD-7Q2X";
const WHITE = "u-white";

const HOST_ID = "u-host";
const BOB_ID = "u-bob";
const DAN_ID = "u-dan";

function makeSeats(): Seat[] {
  return [
    {
      id: HOST_ID,
      username: "Alice Host",
      avatarUrl: "https://avatars.example/alice.png",
      joinedAt: 100,
      alive: true,
      left: false,
      connectionId: "conn-host",
    },
    {
      id: BOB_ID,
      username: "Bob",
      avatarUrl: "https://avatars.example/bob.png",
      joinedAt: 200,
      alive: true,
      left: false,
      connectionId: "conn-bob",
    },
    {
      id: WHITE,
      username: "Wendy White",
      avatarUrl: "https://avatars.example/wendy.png",
      joinedAt: 300,
      alive: true,
      left: false,
      connectionId: "conn-white",
    },
    {
      id: DAN_ID,
      username: "Dan",
      avatarUrl: "https://avatars.example/dan.png",
      joinedAt: 400,
      alive: true,
      left: false,
      connectionId: "conn-dan",
    },
  ];
}

const CLUE_1 = { id: "clue-1", playerId: HOST_ID, text: "first clue", at: NOW - 30_000 };
const CLUE_2 = { id: "clue-2", playerId: BOB_ID, text: "second clue", at: NOW - 20_000 };

const HOST_VIEW: PlayerView = {
  id: HOST_ID,
  username: "Alice Host",
  avatarUrl: "https://avatars.example/alice.png",
  isHost: true,
  isAlive: true,
  connected: true,
};
const BOB_VIEW: PlayerView = {
  id: BOB_ID,
  username: "Bob",
  avatarUrl: "https://avatars.example/bob.png",
  isHost: false,
  isAlive: true,
  connected: true,
};
const WHITE_VIEW: PlayerView = {
  id: WHITE,
  username: "Wendy White",
  avatarUrl: "https://avatars.example/wendy.png",
  isHost: false,
  isAlive: true,
  connected: true,
};
const DAN_VIEW: PlayerView = {
  id: DAN_ID,
  username: "Dan",
  avatarUrl: "https://avatars.example/dan.png",
  isHost: false,
  isAlive: true,
  connected: true,
};

const EXPECTED_CLUES: ClueView[] = [
  {
    id: "clue-1",
    playerId: HOST_ID,
    username: "Alice Host",
    avatarUrl: "https://avatars.example/alice.png",
    text: "first clue",
    at: NOW - 30_000,
  },
  {
    id: "clue-2",
    playerId: BOB_ID,
    username: "Bob",
    avatarUrl: "https://avatars.example/bob.png",
    text: "second clue",
    at: NOW - 20_000,
  },
];

const RESULT_DAN: VoteResultView = {
  round: 1,
  eliminatedId: DAN_ID,
  captured: false,
  ballots: [
    { voterId: HOST_ID, targetId: DAN_ID },
    { voterId: BOB_ID, targetId: DAN_ID },
    { voterId: WHITE, targetId: DAN_ID },
    { voterId: DAN_ID, targetId: HOST_ID },
  ],
};

const RESULT_WHITE: VoteResultView = {
  round: 1,
  eliminatedId: WHITE,
  captured: true,
  ballots: [
    { voterId: HOST_ID, targetId: WHITE },
    { voterId: BOB_ID, targetId: WHITE },
    { voterId: DAN_ID, targetId: WHITE },
    { voterId: WHITE, targetId: HOST_ID },
  ],
};

// Stored resolutions keep ballot timestamps and the internal draw details;
// the view serializer strips these down to RESULT_DAN / RESULT_WHITE.
const ENGINE_RESULT_DAN: VoteResolution = {
  ...RESULT_DAN,
  reason: "majority",
  candidates: [DAN_ID],
  at: NOW - 1_000,
  ballots: RESULT_DAN.ballots.map((b, i) => ({ ...b, at: NOW - 4_000 + i * 500 })),
};

const ENGINE_RESULT_WHITE: VoteResolution = {
  ...RESULT_WHITE,
  reason: "majority",
  candidates: [WHITE],
  at: NOW - 1_000,
  ballots: RESULT_WHITE.ballots.map((b, i) => ({ ...b, at: NOW - 4_000 + i * 500 })),
};

const RESULT_ESCAPE_B: VoteResultView = {
  round: 1,
  eliminatedId: BOB_ID,
  captured: false,
  ballots: [
    { voterId: HOST_ID, targetId: BOB_ID },
    { voterId: BOB_ID, targetId: WHITE },
    { voterId: WHITE, targetId: BOB_ID },
  ],
};

const ENGINE_RESULT_ESCAPE_B: VoteResolution = {
  ...RESULT_ESCAPE_B,
  reason: "majority",
  candidates: [BOB_ID],
  at: NOW - 1_000,
  ballots: RESULT_ESCAPE_B.ballots.map((b, i) => ({ ...b, at: NOW - 4_000 + i * 500 })),
};

function currentPhase(state: GameState): SnapshotPhase {
  if (state.status === "waiting") return "waiting";
  if (state.status === "finished") return "finished";
  return state.phase ?? "writing";
}

function baseState(over: Partial<GameState>): GameState {
  return {
    version: 1,
    code: CODE,
    matchId: MATCH,
    language: "en",
    createdAt: NOW - 100_000,
    hostId: HOST_ID,
    status: "waiting",
    phase: null,
    round: 0,
    deadline: null,
    abandonAt: null,
    seats: makeSeats(),
    word: null,
    whiteId: null,
    clues: [],
    ballots: [],
    lastResult: null,
    winner: null,
    endedAt: null,
    cleanupAt: NOW + 600_000,
    scoreRetryAt: null,
    guessUsed: false,
    ...over,
  };
}

type ViewerSecrets = Pick<Snapshot, "myRole" | "word" | "whiteId" | "myVote">;
type SharedSnapshot = Omit<
  Snapshot,
  "type" | "serverTime" | "myRole" | "word" | "whiteId" | "myVote"
>;

interface Fixture {
  name: string;
  state: GameState;
  shared: SharedSnapshot;
  viewers: Record<string, ViewerSecrets>;
}

const ALL_CIVILIAN: ViewerSecrets = {
  myRole: "civilian",
  word: WORD,
  whiteId: null,
  myVote: null,
};
const WHITE_HIDDEN: ViewerSecrets = {
  myRole: "mr_white",
  word: null,
  whiteId: null,
  myVote: null,
};

const FIXTURES: Fixture[] = [
  {
    name: "waiting",
    state: baseState({}),
    shared: {
      matchId: MATCH,
      code: CODE,
      language: "en",
      status: "waiting",
      phase: "waiting",
      round: 0,
      deadline: null,
      hostId: HOST_ID,
      maxPlayers: 10,
      roster: [HOST_VIEW, BOB_VIEW, WHITE_VIEW, DAN_VIEW],
      clues: [],
      lastResult: null,
      winner: null,
    },
    viewers: {
      [HOST_ID]: { myRole: null, word: null, whiteId: null, myVote: null },
      [BOB_ID]: { myRole: null, word: null, whiteId: null, myVote: null },
      [WHITE]: { myRole: null, word: null, whiteId: null, myVote: null },
      [DAN_ID]: { myRole: null, word: null, whiteId: null, myVote: null },
    },
  },
  {
    name: "writing",
    state: baseState({
      status: "playing",
      phase: "writing",
      round: 1,
      deadline: NOW + 40_000,
      word: WORD,
      whiteId: WHITE,
      clues: [CLUE_1, CLUE_2],
      cleanupAt: null,
    }),
    shared: {
      matchId: MATCH,
      code: CODE,
      language: "en",
      status: "playing",
      phase: "writing",
      round: 1,
      deadline: NOW + 40_000,
      hostId: HOST_ID,
      maxPlayers: 10,
      roster: [HOST_VIEW, BOB_VIEW, WHITE_VIEW, DAN_VIEW],
      clues: EXPECTED_CLUES,
      lastResult: null,
      winner: null,
    },
    viewers: {
      [HOST_ID]: ALL_CIVILIAN,
      [BOB_ID]: ALL_CIVILIAN,
      [DAN_ID]: ALL_CIVILIAN,
      [WHITE]: WHITE_HIDDEN,
    },
  },
  {
    name: "voting",
    state: baseState({
      status: "playing",
      phase: "voting",
      round: 1,
      deadline: NOW + 60_000,
      word: WORD,
      whiteId: WHITE,
      clues: [CLUE_1, CLUE_2],
      ballots: [
        { voterId: HOST_ID, targetId: BOB_ID, at: NOW - 1_000 },
        { voterId: BOB_ID, targetId: DAN_ID, at: NOW - 500 },
      ],
      cleanupAt: null,
    }),
    shared: {
      matchId: MATCH,
      code: CODE,
      language: "en",
      status: "playing",
      phase: "voting",
      round: 1,
      deadline: NOW + 60_000,
      hostId: HOST_ID,
      maxPlayers: 10,
      roster: [HOST_VIEW, BOB_VIEW, WHITE_VIEW, DAN_VIEW],
      clues: EXPECTED_CLUES,
      lastResult: null,
      winner: null,
    },
    viewers: {
      [HOST_ID]: { ...ALL_CIVILIAN, myVote: BOB_ID },
      [BOB_ID]: { ...ALL_CIVILIAN, myVote: DAN_ID },
      [WHITE]: WHITE_HIDDEN,
      [DAN_ID]: ALL_CIVILIAN,
    },
  },
  {
    name: "result (civilian eliminated, White still hidden)",
    state: baseState({
      status: "playing",
      phase: "result",
      round: 1,
      deadline: NOW + 6_000,
      word: WORD,
      whiteId: WHITE,
      clues: [CLUE_1, CLUE_2],
      lastResult: ENGINE_RESULT_DAN,
      seats: [
        makeSeats()[0],
        makeSeats()[1],
        makeSeats()[2],
        { ...makeSeats()[3], alive: false },
      ],
      cleanupAt: null,
    }),
    shared: {
      matchId: MATCH,
      code: CODE,
      language: "en",
      status: "playing",
      phase: "result",
      round: 1,
      deadline: NOW + 6_000,
      hostId: HOST_ID,
      maxPlayers: 10,
      roster: [HOST_VIEW, BOB_VIEW, WHITE_VIEW, { ...DAN_VIEW, isAlive: false }],
      clues: EXPECTED_CLUES,
      lastResult: RESULT_DAN,
      winner: null,
    },
    viewers: {
      [HOST_ID]: ALL_CIVILIAN,
      [BOB_ID]: ALL_CIVILIAN,
      [DAN_ID]: ALL_CIVILIAN, // dead civilian still gets the word
      [WHITE]: WHITE_HIDDEN,
    },
  },
  {
    name: "guess (White caught)",
    state: baseState({
      status: "playing",
      phase: "guess",
      round: 1,
      deadline: NOW + 30_000,
      word: WORD,
      whiteId: WHITE,
      clues: [CLUE_1, CLUE_2],
      lastResult: ENGINE_RESULT_WHITE,
      seats: [
        makeSeats()[0],
        makeSeats()[1],
        { ...makeSeats()[2], alive: false },
        makeSeats()[3],
      ],
      cleanupAt: null,
    }),
    shared: {
      matchId: MATCH,
      code: CODE,
      language: "en",
      status: "playing",
      phase: "guess",
      round: 1,
      deadline: NOW + 30_000,
      hostId: HOST_ID,
      maxPlayers: 10,
      roster: [HOST_VIEW, BOB_VIEW, { ...WHITE_VIEW, isAlive: false }, DAN_VIEW],
      clues: EXPECTED_CLUES,
      lastResult: RESULT_WHITE,
      winner: null,
    },
    viewers: {
      [HOST_ID]: { ...ALL_CIVILIAN, whiteId: WHITE },
      [BOB_ID]: { ...ALL_CIVILIAN, whiteId: WHITE },
      [DAN_ID]: { ...ALL_CIVILIAN, whiteId: WHITE },
      [WHITE]: { myRole: "mr_white", word: null, whiteId: WHITE, myVote: null },
    },
  },
  {
    name: "finished (civilians win)",
    state: baseState({
      status: "finished",
      phase: null,
      round: 1,
      deadline: null,
      word: WORD,
      whiteId: WHITE,
      clues: [CLUE_1, CLUE_2],
      lastResult: ENGINE_RESULT_WHITE,
      winner: "civilians",
      endedAt: NOW,
      scoreRetryAt: NOW + 60_000,
      guessUsed: true,
      seats: [
        makeSeats()[0],
        makeSeats()[1],
        { ...makeSeats()[2], alive: false },
        makeSeats()[3],
      ],
    }),
    shared: {
      matchId: MATCH,
      code: CODE,
      language: "en",
      status: "finished",
      phase: "finished",
      round: 1,
      deadline: null,
      hostId: HOST_ID,
      maxPlayers: 10,
      roster: [HOST_VIEW, BOB_VIEW, { ...WHITE_VIEW, isAlive: false }, DAN_VIEW],
      clues: EXPECTED_CLUES,
      lastResult: RESULT_WHITE,
      winner: "civilians",
    },
    viewers: {
      [HOST_ID]: { myRole: "civilian", word: WORD, whiteId: WHITE, myVote: null },
      [BOB_ID]: { myRole: "civilian", word: WORD, whiteId: WHITE, myVote: null },
      [DAN_ID]: { myRole: "civilian", word: WORD, whiteId: WHITE, myVote: null },
      [WHITE]: { myRole: "mr_white", word: WORD, whiteId: WHITE, myVote: null },
    },
  },
];

const SNAPSHOT_KEYS = [
  "code",
  "clues",
  "deadline",
  "hostId",
  "language",
  "lastResult",
  "matchId",
  "maxPlayers",
  "myRole",
  "myVote",
  "phase",
  "roster",
  "round",
  "serverTime",
  "status",
  "type",
  "whiteId",
  "winner",
  "word",
].sort();

/* ------------------------------------------------------------------ */
/* Complete per-seat, per-phase output                                 */
/* ------------------------------------------------------------------ */

describe("private snapshots: complete output for every seat and phase", () => {
  for (const fixture of FIXTURES) {
    describe(fixture.name, () => {
      for (const seat of fixture.state.seats) {
        it(`builds the exact snapshot for ${seat.id}`, () => {
          const viewer = { seatId: seat.id, connectionId: seat.connectionId! };
          const snapshot = snapshotFor(fixture.state, viewer, NOW);
          expect(snapshot).not.toBeNull();

          const expected: Snapshot = {
            type: "snapshot",
            serverTime: NOW,
            ...fixture.shared,
            ...fixture.viewers[seat.id],
          };
          expect(snapshot).toEqual(expected);
          expect(Object.keys(snapshot!).sort()).toEqual(SNAPSHOT_KEYS);
        });
      }
    });
  }
});

/* ------------------------------------------------------------------ */
/* Secrecy markers                                                     */
/* ------------------------------------------------------------------ */

describe("secrecy markers", () => {
  const hiddenPhases = FIXTURES.filter((f) =>
    ["waiting", "writing", "voting", "result (civilian eliminated, White still hidden)"].includes(
      f.name,
    ),
  );

  it("never puts the word in White's snapshot before the end", () => {
    for (const fixture of hiddenPhases) {
      const whiteSeat = fixture.state.seats.find((s) => s.id === WHITE)!;
      const snapshot = snapshotFor(
        fixture.state,
        { seatId: WHITE, connectionId: whiteSeat.connectionId! },
        NOW,
      )!;
      const json = JSON.stringify(snapshot);
      if (fixture.name === "waiting") {
        expect(snapshot.word).toBeNull();
      } else {
        expect(snapshot.myRole).toBe("mr_white");
        expect(snapshot.word).toBeNull();
        expect(json).not.toContain(WORD);
      }
    }
  });

  it("gives civilians the word but never the White association before capture", () => {
    for (const fixture of hiddenPhases) {
      if (fixture.name === "waiting") continue;
      for (const seat of fixture.state.seats.filter((s) => s.id !== WHITE)) {
        const snapshot = snapshotFor(
          fixture.state,
          { seatId: seat.id, connectionId: seat.connectionId! },
          NOW,
        )!;
        const json = JSON.stringify(snapshot);
        expect(snapshot.word).toBe(WORD);
        expect(snapshot.whiteId).toBeNull();
        expect(json).toContain(WORD);
        expect(json).not.toContain("mr_white");
      }
    }
  });

  it("never serializes internal storage fields", () => {
    const internalKeys = [
      "abandonAt",
      "scoreRetryAt",
      "cleanupAt",
      "guessUsed",
      "candidates",
      "reason",
    ];
    for (const fixture of FIXTURES) {
      for (const seat of fixture.state.seats) {
        const snapshot = snapshotFor(
          fixture.state,
          { seatId: seat.id, connectionId: seat.connectionId! },
          NOW,
        )!;
        const json = JSON.stringify(snapshot);
        for (const key of internalKeys) {
          expect(json, `${fixture.name}/${seat.id} leaks ${key}`).not.toContain(
            `"${key}"`,
          );
        }
        // The full live ballot map is private during voting; only myVote goes out.
        if (fixture.name === "voting") {
          expect(json).not.toContain(`"ballots"`);
        }
      }
    }
  });

  it("reveals White and the word to every seat only at capture/finish", () => {
    const guess = FIXTURES.find((f) => f.name === "guess (White caught)")!;
    for (const seat of guess.state.seats) {
      const snapshot = snapshotFor(
        guess.state,
        { seatId: seat.id, connectionId: seat.connectionId! },
        NOW,
      )!;
      expect(snapshot.whiteId).toBe(WHITE);
      if (seat.id === WHITE) expect(snapshot.word).toBeNull();
      else expect(snapshot.word).toBe(WORD);
    }

    const finished = FIXTURES.find((f) => f.name.startsWith("finished"))!;
    for (const seat of finished.state.seats) {
      const snapshot = snapshotFor(
        finished.state,
        { seatId: seat.id, connectionId: seat.connectionId! },
        NOW,
      )!;
      expect(snapshot.whiteId).toBe(WHITE);
      expect(snapshot.word).toBe(WORD);
      expect(snapshot.winner).toBe("civilians");
    }
  });
});

/* ------------------------------------------------------------------ */
/* Pending, replaced and rejoined sockets                              */
/* ------------------------------------------------------------------ */

describe("socket targeting", () => {
  const writing = FIXTURES.find((f) => f.name === "writing")!;
  const voting = FIXTURES.find((f) => f.name === "voting")!;

  it("sends nothing to unknown, pending or replaced connections", () => {
    expect(
      snapshotFor(writing.state, { seatId: "nobody", connectionId: "x" }, NOW),
    ).toBeNull();
    // A pending auth socket has no seat at all.
    expect(
      snapshotFor(writing.state, { seatId: "pending-auth", connectionId: "p" }, NOW),
    ).toBeNull();

    const replaced: GameState = JSON.parse(JSON.stringify(writing.state));
    replaced.seats.find((s) => s.id === HOST_ID)!.connectionId = "conn-new";
    expect(
      snapshotFor(replaced, { seatId: HOST_ID, connectionId: "conn-host" }, NOW),
    ).toBeNull();
    const current = snapshotFor(
      replaced,
      { seatId: HOST_ID, connectionId: "conn-new" },
      NOW,
    )!;
    expect(current.roster.find((p) => p.id === HOST_ID)?.connected).toBe(true);
    expect(isCurrentViewer(replaced, { seatId: HOST_ID, connectionId: "conn-new" })).toBe(true);
    expect(isCurrentViewer(replaced, { seatId: HOST_ID, connectionId: "conn-host" })).toBe(false);
  });

  it("gives a rejoined seat its own vote and role on a fresh binding", () => {
    const rejoined: GameState = JSON.parse(JSON.stringify(voting.state));
    rejoined.seats.find((s) => s.id === HOST_ID)!.connectionId = "conn-host-r";

    expect(
      snapshotFor(rejoined, { seatId: HOST_ID, connectionId: "conn-host" }, NOW),
    ).toBeNull();
    const snapshot = snapshotFor(
      rejoined,
      { seatId: HOST_ID, connectionId: "conn-host-r" },
      NOW,
    )!;
    expect(snapshot.myVote).toBe(BOB_ID);
    expect(snapshot.myRole).toBe("civilian");
    expect(snapshot.word).toBe(WORD);
  });

  it("uses the fixed denied close code for pending auth failure", () => {
    const error = buildError("unauthorized");
    expect(error).toEqual({ type: "error", code: "unauthorized" });
    expect(CLOSE_CODE.denied).toBe(4003);
  });
});

/* ------------------------------------------------------------------ */
/* Early guesses and rejected input                                    */
/* ------------------------------------------------------------------ */

describe("early guesses from every seat", () => {
  const beforeCapture = FIXTURES.filter((f) =>
    ["waiting", "writing", "voting", "result (civilian eliminated, White still hidden)"].includes(
      f.name,
    ),
  );

  it("returns the same guess_not_allowed code for every seat before capture", () => {
    for (const fixture of beforeCapture) {
      for (const seat of fixture.state.seats) {
        const marker = `GUESS-MARKER-${fixture.name}-${seat.id}-9Z9Z`;
        const result = handleEvent(
          fixture.state,
          {
            type: "guess",
            seatId: seat.id,
            connectionId: seat.connectionId ?? "gone",
            text: marker,
            matchId: fixture.state.matchId,
            round: fixture.state.round,
            phase: currentPhase(fixture.state),
          },
          { now: NOW, rng: () => 0 },
        );
        expect(result.error, `${fixture.name}/${seat.id}`).toBe("guess_not_allowed");
        // The rejected guess is neither stored nor echoed.
        expect(JSON.stringify(result.state)).not.toContain(marker);
        expect(JSON.stringify(buildError(result.error!))).not.toContain(marker);
        expect(result.state.whiteId).toBe(fixture.state.whiteId);
        expect(result.state.word).toBe(fixture.state.word);
        expect(result.state.winner).toBeNull();
      }
    }
  });

  it("serializes rejected input as a fixed code-only frame", () => {
    const badText = "CLUE-MARKER-ECHO-55";
    const error = buildError("bad_request");
    expect(error).toEqual({ type: "error", code: "bad_request" });
    expect(JSON.stringify(error)).not.toContain(badText);

    const voteError = buildError("invalid_target");
    expect(voteError).toEqual({ type: "error", code: "invalid_target" });
  });
});

/* ------------------------------------------------------------------ */
/* Event serializers and clue logs                                     */
/* ------------------------------------------------------------------ */

describe("event serializers", () => {
  const writing = FIXTURES.find((f) => f.name === "writing")!;

  it("serializes clue, typing and stop-typing events from state", () => {
    const clueEvent = buildClueEvent(writing.state, writing.state.clues[0]);
    expect(clueEvent).toEqual({
      type: "chat_message",
      message: EXPECTED_CLUES[0],
    });

    expect(buildTypingEvent(writing.state, HOST_ID)).toEqual({
      type: "typing",
      userId: HOST_ID,
      username: "Alice Host",
    });
    expect(buildTypingEvent(writing.state, "missing")).toBeNull();
    expect(buildStopTypingEvent(BOB_ID)).toEqual({
      type: "stop_typing",
      userId: BOB_ID,
    });
  });

  it("preserves worst-case Unicode and hostile text as plain data", () => {
    const unicode = "emoji 👨‍👩‍👧 RTL שלום combining e\u0301 quotes \"' <script>x</script>";
    const state: GameState = JSON.parse(JSON.stringify(writing.state));
    state.clues = [
      { id: "u1", playerId: HOST_ID, text: unicode, at: NOW },
    ];
    const snapshot = snapshotFor(
      state,
      { seatId: BOB_ID, connectionId: "conn-bob" },
      NOW,
    )!;
    expect(snapshot.clues[0].text).toBe(unicode);

    // The complete snapshot survives the JSON round trip used by storage.
    const roundTripped = JSON.parse(JSON.stringify(snapshot)) as Snapshot;
    expect(roundTripped).toEqual(snapshot);
  });

  it("maps the full bounded clue log", () => {
    const state: GameState = JSON.parse(JSON.stringify(writing.state));
    state.clues = Array.from({ length: 200 }, (_, i) => ({
      id: `log-${i}`,
      playerId: HOST_ID,
      text: `clue ${i}`,
      at: NOW - (200 - i) * 1000,
    }));
    const snapshot = snapshotFor(
      state,
      { seatId: BOB_ID, connectionId: "conn-bob" },
      NOW,
    )!;
    expect(snapshot.clues).toHaveLength(200);
    expect(snapshot.clues[0].id).toBe("log-0");
    expect(snapshot.clues[199].id).toBe("log-199");
  });

  it("never writes synthetic clues, words, guesses or errors to logs", () => {
    const markers = {
      word: "LOG-WORD-MARKER-7Q2X",
      guess: "LOG-GUESS-MARKER-9Z9Z",
      clue: "LOG-CLUE-MARKER-55",
    };
    const runtimeConsole = (
      globalThis as unknown as {
        console: Record<
          "log" | "info" | "warn" | "error" | "debug",
          (...args: unknown[]) => void
        >;
      }
    ).console;
    const spies = (["log", "info", "warn", "error", "debug"] as const).map(
      (method) => vi.spyOn(runtimeConsole, method).mockImplementation(() => {}),
    );
    try {
      const voting: GameState = JSON.parse(
        JSON.stringify(FIXTURES.find((f) => f.name === "voting")!.state),
      );
      voting.word = markers.word;
      voting.clues = [
        { id: "log-clue", playerId: HOST_ID, text: markers.clue, at: NOW },
      ];
      for (const seat of voting.seats) {
        snapshotFor(
          voting,
          { seatId: seat.id, connectionId: seat.connectionId! },
          NOW,
        );
      }
      buildClueEvent(voting, voting.clues[0]);
      buildTypingEvent(voting, HOST_ID);
      buildStopTypingEvent(HOST_ID);
      buildError("guess_not_allowed");

      // Engine clue handling with a synthetic marker.
      const writing: GameState = JSON.parse(
        JSON.stringify(FIXTURES.find((f) => f.name === "writing")!.state),
      );
      writing.word = markers.word;
      const clueResult = handleEvent(
        writing,
        {
          type: "clue",
          seatId: HOST_ID,
          connectionId: "conn-host",
          clueId: "log-clue-2",
          text: markers.clue,
          matchId: writing.matchId,
          round: writing.round,
          phase: "writing",
        },
        { now: NOW, rng: () => 0 },
      );
      expect(clueResult.error).toBeUndefined();

      // A synthetic guess and the final reveal also stay silent.
      const guessResult = handleEvent(
        voting,
        {
          type: "guess",
          seatId: WHITE,
          connectionId: "conn-white",
          text: markers.guess,
          matchId: voting.matchId,
          round: voting.round,
          phase: "voting",
        },
        { now: NOW, rng: () => 0 },
      );
      expect(guessResult.error).toBe("guess_not_allowed");

      const finished: GameState = JSON.parse(
        JSON.stringify(FIXTURES.find((f) => f.name.startsWith("finished"))!.state),
      );
      finished.word = markers.word;
      buildGameEnd(finished);

      for (const spy of spies) {
        expect(spy).not.toHaveBeenCalled();
        for (const call of spy.mock.calls) {
          const text = JSON.stringify(call);
          expect(text).not.toContain(markers.word);
          expect(text).not.toContain(markers.guess);
          expect(text).not.toContain(markers.clue);
        }
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it("never writes the actual draw or an accepted guess to logs", () => {
    const markers = {
      guess: "LOG-ACCEPTED-GUESS-MARKER-6K4P",
    };
    const runtimeConsole = (
      globalThis as unknown as {
        console: Record<
          "log" | "info" | "warn" | "error" | "debug",
          (...args: unknown[]) => void
        >;
      }
    ).console;
    const spies = (["log", "info", "warn", "error", "debug"] as const).map(
      (method) => vi.spyOn(runtimeConsole, method).mockImplementation(() => {}),
    );
    try {
      // Start a real match so the engine draws White and the word.
      let state = createWaitingState({
        code: CODE,
        matchId: MATCH,
        language: "en",
        now: NOW,
      });
      for (const seat of makeSeats().slice(0, 3)) {
        const added = handleEvent(
          state,
          {
            type: "addSeat",
            connectionId: seat.connectionId!,
            seat: {
              id: seat.id,
              username: seat.username,
              avatarUrl: seat.avatarUrl,
            },
          },
          { now: NOW, rng: () => 0 },
        );
        expect(added.error).toBeUndefined();
        state = added.state;
      }
      const started = handleEvent(
        state,
        {
          type: "start",
          seatId: HOST_ID,
          connectionId: "conn-host",
          matchId: MATCH,
          round: 0,
          phase: "waiting",
        },
        { now: NOW + 1_000, rng: () => 0 },
      );
      expect(started.error).toBeUndefined();
      expect(started.state.whiteId).not.toBeNull();
      expect(started.state.word).not.toBeNull();
      const drawnWord = started.state.word!;

      // Accept a real guess from the caught White.
      const guessState: GameState = JSON.parse(
        JSON.stringify(FIXTURES.find((f) => f.name === "guess (White caught)")!.state),
      );
      guessState.word = markers.guess;
      const accepted = handleEvent(
        guessState,
        {
          type: "guess",
          seatId: WHITE,
          connectionId: "conn-white",
          text: markers.guess,
          matchId: guessState.matchId,
          round: guessState.round,
          phase: "guess",
        },
        { now: NOW, rng: () => 0 },
      );
      expect(accepted.error).toBeUndefined();
      expect(accepted.state.status).toBe("finished");
      expect(accepted.state.winner).toBe("mr_white");
      expect(accepted.state.guessUsed).toBe(true);

      for (const spy of spies) {
        expect(spy).not.toHaveBeenCalled();
        for (const call of spy.mock.calls) {
          const text = JSON.stringify(call);
          expect(text).not.toContain(drawnWord);
          expect(text).not.toContain(markers.guess);
        }
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});

/* ------------------------------------------------------------------ */
/* Final reveal / game_end                                             */
/* ------------------------------------------------------------------ */

describe("final reveal", () => {
  const finished = FIXTURES.find((f) => f.name.startsWith("finished"))!;

  function escapeState(): GameState {
    return baseState({
      status: "finished",
      phase: null,
      round: 1,
      deadline: null,
      word: WORD,
      whiteId: WHITE,
      clues: [CLUE_1, CLUE_2],
      lastResult: ENGINE_RESULT_ESCAPE_B,
      winner: "mr_white",
      endedAt: NOW,
      scoreRetryAt: NOW,
      seats: [
        makeSeats()[0],
        { ...makeSeats()[1], alive: false },
        makeSeats()[2],
        makeSeats()[3],
      ],
    });
  }

  it("builds the exact game_end frame once for the terminal transition", () => {
    const end = buildGameEnd(finished.state);
    expect(end).toEqual({
      type: "game_end",
      matchId: MATCH,
      winner: "civilians",
      word: WORD,
      whiteId: WHITE,
      round: 1,
      at: NOW,
      lastResult: RESULT_WHITE,
    });
    // A second build is the same pure value; the room sends it once.
    expect(buildGameEnd(finished.state)).toEqual(end);
  });

  it("includes the same outcome in every finished snapshot", () => {
    for (const seat of finished.state.seats) {
      const snapshot = snapshotFor(
        finished.state,
        { seatId: seat.id, connectionId: seat.connectionId! },
        NOW,
      )!;
      expect(snapshot.phase).toBe("finished");
      expect(snapshot.winner).toBe("civilians");
      expect(snapshot.word).toBe(WORD);
      expect(snapshot.whiteId).toBe(WHITE);
    }
  });

  it("refuses game_end before the match is finished", () => {
    const writing = FIXTURES.find((f) => f.name === "writing")!;
    expect(() => buildGameEnd(writing.state)).toThrow();
  });

  it("includes the resolved escape vote in game_end and the finished snapshot", () => {
    const escape = escapeState();
    expect(buildGameEnd(escape)).toEqual({
      type: "game_end",
      matchId: MATCH,
      winner: "mr_white",
      word: WORD,
      whiteId: WHITE,
      round: 1,
      at: NOW,
      lastResult: RESULT_ESCAPE_B,
    });
    for (const seat of escape.seats) {
      const snapshot = snapshotFor(
        escape,
        { seatId: seat.id, connectionId: seat.connectionId! },
        NOW,
      )!;
      expect(snapshot.lastResult).toEqual(RESULT_ESCAPE_B);
      expect(snapshot.lastResult?.eliminatedId).toBe(BOB_ID);
      expect(snapshot.lastResult?.captured).toBe(false);
      expect(snapshot.lastResult?.ballots).toHaveLength(3);
    }
  });

  it("plays the real three-seat escape and shows its vote in game_end and every finished snapshot", () => {
    let state = createWaitingState({
      code: CODE,
      matchId: MATCH,
      language: "en",
      now: NOW,
    });
    for (const id of ["A", "B", "C"]) {
      const added = handleEvent(
        state,
        {
          type: "addSeat",
          connectionId: `conn-${id}`,
          seat: {
            id,
            username: `Player ${id}`,
            avatarUrl: `https://avatars.example/${id}.png`,
          },
        },
        { now: NOW, rng: () => 0 },
      );
      expect(added.error).toBeUndefined();
      state = added.state;
    }

    // First draw picks White; the second picks the word. Index 2 is C.
    const draws = [0.9, 0];
    let drawIndex = 0;
    const started = handleEvent(
      state,
      {
        type: "start",
        seatId: "A",
        connectionId: "conn-A",
        matchId: MATCH,
        round: 0,
        phase: "waiting",
      },
      { now: NOW + 1_000, rng: () => draws[drawIndex++] },
    );
    expect(started.error).toBeUndefined();
    expect(started.state.whiteId).toBe("C");
    state = started.state;

    const voting = handleEvent(
      state,
      {
        type: "startVote",
        seatId: "A",
        connectionId: "conn-A",
        matchId: MATCH,
        round: 1,
        phase: "writing",
      },
      { now: NOW + 2_000, rng: () => 0 },
    );
    expect(voting.error).toBeUndefined();
    state = voting.state;

    const voteA = handleEvent(
      state,
      {
        type: "vote",
        seatId: "A",
        connectionId: "conn-A",
        targetId: "B",
        matchId: MATCH,
        round: 1,
        phase: "voting",
      },
      { now: NOW + 3_000, rng: () => 0 },
    );
    expect(voteA.error).toBeUndefined();
    state = voteA.state;

    const voteC = handleEvent(
      state,
      {
        type: "vote",
        seatId: "C",
        connectionId: "conn-C",
        targetId: "B",
        matchId: MATCH,
        round: 1,
        phase: "voting",
      },
      { now: NOW + 4_000, rng: () => 0 },
    );
    expect(voteC.error).toBeUndefined();
    state = voteC.state;

    const voteB = handleEvent(
      state,
      {
        type: "vote",
        seatId: "B",
        connectionId: "conn-B",
        targetId: "C",
        matchId: MATCH,
        round: 1,
        phase: "voting",
      },
      { now: NOW + 5_000, rng: () => 0 },
    );
    expect(voteB.error).toBeUndefined();
    expect(voteB.becameFinished).toBe(true);
    state = voteB.state;

    expect(state.status).toBe("finished");
    expect(state.winner).toBe("mr_white");
    expect(state.whiteId).toBe("C");
    expect(state.phase).toBeNull();
    expect(state.lastResult?.eliminatedId).toBe("B");
    expect(state.lastResult?.captured).toBe(false);

    const expectedResult: VoteResultView = {
      round: 1,
      eliminatedId: "B",
      captured: false,
      ballots: [
        { voterId: "A", targetId: "B" },
        { voterId: "C", targetId: "B" },
        { voterId: "B", targetId: "C" },
      ],
    };

    expect(buildGameEnd(state)).toEqual({
      type: "game_end",
      matchId: MATCH,
      winner: "mr_white",
      word: state.word,
      whiteId: "C",
      round: 1,
      at: NOW + 5_000,
      lastResult: expectedResult,
    });

    for (const id of ["A", "B", "C"]) {
      const snapshot = snapshotFor(
        state,
        { seatId: id, connectionId: `conn-${id}` },
        NOW + 6_000,
      );
      expect(snapshot).not.toBeNull();
      expect(snapshot!.phase).toBe("finished");
      expect(snapshot!.status).toBe("finished");
      expect(snapshot!.winner).toBe("mr_white");
      expect(snapshot!.word).toBe(state.word);
      expect(snapshot!.whiteId).toBe("C");
      expect(snapshot!.lastResult).toEqual(expectedResult);
      expect(snapshot!.lastResult?.eliminatedId).toBe("B");
      expect(snapshot!.lastResult?.captured).toBe(false);
      expect(snapshot!.lastResult?.ballots).toHaveLength(3);
    }
  });
});
