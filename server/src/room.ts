import { DurableObject } from "cloudflare:workers";
import {
  CLOSE_CODE,
  type ErrorCode,
  type Language,
  type ServerMessage,
  type SnapshotPhase,
  type UserDTO,
} from "../../shared/protocol";
import {
  AuthError,
  isTokenCandidate,
  type TokenCandidate,
  type TokenVerifier,
} from "./auth";
import {
  createWaitingState,
  FINISHED_TTL_MS,
  handleEvent,
  tick,
  type GameEvent,
  type GameState,
  type Rng,
  type StepResult,
} from "./game/engine";
import {
  buildClueEvent,
  buildError,
  buildGameEnd,
  buildStopTypingEvent,
  buildTypingEvent,
  snapshotFor,
} from "./game/views";
import type { RecordMatchPayload } from "./scoreboard";

export interface RoomRecord {
  game: GameState;
  /** Creator reservation until the first admission. */
  creatorId: string | null;
}

export const STATE_KEY = "state";
export const AUTH_TIMEOUT_MS = 10_000;
export const SCORE_RETRY_MS = 60_000;
export const MAX_FRAME_BYTES = 4096;
export const RATE_LIMIT_FRAMES = 20;
export const RATE_WINDOW_MS = 5000;
const RETRYABLE_CLOSE_CODE = 1013;
const REPLACED_CLOSE_CODE = CLOSE_CODE.replaced;
const SCOREBOARD_NAME = "global";

export interface SocketAttachment {
  connectionId: string;
  matchId: string;
  /** Pending authentication deadline while the socket is not verified. */
  authDue: number | null;
  /** Verified user id, or null before authentication. */
  userId: string | null;
  /** True while the single auth attempt is awaiting verification. */
  pending: boolean;
  /** A socket may make only one auth attempt. */
  attempted: boolean;
  /** True once the socket is expired, denied, detached or superseded. */
  expired: boolean;
  rateStart: number;
  rateCount: number;
}

export interface CreateRoomInput {
  code: string;
  creator: UserDTO;
  language: Language;
}

export interface RoomOptions {
  rng?: Rng;
  now?: () => number;
  /**
   * Token precheck before the injected verifier runs. Production keeps the
   * strict default that refuses every `dev:` token. The separate local entry
   * supplies the only override for bounded fake users.
   */
  acceptToken?: TokenCandidate;
}

interface HouseResult {
  record: RoomRecord | null;
  expired: WebSocket[];
  changed: boolean;
  stateChanged: boolean;
  becameFinished: boolean;
  deleted: boolean;
}

interface SeatSocket {
  ws: WebSocket;
  att: SocketAttachment;
  seatId: string;
  connectionId: string;
}

interface ActionStamp {
  matchId: string;
  round: number;
  phase: SnapshotPhase;
}

const VALID_PHASES: ReadonlySet<string> = new Set([
  "waiting",
  "writing",
  "voting",
  "result",
  "guess",
  "finished",
]);

function secureRng(): number {
  const buffer = new Uint32Array(1);
  crypto.getRandomValues(buffer);
  return buffer[0] / 0x100000000;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseFrame(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseStamp(frame: Record<string, unknown>): ActionStamp | null {
  const matchId = frame.matchId;
  const round = frame.round;
  const phase = frame.phase;
  if (
    typeof matchId !== "string" ||
    matchId.length === 0 ||
    matchId.length > 128
  ) {
    return null;
  }
  if (
    typeof round !== "number" ||
    !Number.isInteger(round) ||
    round < 0 ||
    round > 1_000_000
  ) {
    return null;
  }
  if (typeof phase !== "string" || !VALID_PHASES.has(phase)) return null;
  return { matchId, round, phase: phase as SnapshotPhase };
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

function closeSocket(ws: WebSocket, code: number, reason: string): void {
  if (ws.readyState !== 1) return;
  try {
    ws.close(code, reason);
  } catch {
    // The socket may already be closing.
  }
}

function validCloseCode(code: number): boolean {
  return code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code);
}

/** Publicly visible state signature; used to decide if a snapshot is due. */
function viewSignature(game: GameState): string {
  const result = game.lastResult;
  return JSON.stringify({
    status: game.status,
    phase: game.phase,
    round: game.round,
    deadline: game.deadline,
    hostId: game.hostId,
    winner: game.winner,
    whiteId: game.whiteId,
    lastResult: result
      ? [
          result.round,
          result.eliminatedId,
          result.captured,
          result.reason,
          result.ballots.length,
        ]
      : null,
    seats: game.seats.map((seat) => [
      seat.id,
      seat.username,
      seat.avatarUrl,
      seat.alive,
      seat.left,
      seat.connectionId,
    ]),
  });
}

function buildScorePayload(game: GameState): RecordMatchPayload {
  if (
    game.status !== "finished" ||
    game.winner === null ||
    game.whiteId === null
  ) {
    throw new Error("finished match is missing its result");
  }
  return {
    matchId: game.matchId,
    winner: game.winner,
    players: game.seats.map((seat) => ({
      id: seat.id,
      username: seat.username,
      avatarUrl: seat.avatarUrl,
      role: seat.id === game.whiteId ? ("mr_white" as const) : ("civilian" as const),
    })),
  };
}

export function createRoomClass(verifier: TokenVerifier, options: RoomOptions = {}) {
  const rng = options.rng ?? secureRng;
  const clock = options.now ?? (() => Date.now());
  const acceptToken = options.acceptToken ?? isTokenCandidate;

  return class Room extends DurableObject<Env> {
    private deleting = false;

    constructor(ctx: DurableObjectState, env: Env) {
      super(ctx, env);
    }

    private readRecord(): RoomRecord | undefined {
      return this.ctx.storage.kv.get<RoomRecord>(STATE_KEY);
    }

    private attachment(ws: WebSocket): SocketAttachment | null {
      try {
        const value = ws.deserializeAttachment() as unknown;
        return isRecord(value) ? (value as unknown as SocketAttachment) : null;
      } catch {
        return null;
      }
    }

    private saveAttachment(ws: WebSocket, att: SocketAttachment): void {
      try {
        ws.serializeAttachment(att);
      } catch {
        // Closed sockets lose their attachment.
      }
    }

    private sockets(): Array<{ ws: WebSocket; att: SocketAttachment }> {
      const result: Array<{ ws: WebSocket; att: SocketAttachment }> = [];
      for (const ws of this.ctx.getWebSockets()) {
        const att = this.attachment(ws);
        if (att) result.push({ ws, att });
      }
      return result;
    }

    /** Invalidate and collect every pending socket whose auth deadline passed. */
    private expireSockets(now: number): WebSocket[] {
      const expired: WebSocket[] = [];
      for (const { ws, att } of this.sockets()) {
        if (att.authDue !== null && att.authDue <= now && att.userId === null) {
          att.authDue = null;
          att.pending = false;
          att.expired = true;
          this.saveAttachment(ws, att);
          expired.push(ws);
        }
      }
      return expired;
    }

    private shouldDelete(game: GameState, now: number): boolean {
      if (game.cleanupAt === null || now < game.cleanupAt) return false;
      if (game.status === "waiting") return game.seats.length === 0;
      if (game.status === "finished") {
        return (
          game.scoreRetryAt === null &&
          !game.seats.some((seat) => seat.connectionId !== null)
        );
      }
      return false;
    }

    private async deleteRoom(): Promise<void> {
      if (this.deleting) return;
      this.deleting = true;
      try {
        for (const ws of this.ctx.getWebSockets()) {
          const att = this.attachment(ws);
          if (att) {
            att.authDue = null;
            att.pending = false;
            att.expired = true;
            att.userId = null;
            this.saveAttachment(ws, att);
          }
          closeSocket(ws, CLOSE_CODE.gone, "gone");
        }
        await this.ctx.storage.deleteAll();
      } finally {
        this.deleting = false;
      }
    }

    /**
     * Choose the earliest active deadline across pending sockets and the
     * stored room state. Cleanup for a finished room stays inactive until its
     * result has been acknowledged by the Scoreboard.
     */
    private nextAlarm(record: RoomRecord, _now: number): number | null {
      const candidates: number[] = [];
      for (const { ws, att } of this.sockets()) {
        if (ws.readyState !== 1) continue;
        if (!att.expired && att.userId === null && att.authDue !== null) {
          candidates.push(att.authDue);
        }
      }
      const game = record.game;
      if (game.status === "waiting") {
        if (game.seats.length === 0 && game.cleanupAt !== null) {
          candidates.push(game.cleanupAt);
        }
      } else if (game.status === "playing") {
        if (game.abandonAt !== null) candidates.push(game.abandonAt);
        else if (game.deadline !== null) candidates.push(game.deadline);
      } else if (game.status === "finished") {
        if (game.scoreRetryAt !== null) candidates.push(game.scoreRetryAt);
        else if (game.cleanupAt !== null) candidates.push(game.cleanupAt);
      }
      if (candidates.length === 0) return null;
      return Math.min(...candidates);
    }

    /**
     * Persist the state, then set or clear the one alarm in the same turn.
     * No await happens between the state write and the alarm call.
     */
    private async persist(record: RoomRecord, now: number): Promise<void> {
      const alarmAt = this.nextAlarm(record, now);
      this.ctx.storage.kv.put(STATE_KEY, record);
      const alarmWork =
        alarmAt === null
          ? this.ctx.storage.deleteAlarm()
          : this.ctx.storage.setAlarm(alarmAt);
      await Promise.all([alarmWork, this.ctx.storage.sync()]);
    }

    /**
     * Run every due check: expire pending sockets, reconcile missing sockets
     * with one disconnect each, tick once, and delete expired empty rooms.
     */
    private async housekeeping(
      record: RoomRecord,
      now: number,
    ): Promise<HouseResult> {
      const before = viewSignature(record.game);
      const beforeRecord = JSON.stringify(record);
      const expired = this.expireSockets(now);

      const liveConnections = new Set<string>();
      for (const { ws, att } of this.sockets()) {
        if (ws.readyState !== 1) continue;
        if (
          !att.expired &&
          att.authDue === null &&
          att.userId !== null &&
          att.matchId === record.game.matchId
        ) {
          liveConnections.add(att.connectionId);
        }
      }

      let game = record.game;
      const missing = game.seats.filter(
        (seat) =>
          seat.connectionId !== null && !liveConnections.has(seat.connectionId),
      );
      for (const seat of missing) {
        const connectionId = seat.connectionId;
        if (connectionId === null) continue;
        const step = handleEvent(
          game,
          { type: "disconnect", seatId: seat.id, connectionId },
          { now, rng },
        );
        game = step.state;
      }

      const tickStep: StepResult = tick(game, now, rng);
      game = tickStep.state;
      record.game = game;
      const changed = viewSignature(game) !== before;
      const stateChanged = JSON.stringify(record) !== beforeRecord;
      const becameFinished = tickStep.becameFinished === true;

      if (tickStep.abandoned) {
        await this.deleteRoom();
        return {
          record: null,
          expired,
          changed: false,
          stateChanged: false,
          becameFinished: false,
          deleted: true,
        };
      }
      if (this.shouldDelete(game, now)) {
        await this.deleteRoom();
        return {
          record: null,
          expired,
          changed: false,
          stateChanged: false,
          becameFinished: false,
          deleted: true,
        };
      }
      return {
        record,
        expired,
        changed,
        stateChanged,
        becameFinished,
        deleted: false,
      };
    }

    private closeExpired(expired: WebSocket[]): void {
      for (const ws of expired) closeSocket(ws, CLOSE_CODE.denied, "denied");
    }

    /** Every socket currently bound to a seat for the current match. */
    private currentSeatSockets(record: RoomRecord): SeatSocket[] {
      const game = record.game;
      const result: SeatSocket[] = [];
      for (const { ws, att } of this.sockets()) {
        if (ws.readyState !== 1) continue;
        if (att.expired || att.authDue !== null || att.userId === null) continue;
        if (att.matchId !== game.matchId) continue;
        const seat = game.seats.find((candidate) => candidate.id === att.userId);
        if (!seat || seat.connectionId !== att.connectionId) continue;
        result.push({
          ws,
          att,
          seatId: seat.id,
          connectionId: att.connectionId,
        });
      }
      return result;
    }

    private send(ws: WebSocket, message: ServerMessage): boolean {
      if (ws.readyState !== 1) return false;
      try {
        ws.send(JSON.stringify(message));
        return true;
      } catch {
        const att = this.attachment(ws);
        if (att) {
          att.authDue = null;
          att.pending = false;
          att.expired = true;
          this.saveAttachment(ws, att);
        }
        return false;
      }
    }

    private async reconcileFailedSockets(failed: WebSocket[]): Promise<void> {
      if (failed.length === 0) return;
      for (const ws of failed) {
        const att = this.attachment(ws);
        if (att) {
          att.authDue = null;
          att.pending = false;
          att.expired = true;
          this.saveAttachment(ws, att);
        }
        // A failed outbound send means this socket is no longer usable. Close
        // it even if its room state has already disappeared.
        closeSocket(ws, 1011, "error");
      }
      const current = this.readRecord();
      if (!current) return;
      const now = clock();
      const hk = await this.housekeeping(current, now);
      if (!hk.record) return;
      await this.persist(hk.record, now);
      this.closeExpired(hk.expired);
      await this.deliverStateChanges(hk, hk.record, now);
    }

    private async deliverSnapshots(record: RoomRecord, now: number): Promise<void> {
      const failed: WebSocket[] = [];
      for (const target of this.currentSeatSockets(record)) {
        const snapshot = snapshotFor(
          record.game,
          { seatId: target.seatId, connectionId: target.connectionId },
          now,
        );
        if (!snapshot) continue;
        if (!this.send(target.ws, snapshot)) failed.push(target.ws);
      }
      if (failed.length > 0) await this.reconcileFailedSockets(failed);
    }

    private async deliverSnapshotToSeat(
      record: RoomRecord,
      ws: WebSocket,
      att: SocketAttachment,
      now: number,
    ): Promise<void> {
      if (att.userId === null) return;
      const snapshot = snapshotFor(
        record.game,
        { seatId: att.userId, connectionId: att.connectionId },
        now,
      );
      if (!snapshot) return;
      if (!this.send(ws, snapshot)) {
        await this.reconcileFailedSockets([ws]);
      }
    }

    private async deliverGameEnd(record: RoomRecord, _now: number): Promise<void> {
      if (
        record.game.status !== "finished" ||
        record.game.winner === null ||
        record.game.word === null ||
        record.game.whiteId === null ||
        record.game.lastResult === null
      ) {
        return;
      }
      let message;
      try {
        message = buildGameEnd(record.game);
      } catch {
        return;
      }
      const failed: WebSocket[] = [];
      for (const target of this.currentSeatSockets(record)) {
        if (!this.send(target.ws, message)) failed.push(target.ws);
      }
      if (failed.length > 0) await this.reconcileFailedSockets(failed);
    }

    private async deliverStateChanges(
      hk: HouseResult,
      record: RoomRecord,
      now: number,
    ): Promise<void> {
      if (hk.becameFinished) {
        await this.deliverGameEnd(record, now);
      } else if (hk.changed) {
        await this.deliverSnapshots(record, now);
      }
    }

    private async broadcastClue(
      record: RoomRecord,
      clueId: string,
      now: number,
    ): Promise<void> {
      const clue = record.game.clues.find((item) => item.id === clueId);
      if (!clue) return;
      const message = buildClueEvent(record.game, clue);
      const failed: WebSocket[] = [];
      for (const target of this.currentSeatSockets(record)) {
        if (!this.send(target.ws, message)) failed.push(target.ws);
      }
      if (failed.length > 0) await this.reconcileFailedSockets(failed);
    }

    private async broadcastTyping(
      record: RoomRecord,
      seatId: string,
      active: boolean,
    ): Promise<void> {
      const message = active
        ? buildTypingEvent(record.game, seatId)
        : buildStopTypingEvent(seatId);
      if (!message) return;
      const failed: WebSocket[] = [];
      for (const target of this.currentSeatSockets(record)) {
        if (!this.send(target.ws, message)) failed.push(target.ws);
      }
      if (failed.length > 0) await this.reconcileFailedSockets(failed);
    }

    private async sendError(ws: WebSocket, code: ErrorCode): Promise<void> {
      if (this.send(ws, buildError(code))) return;
      await this.reconcileFailedSockets([ws]);
    }

    private deny(ws: WebSocket, code: ErrorCode, closeCode: number): void {
      this.send(ws, buildError(code));
      closeSocket(ws, closeCode, code === "unauthorized" ? "denied" : "closed");
    }

    private async denyWithHousekeeping(
      ws: WebSocket,
      att: SocketAttachment | null,
      now: number,
      errorCode: ErrorCode,
      closeCode: number,
    ): Promise<void> {
      const record = this.readRecord();
      if (!record) {
        closeSocket(ws, CLOSE_CODE.gone, "gone");
        return;
      }
      if (att) {
        att.authDue = null;
        att.pending = false;
        att.expired = true;
        this.saveAttachment(ws, att);
      }
      const result = await this.housekeeping(record, now);
      if (!result.record) return;
      await this.persist(result.record, now);
      this.closeExpired(result.expired);
      await this.deliverStateChanges(result, result.record, now);
      this.deny(ws, errorCode, closeCode);
    }

    async create(input: CreateRoomInput): Promise<{ created: boolean }> {
      if (this.readRecord()) return { created: false };

      const now = clock();
      const game = createWaitingState({
        code: input.code,
        matchId: crypto.randomUUID(),
        language: input.language,
        now,
      });
      const record: RoomRecord = {
        game,
        creatorId: input.creator.id,
      };
      await this.persist(record, now);
      return { created: true };
    }

    async fetch(request: Request): Promise<Response> {
      if (this.deleting) return new Response(null, { status: 404 });
      let record = this.readRecord();
      if (!record) {
        return new Response(null, { status: 404 });
      }
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return new Response(null, { status: 400 });
      }

      const now = clock();
      const result = await this.housekeeping(record, now);
      if (!result.record) {
        return new Response(null, { status: 404 });
      }
      record = result.record;

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      const att: SocketAttachment = {
        connectionId: crypto.randomUUID(),
        matchId: record.game.matchId,
        authDue: now + AUTH_TIMEOUT_MS,
        userId: null,
        pending: false,
        attempted: false,
        expired: false,
        rateStart: now,
        rateCount: 0,
      };
      this.ctx.acceptWebSocket(server);
      this.saveAttachment(server, att);
      await this.persist(record, now);
      this.closeExpired(result.expired);
      await this.deliverStateChanges(result, record, now);
      return new Response(null, { status: 101, webSocket: client });
    }

    async webSocketMessage(
      ws: WebSocket,
      message: string | ArrayBuffer,
    ): Promise<void> {
      if (this.deleting) return;
      const initial = this.attachment(ws);
      if (!initial || ws.readyState !== 1) return;

      const now = clock();
      if (now - initial.rateStart >= RATE_WINDOW_MS) {
        initial.rateStart = now;
        initial.rateCount = 1;
      } else {
        initial.rateCount += 1;
      }
      const flooded = initial.rateCount > RATE_LIMIT_FRAMES;
      this.saveAttachment(ws, initial);
      if (flooded) {
        await this.denyWithHousekeeping(
          ws,
          initial,
          now,
          "flooded",
          CLOSE_CODE.flood,
        );
        return;
      }

      let record = this.readRecord();
      if (!record) {
        closeSocket(ws, CLOSE_CODE.gone, "gone");
        return;
      }
      const hk = await this.housekeeping(record, now);
      if (!hk.record) return;
      // Transient frames must not write. Persist housekeeping only when it
      // changed durable state or invalidated an attachment/alarm candidate.
      if (hk.stateChanged || hk.expired.length > 0) {
        await this.persist(hk.record, now);
      }
      this.closeExpired(hk.expired);
      await this.deliverStateChanges(hk, hk.record, now);

      const fresh = this.readRecord();
      if (!fresh) {
        closeSocket(ws, CLOSE_CODE.gone, "gone");
        return;
      }
      record = fresh;

      const att = this.attachment(ws);
      if (!att || ws.readyState !== 1 || att.expired) return;

      if (typeof message !== "string") {
        await this.sendError(ws, "bad_request");
        return;
      }
      if (byteLength(message) > MAX_FRAME_BYTES) {
        await this.sendError(ws, "bad_request");
        return;
      }
      const frame = parseFrame(message);
      if (att.userId === null) {
        await this.handleUnauthenticated(ws, att, frame, now);
        return;
      }

      // Stale socket: its attachment no longer matches the current binding.
      const boundSeat = record.game.seats.find(
        (seat) => seat.id === att.userId,
      );
      if (
        att.matchId !== record.game.matchId ||
        att.authDue !== null ||
        !boundSeat ||
        boundSeat.connectionId !== att.connectionId
      ) {
        return;
      }
      if (!frame) {
        await this.sendError(ws, "bad_request");
        return;
      }
      await this.handleAuthenticated(ws, att, frame, record, clock());
    }

    private async handleUnauthenticated(
      ws: WebSocket,
      att: SocketAttachment,
      frame: Record<string, unknown> | null,
      now: number,
    ): Promise<void> {
      if (!frame || frame.type !== "auth") {
        await this.denyWithHousekeeping(
          ws,
          att,
          now,
          frame ? "unauthorized" : "bad_request",
          CLOSE_CODE.denied,
        );
        return;
      }
      if (att.attempted || att.pending) {
        await this.denyWithHousekeeping(
          ws,
          att,
          now,
          "unauthorized",
          CLOSE_CODE.denied,
        );
        return;
      }
      const token = frame.token;
      if (!acceptToken(token)) {
        await this.denyWithHousekeeping(
          ws,
          att,
          now,
          "unauthorized",
          CLOSE_CODE.denied,
        );
        return;
      }

      const connectionId = att.connectionId;
      const matchId = att.matchId;
      att.attempted = true;
      att.pending = true;
      this.saveAttachment(ws, att);

      let user: UserDTO | null = null;
      let failure: "denied" | "retryable" | null = null;
      try {
        const verified = await verifier.verify(token, this.env);
        if (
          !verified ||
          typeof verified.id !== "string" ||
          verified.id.length === 0 ||
          typeof verified.username !== "string" ||
          typeof verified.avatarUrl !== "string"
        ) {
          failure = "denied";
        } else {
          user = verified;
        }
      } catch (error) {
        if (error instanceof AuthError && error.failure === "unauthorized") {
          failure = "denied";
        } else {
          failure = "retryable";
        }
      }

      const afterNow = clock();
      let current = this.readRecord();
      if (!current) {
        closeSocket(ws, CLOSE_CODE.gone, "gone");
        return;
      }
      const hk = await this.housekeeping(current, afterNow);
      if (!hk.record) return;
      current = hk.record;

      const currentAtt = this.attachment(ws);
      const stillRegistered = this.ctx
        .getWebSockets()
        .some((socket) => socket === ws);
      const attemptValid =
        ws.readyState === 1 &&
        stillRegistered &&
        currentAtt !== null &&
        currentAtt.connectionId === connectionId &&
        currentAtt.matchId === matchId &&
        current.game.matchId === matchId &&
        currentAtt.attempted &&
        currentAtt.pending &&
        !currentAtt.expired &&
        currentAtt.userId === null &&
        currentAtt.authDue !== null &&
        afterNow < currentAtt.authDue;

      if (failure !== null || user === null || !attemptValid) {
        if (currentAtt && currentAtt.connectionId === connectionId) {
          currentAtt.pending = false;
          currentAtt.authDue = null;
          currentAtt.expired = true;
          this.saveAttachment(ws, currentAtt);
        }
        await this.persist(current, afterNow);
        this.closeExpired(hk.expired);
        await this.deliverStateChanges(hk, current, afterNow);
        if (ws.readyState === 1) {
          if (failure === "retryable" && attemptValid) {
            this.deny(ws, "internal", RETRYABLE_CLOSE_CODE);
          } else {
            this.deny(ws, "unauthorized", CLOSE_CODE.denied);
          }
        }
        return;
      }

      const existing = current.game.seats.find(
        (seat) => seat.id === user.id,
      );
      let event: GameEvent;
      if (current.game.status === "waiting") {
        if (current.creatorId !== null && current.creatorId !== user.id) {
          await this.finishAuthRejection(
            ws,
            currentAtt,
            current,
            hk,
            afterNow,
            "forbidden",
            CLOSE_CODE.denied,
          );
          return;
        }
        if (existing) {
          event = {
            type: "reconnect",
            seatId: user.id,
            connectionId,
          };
        } else {
          event = {
            type: "addSeat",
            connectionId,
            seat: {
              id: user.id,
              username: user.username,
              avatarUrl: user.avatarUrl,
            },
          };
        }
      } else {
        if (!existing) {
          await this.finishAuthRejection(
            ws,
            currentAtt,
            current,
            hk,
            afterNow,
            "forbidden",
            CLOSE_CODE.denied,
          );
          return;
        }
        event = {
          type: "reconnect",
          seatId: user.id,
          connectionId,
        };
      }

      const oldConnectionId = existing?.connectionId ?? null;
      const step = handleEvent(current.game, event, {
        now: afterNow,
        rng,
      });
      if (step.abandoned) {
        await this.deleteRoom();
        return;
      }
      if (step.error) {
        current.game = step.state;
        await this.finishAuthRejection(
          ws,
          currentAtt,
          current,
          hk,
          afterNow,
          step.error,
          CLOSE_CODE.denied,
        );
        return;
      }

      current.game = step.state;
      if (
        current.creatorId !== null &&
        current.creatorId === user.id &&
        current.game.seats.some((seat) => seat.id === user.id)
      ) {
        current.creatorId = null;
      }
      currentAtt!.pending = false;
      currentAtt!.authDue = null;
      currentAtt!.expired = false;
      currentAtt!.userId = user.id;
      this.saveAttachment(ws, currentAtt!);

      await this.persist(current, afterNow);
      this.closeExpired(hk.expired);

      if (oldConnectionId && oldConnectionId !== connectionId) {
        for (const { ws: oldWs, att: oldAtt } of this.sockets()) {
          if (
            oldWs !== ws &&
            oldAtt.connectionId === oldConnectionId &&
            oldAtt.matchId === matchId
          ) {
            oldAtt.authDue = null;
            oldAtt.pending = false;
            oldAtt.expired = true;
            this.saveAttachment(oldWs, oldAtt);
            closeSocket(oldWs, REPLACED_CLOSE_CODE, "replaced");
          }
        }
      }

      if (step.becameFinished || hk.becameFinished) {
        // Either the post-GitHub housekeeping or the reconnect event settled
        // the overdue terminal phase. Give the returning socket its private
        // finished snapshot before the terminal event; game_end remains the
        // only terminal broadcast to the other current seats.
        await this.deliverSnapshotToSeat(current, ws, currentAtt!, afterNow);
        await this.deliverGameEnd(current, afterNow);
      } else {
        await this.deliverSnapshots(current, afterNow);
      }
    }

    private async finishAuthRejection(
      ws: WebSocket,
      att: SocketAttachment | null,
      record: RoomRecord,
      hk: HouseResult,
      now: number,
      errorCode: ErrorCode,
      closeCode: number,
    ): Promise<void> {
      if (att) {
        att.pending = false;
        att.authDue = null;
        att.expired = true;
        this.saveAttachment(ws, att);
      }
      await this.persist(record, now);
      this.closeExpired(hk.expired);
      await this.deliverStateChanges(hk, record, now);
      if (ws.readyState === 1) {
        this.deny(ws, errorCode, closeCode);
      }
    }

    private async handleAuthenticated(
      ws: WebSocket,
      att: SocketAttachment,
      frame: Record<string, unknown>,
      record: RoomRecord,
      now: number,
    ): Promise<void> {
      if (typeof frame.type !== "string") {
        await this.sendError(ws, "bad_request");
        return;
      }
      const seatId = att.userId;
      if (seatId === null) return;

      if (frame.type === "auth") {
        await this.denyWithHousekeeping(
          ws,
          att,
          now,
          "unauthorized",
          CLOSE_CODE.denied,
        );
        return;
      }

      if (frame.type === "sync") {
        const snapshot = snapshotFor(
          record.game,
          { seatId, connectionId: att.connectionId },
          now,
        );
        if (snapshot && !this.send(ws, snapshot)) {
          await this.reconcileFailedSockets([ws]);
        }
        return;
      }

      if (frame.type === "leave_room") {
        const before = viewSignature(record.game);
        const step = handleEvent(
          record.game,
          { type: "leave", seatId, connectionId: att.connectionId },
          { now, rng },
        );
        if (step.abandoned) {
          await this.deleteRoom();
          return;
        }
        record.game = step.state;
        att.authDue = null;
        att.pending = false;
        att.expired = true;
        this.saveAttachment(ws, att);
        const changed = viewSignature(record.game) !== before;
        if (changed || step.becameFinished) {
          await this.persist(record, now);
        }
        if (step.becameFinished) {
          await this.deliverGameEnd(record, now);
        } else if (changed) {
          await this.deliverSnapshots(record, now);
        }
        closeSocket(ws, 1000, "left");
        return;
      }

      if (
        frame.type !== "start_game" &&
        frame.type !== "chat" &&
        frame.type !== "typing_start" &&
        frame.type !== "typing_stop" &&
        frame.type !== "start_vote" &&
        frame.type !== "vote" &&
        frame.type !== "guess_word"
      ) {
        await this.sendError(ws, "bad_request");
        return;
      }

      const stamp = parseStamp(frame);
      if (!stamp) {
        await this.sendError(ws, "bad_request");
        return;
      }

      let event: GameEvent;
      let clueId: string | null = null;
      let typingActive: boolean | null = null;
      switch (frame.type) {
        case "start_game":
          event = {
            type: "start",
            seatId,
            connectionId: att.connectionId,
            ...stamp,
          };
          break;
        case "chat":
          if (typeof frame.message !== "string") {
            await this.sendError(ws, "bad_request");
            return;
          }
          clueId = crypto.randomUUID();
          event = {
            type: "clue",
            seatId,
            connectionId: att.connectionId,
            clueId,
            text: frame.message,
            ...stamp,
          };
          break;
        case "typing_start":
          typingActive = true;
          event = {
            type: "typing",
            seatId,
            connectionId: att.connectionId,
            active: true,
            ...stamp,
          };
          break;
        case "typing_stop":
          typingActive = false;
          event = {
            type: "typing",
            seatId,
            connectionId: att.connectionId,
            active: false,
            ...stamp,
          };
          break;
        case "start_vote":
          event = {
            type: "startVote",
            seatId,
            connectionId: att.connectionId,
            ...stamp,
          };
          break;
        case "vote":
          if (typeof frame.targetId !== "string") {
            await this.sendError(ws, "bad_request");
            return;
          }
          event = {
            type: "vote",
            seatId,
            connectionId: att.connectionId,
            targetId: frame.targetId,
            ...stamp,
          };
          break;
        case "guess_word":
          if (typeof frame.word !== "string") {
            await this.sendError(ws, "bad_request");
            return;
          }
          event = {
            type: "guess",
            seatId,
            connectionId: att.connectionId,
            text: frame.word,
            ...stamp,
          };
          break;
        default:
          await this.sendError(ws, "bad_request");
          return;
      }

      const before = viewSignature(record.game);
      const actionNow = clock();
      const step = handleEvent(record.game, event, { now: actionNow, rng });
      if (step.abandoned) {
        await this.deleteRoom();
        return;
      }
      if (step.error) {
        record.game = step.state;
        const changed = viewSignature(record.game) !== before;
        if (changed) {
          await this.persist(record, actionNow);
          if (step.becameFinished) {
            await this.deliverGameEnd(record, actionNow);
          } else {
            await this.deliverSnapshots(record, actionNow);
          }
        }
        await this.sendError(ws, step.error);
        return;
      }

      record.game = step.state;
      const changed = viewSignature(record.game) !== before;
      const durable =
        frame.type === "chat" ||
        frame.type === "vote" ||
        frame.type === "start_game" ||
        frame.type === "start_vote" ||
        frame.type === "guess_word";
      const snapshotAction =
        frame.type === "start_game" ||
        frame.type === "start_vote" ||
        frame.type === "vote";

      if (durable || changed) {
        await this.persist(record, actionNow);
      }

      if (step.becameFinished) {
        await this.deliverGameEnd(record, actionNow);
        return;
      }

      const voteStaysOpen =
        frame.type === "vote" &&
        record.game.status === "playing" &&
        record.game.phase === "voting";
      if (voteStaysOpen) {
        await this.deliverSnapshotToSeat(record, ws, att, actionNow);
      } else if (snapshotAction || changed) {
        await this.deliverSnapshots(record, actionNow);
      }
      if (frame.type === "chat" && clueId !== null) {
        await this.broadcastClue(record, clueId, actionNow);
      } else if (frame.type === "typing_start" || frame.type === "typing_stop") {
        await this.broadcastTyping(record, seatId, typingActive === true);
      }
    }

    async webSocketClose(
      ws: WebSocket,
      code: number,
      reason: string,
      _wasClean: boolean,
    ): Promise<void> {
      if (this.deleting) return;
      const now = clock();
      const att = this.attachment(ws);
      if (att) {
        att.authDue = null;
        att.pending = false;
        att.expired = true;
        this.saveAttachment(ws, att);
      }
      const record = this.readRecord();
      if (record) {
        const result = await this.housekeeping(record, now);
        if (result.record) {
          await this.persist(result.record, now);
          this.closeExpired(result.expired);
          await this.deliverStateChanges(result, result.record, now);
        }
      }
      try {
        if (validCloseCode(code)) ws.close(code, reason);
        else ws.close();
      } catch {
        // The close handshake may already be complete.
      }
    }

    async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
      if (this.deleting) return;
      const now = clock();
      const att = this.attachment(ws);
      if (att) {
        att.authDue = null;
        att.pending = false;
        att.expired = true;
        this.saveAttachment(ws, att);
      }
      const record = this.readRecord();
      if (!record) return;
      const result = await this.housekeeping(record, now);
      if (!result.record) return;
      await this.persist(result.record, now);
      this.closeExpired(result.expired);
      await this.deliverStateChanges(result, result.record, now);
      closeSocket(ws, 1011, "error");
    }

    async alarm(): Promise<void> {
      if (this.deleting) return;
      const record = this.readRecord();
      if (!record) return;
      const now = clock();
      const hk = await this.housekeeping(record, now);
      if (!hk.record) return;
      const current = hk.record;

      const scoreDue =
        current.game.status === "finished" &&
        current.game.scoreRetryAt !== null &&
        now >= current.game.scoreRetryAt;

      if (!scoreDue) {
        await this.persist(current, now);
        this.closeExpired(hk.expired);
        await this.deliverStateChanges(hk, current, now);
        return;
      }

      const matchId = current.game.matchId;
      const payload = buildScorePayload(current.game);
      const reservedRetry = now + SCORE_RETRY_MS;
      current.game.scoreRetryAt = reservedRetry;

      // Save the next attempt reservation and alarm before external I/O,
      // and deliver any state change from this alarm after the save.
      await this.persist(current, now);
      this.closeExpired(hk.expired);
      await this.deliverStateChanges(hk, current, now);

      let ok = false;
      try {
        const stub = this.env.SCOREBOARD.get(
          this.env.SCOREBOARD.idFromName(SCOREBOARD_NAME),
        );
        const result = await stub.recordMatch(payload);
        ok = result !== null && typeof result === "object" && result.ok === true;
      } catch {
        ok = false;
      }
      if (!ok) return;

      // Reload and validate the same pending finished match before changing
      // anything; the room may have changed while Scoreboard was awaited.
      const afterNow = clock();
      const after = this.readRecord();
      if (!after) return;
      if (
        after.game.matchId !== matchId ||
        after.game.status !== "finished" ||
        after.game.scoreRetryAt !== reservedRetry
      ) {
        return;
      }

      after.game.scoreRetryAt = null;
      const anyConnected = after.game.seats.some(
        (seat) => seat.connectionId !== null,
      );
      if (anyConnected) {
        after.game.cleanupAt = null;
      } else if (after.game.cleanupAt === null) {
        const base = after.game.endedAt ?? afterNow;
        after.game.cleanupAt = base + FINISHED_TTL_MS;
      }

      const hk2 = await this.housekeeping(after, afterNow);
      if (!hk2.record) return;
      await this.persist(hk2.record, afterNow);
      this.closeExpired(hk2.expired);
      await this.deliverStateChanges(hk2, hk2.record, afterNow);
    }
  };
}
