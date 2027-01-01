#!/usr/bin/env node
/**
 * Local-only Mr. White bots.
 *
 *   node scripts/bots.mjs CODE 3   # join a human's room with three bots
 *   node scripts/bots.mjs --host 4 # create and finish a four-bot match
 *
 * The script uses only bounded local `dev:botN` tokens against loopback.
 * It never accepts a remote origin or a real GitHub token.
 */

const DEFAULT_ORIGIN = "http://127.0.0.1:8788";
const ORIGIN = process.env.MRWHITE_LOCAL_URL ?? DEFAULT_ORIGIN;
const HTTP_ORIGIN = new URL(ORIGIN);
if (HTTP_ORIGIN.protocol !== "http:" || HTTP_ORIGIN.hostname !== "127.0.0.1") {
  throw new Error("bots.mjs may only target http://127.0.0.1:<port>");
}
const WS_ORIGIN = ORIGIN.replace(/^http:/, "ws:");
const ROOM_CODE_PATTERN = /^[A-HJ-NP-Z2-9]{6}$/;
const HOST_MATCH_TIMEOUT_MS = 120_000;
const HUMAN_MATCH_TIMEOUT_MS = 30 * 60_000;
const SCORE_TIMEOUT_MS = 30_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function usage() {
  return [
    "Usage:",
    "  node scripts/bots.mjs CODE [count]",
    "  node scripts/bots.mjs --host <3-10>",
  ].join("\n");
}

function parseArgs(argv) {
  if (argv[0] === "--host") {
    const count = Number(argv[1]);
    if (!Number.isInteger(count) || count < 3 || count > 10) {
      throw new Error("--host requires an integer from 3 to 10");
    }
    return { mode: "host", count, code: null };
  }

  const code = (argv[0] ?? "").toUpperCase();
  if (!ROOM_CODE_PATTERN.test(code)) {
    throw new Error(`Invalid room code. ${usage()}`);
  }
  const count = argv[1] === undefined ? 3 : Number(argv[1]);
  if (!Number.isInteger(count) || count < 1 || count > 10) {
    throw new Error("Bot count must be an integer from 1 to 10");
  }
  return { mode: "join", code, count };
}

async function api(path, token, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const headers = { ...(options.headers ?? {}) };
    if (token) headers.Authorization = `Bearer ${token}`;
    const response = await fetch(new URL(path, ORIGIN), {
      ...options,
      headers,
      signal: controller.signal,
    });
    const text = await response.text();
    let body = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
    if (!response.ok) {
      const code =
        body && typeof body === "object" && "error" in body
          ? String(body.error)
          : `HTTP ${response.status}`;
      throw new Error(`${path} failed: ${code}`);
    }
    return body;
  } finally {
    clearTimeout(timer);
  }
}

async function getScoreboardStats() {
  return await api("/local/scoreboard", null);
}

function createBot(index, { hostActions, expectedCount }) {
  const number = index + 1;
  return {
    index,
    number,
    token: `dev:bot${number}`,
    id: `local-bot${number}`,
    name: `bot${number}`,
    hostActions,
    expectedCount,
    ws: null,
    snapshot: null,
    ended: null,
    close: null,
    messages: [],
    actionKeys: new Set(),
  };
}

function send(bot, message) {
  if (!bot.ws || bot.ws.readyState !== WebSocket.OPEN) return false;
  bot.ws.send(JSON.stringify(message));
  return true;
}

function stamp(snapshot) {
  return {
    matchId: snapshot.matchId,
    round: snapshot.round,
    phase: snapshot.phase,
  };
}

function maybeAct(bot) {
  const snapshot = bot.snapshot;
  if (!snapshot || bot.ended || bot.close) return;

  if (snapshot.status === "waiting" && snapshot.phase === "waiting") {
    const startKey = `start:${snapshot.code}`;
    if (
      bot.hostActions &&
      snapshot.roster.length >= bot.expectedCount &&
      !bot.actionKeys.has(startKey)
    ) {
      bot.actionKeys.add(startKey);
      send(bot, { type: "start_game", ...stamp(snapshot) });
    }
    return;
  }

  if (snapshot.status !== "playing") return;

  if (snapshot.phase === "writing") {
    const clueKey = `clue:${snapshot.matchId}:${snapshot.round}`;
    if (!bot.actionKeys.has(clueKey)) {
      bot.actionKeys.add(clueKey);
      send(bot, {
        type: "chat",
        ...stamp(snapshot),
        message: `bot clue ${snapshot.round} ${bot.number}`,
      });
    }

    const startVoteKey = `start_vote:${snapshot.matchId}:${snapshot.round}`;
    if (bot.hostActions && !bot.actionKeys.has(startVoteKey)) {
      bot.actionKeys.add(startVoteKey);
      const round = snapshot.round;
      const matchId = snapshot.matchId;
      setTimeout(() => {
        const current = bot.snapshot;
        if (
          current &&
          current.status === "playing" &&
          current.phase === "writing" &&
          current.matchId === matchId &&
          current.round === round
        ) {
          send(bot, { type: "start_vote", ...stamp(current) });
        }
      }, 700);
    }
    return;
  }

  if (snapshot.phase === "voting") {
    const voteKey = `vote:${snapshot.matchId}:${snapshot.round}`;
    if (bot.actionKeys.has(voteKey) || snapshot.myVote !== null) return;
    const me = snapshot.roster.find((player) => player.id === bot.id);
    if (!me || !me.isAlive) return;
    const target = snapshot.roster.find(
      (player) => player.isAlive && player.id !== bot.id,
    );
    if (!target) return;
    bot.actionKeys.add(voteKey);
    send(bot, {
      type: "vote",
      ...stamp(snapshot),
      targetId: target.id,
    });
    return;
  }

  if (snapshot.phase === "guess") {
    const guessKey = `guess:${snapshot.matchId}:${snapshot.round}`;
    if (bot.actionKeys.has(guessKey) || snapshot.myRole !== "mr_white") return;
    bot.actionKeys.add(guessKey);
    send(bot, {
      type: "guess_word",
      ...stamp(snapshot),
      word: `definitely-wrong-${snapshot.matchId.slice(0, 8)}-${bot.number}`,
    });
  }
}

function connectBot(bot, code) {
  return new Promise((resolve, reject) => {
    const url = `${WS_ORIGIN}/v1/rooms/${code}/ws?v=1`;
    const ws = new WebSocket(url);
    bot.ws = ws;
    let settled = false;

    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const succeed = () => {
      if (settled) return;
      settled = true;
      resolve();
    };

    ws.addEventListener("open", () => {
      send(bot, { type: "auth", token: bot.token });
    });
    ws.addEventListener("message", (event) => {
      let message;
      try {
        message = JSON.parse(String(event.data));
      } catch {
        return;
      }
      bot.messages.push(message);
      if (message.type === "snapshot") {
        bot.snapshot = message;
        maybeAct(bot);
        succeed();
      } else if (message.type === "game_end") {
        bot.ended = message;
        maybeAct(bot);
        succeed();
      } else if (message.type === "error") {
        // Fixed error codes only; never print the frame or token.
        bot.lastError = message.code;
      }
    });
    ws.addEventListener("close", (event) => {
      bot.close = { code: event.code, reason: event.reason };
      if (!bot.ended) {
        fail(
          new Error(
            `${bot.name} closed before entering the room (${event.code}${
              bot.lastError ? `, ${bot.lastError}` : ""
            })`,
          ),
        );
      }
    });
    ws.addEventListener("error", () => {
      fail(new Error(`${bot.name} WebSocket error`));
    });
  });
}

async function connectBots(bots, code) {
  // The creator reservation requires the first authenticated seat before
  // other players are admitted. Connect sequentially for deterministic setup.
  for (const bot of bots) {
    await connectBot(bot, code);
  }
}

async function waitForEnds(bots, timeoutMs, code) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (bots.every((bot) => bot.ended)) return;
    const gone = bots.find((bot) => bot.close && !bot.ended);
    if (gone) {
      throw new Error(
        `${gone.name} left ${code} with close ${gone.close.code}${
          gone.lastError ? ` and error ${gone.lastError}` : ""
        }`,
      );
    }
    await sleep(100);
  }
  const ended = bots.filter((bot) => bot.ended).length;
  throw new Error(`Timed out waiting for game_end (${ended}/${bots.length})`);
}

function assertOneOutcomePerClient(bots) {
  const matchIds = new Set();
  for (const bot of bots) {
    const ends = bot.messages.filter((message) => message.type === "game_end");
    if (ends.length !== 1) {
      throw new Error(`${bot.name} received ${ends.length} game_end messages`);
    }
    if (!bot.ended || bot.ended !== ends[0]) {
      throw new Error(`${bot.name} has an inconsistent terminal message`);
    }
    matchIds.add(bot.ended.matchId);
  }
  if (matchIds.size !== 1) {
    throw new Error(`Bots saw ${matchIds.size} match IDs, expected one`);
  }
  return bots[0].ended;
}

async function waitForScoreboard(matchId, bots, before) {
  const beforeGames = new Map(
    before.players.map((player) => [
      player.github_id,
      Number(player.games_played),
    ]),
  );
  const deadline = Date.now() + SCORE_TIMEOUT_MS;
  let stats = null;
  while (Date.now() < deadline) {
    stats = await getScoreboardStats();
    const matchRows = stats.matches.filter((row) => row.id === matchId);
    const gamesOk = bots.every((bot) => {
      const player = stats.players.find((row) => row.github_id === bot.id);
      const beforeGamesForBot = beforeGames.get(bot.id) ?? 0;
      return (
        player &&
        Number(player.games_played) - beforeGamesForBot === 1
      );
    });
    if (matchRows.length === 1 && gamesOk) return stats;
    await sleep(200);
  }
  throw new Error(
    `Scoreboard did not show one match row and +1 game for every seat${
      stats ? `; matches=${stats.matches.length}` : ""
    }`,
  );
}

async function closeBots(bots) {
  for (const bot of bots) {
    try {
      bot.ws?.close(1000, "bots done");
    } catch {
      // Already closed.
    }
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  let code = options.code;
  let bots;
  let beforeStats = null;

  if (options.mode === "host") {
    beforeStats = await getScoreboardStats();
    const creatorToken = "dev:bot1";
    const created = await api("/v1/rooms", creatorToken, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ lang: "en" }),
    });
    code = created.code;
    if (!ROOM_CODE_PATTERN.test(code)) {
      throw new Error(`Server returned invalid room code ${String(code)}`);
    }
    bots = Array.from({ length: options.count }, (_unused, index) =>
      createBot(index, { hostActions: true, expectedCount: options.count }),
    );
    console.log(`Hosting ${options.count} bots in room ${code}`);
  } else {
    bots = Array.from({ length: options.count }, (_unused, index) =>
      createBot(index, { hostActions: false, expectedCount: options.count }),
    );
    console.log(`Joining room ${code} with ${options.count} bots`);
  }

  try {
    await connectBots(bots, code);
    if (options.mode === "join") {
      console.log("Bots are in the room. Start the game from the human client.");
    }
    await waitForEnds(
      bots,
      options.mode === "host"
        ? HOST_MATCH_TIMEOUT_MS
        : HUMAN_MATCH_TIMEOUT_MS,
      code,
    );
    const outcome = assertOneOutcomePerClient(bots);
    console.log(
      `Outcome: ${outcome.winner} win, White ${outcome.whiteId}, word ${outcome.word}, round ${outcome.round}`,
    );

    if (options.mode === "host") {
      const after = await waitForScoreboard(outcome.matchId, bots, beforeStats);
      const matchDelta = after.matches.length - beforeStats.matches.length;
      if (matchDelta !== 1) {
        throw new Error(`Expected one new match row, got ${matchDelta}`);
      }
      console.log(
        `Scoreboard: one new match row (${outcome.matchId}) and games_played +1 for each of ${bots.length} seats.`,
      );
    } else {
      console.log("Human-room bots finished.");
    }
  } finally {
    await closeBots(bots);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
