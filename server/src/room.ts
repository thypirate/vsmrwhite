import { DurableObject } from "cloudflare:workers";
import {
  CLOSE_CODE,
  type ErrorCode,
  type Language,
  type ServerMessage,
  type UserDTO,
} from "../../shared/protocol";
import {
  AuthError,
  isTokenCandidate,
  type TokenVerifier,
} from "./auth";
import {
  createWaitingState,
  EMPTY_TTL_MS,
  handleEvent,
  tick,
  type GameEvent,
  type GameState,
  type Rng,
  type StepResult,
} from "./game/engine";
import { buildError } from "./game/views";

export interface RoomRecord {
  game: GameState;
  /** Creator reservation until the first admission. */
  creatorId: string | null;
}

export const STATE_KEY = "state";
export const AUTH_TIMEOUT_MS = 10_000;
export const MAX_FRAME_BYTES = 4096;
export const RATE_LIMIT_FRAMES = 20;
export const RATE_WINDOW_MS = 5000;
const RETRYABLE_CLOSE_CODE = 1013;
const REPLACED_CLOSE_CODE = CLOSE_CODE.replaced;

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
}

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
  return (
    code >= 1000 &&
    code < 5000 &&
    ![1004, 1005, 1006, 1015].includes(code)
  );
}

export function createRoomClass(verifier: TokenVerifier, options: RoomOptions = {}) {
  const rng = options.rng ?? secureRng;
  const clock = options.now ?? (() => Date.now());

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
        return game.scoreRetryAt === null;
      }
      return false;
    }

    private async deleteRoom(): Promise<void> {
      this.deleting = true;
      for (const { ws, att } of this.sockets()) {
        att.authDue = null;
        att.pending = false;
        att.expired = true;
        att.userId = null;
        this.saveAttachment(ws, att);
        closeSocket(ws, CLOSE_CODE.gone, "gone");
      }
      await this.ctx.storage.deleteAll();
    }

    private nextAlarm(record: RoomRecord, _now: number): number | null {
      const candidates: number[] = [];
      for (const { ws, att } of this.sockets()) {
        if (ws.readyState !== 1) continue;
        if (
          !att.expired &&
          att.userId === null &&
          att.authDue !== null
        ) {
          candidates.push(att.authDue);
        }
      }
      const game = record.game;
      if (game.cleanupAt !== null) {
        if (game.status === "waiting") {
          candidates.push(game.cleanupAt);
        } else if (game.status === "finished" && game.scoreRetryAt === null) {
          candidates.push(game.cleanupAt);
        }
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
     * with a disconnect each, tick once, and delete expired empty rooms.
     */
    private async housekeeping(
      record: RoomRecord,
      now: number,
    ): Promise<{ record: RoomRecord | null; expired: WebSocket[] }> {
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
          seat.connectionId !== null &&
          !liveConnections.has(seat.connectionId),
      );
      for (const seat of missing) {
        const connectionId = seat.connectionId;
        if (connectionId === null) continue;
        const step = handleEvent(
          game,
          {
            type: "disconnect",
            seatId: seat.id,
            connectionId,
          },
          { now, rng },
        );
        game = step.state;
      }

      const tickStep: StepResult = tick(game, now, rng);
      game = tickStep.state;
      record.game = game;

      if (tickStep.abandoned) {
        await this.deleteRoom();
        return { record: null, expired };
      }
      if (this.shouldDelete(game, now)) {
        await this.deleteRoom();
        return { record: null, expired };
      }
      return { record, expired };
    }

    private closeExpired(expired: WebSocket[]): void {
      for (const ws of expired) closeSocket(ws, CLOSE_CODE.denied, "denied");
    }

    private send(ws: WebSocket, message: ServerMessage): boolean {
      if (ws.readyState !== 1) return false;
      try {
        ws.send(JSON.stringify(message));
        return true;
      } catch {
        return false;
      }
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
      if (
        request.headers.get("Upgrade")?.toLowerCase() !== "websocket"
      ) {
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
      const result = await this.housekeeping(record, now);
      if (!result.record) return;
      record = result.record;
      await this.persist(record, now);
      this.closeExpired(result.expired);

      const att = this.attachment(ws);
      if (!att || ws.readyState !== 1 || att.expired) return;

      if (typeof message !== "string") {
        this.send(ws, buildError("bad_request"));
        return;
      }
      if (byteLength(message) > MAX_FRAME_BYTES) {
        this.send(ws, buildError("bad_request"));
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

      await this.handleAuthenticated(ws, att, frame, record, now);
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
      if (!isTokenCandidate(token)) {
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
        if (
          current.creatorId !== null &&
          current.creatorId !== user.id
        ) {
          await this.finishAuthRejection(
            ws,
            currentAtt,
            current,
            hk.expired,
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
            hk.expired,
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
        await this.finishAuthRejection(
          ws,
          currentAtt,
          current,
          hk.expired,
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
            closeSocket(oldWs, REPLACED_CLOSE_CODE, "replaced");
          }
        }
      }
    }

    private async finishAuthRejection(
      ws: WebSocket,
      att: SocketAttachment | null,
      record: RoomRecord,
      expired: WebSocket[],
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
      this.closeExpired(expired);
      if (ws.readyState === 1) {
        this.deny(ws, errorCode, closeCode);
      }
    }

    private async handleAuthenticated(
      ws: WebSocket,
      att: SocketAttachment,
      frame: Record<string, unknown> | null,
      record: RoomRecord,
      now: number,
    ): Promise<void> {
      if (!frame || typeof frame.type !== "string") {
        this.send(ws, buildError("bad_request"));
        return;
      }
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
      if (frame.type === "leave_room") {
        const seatId = att.userId;
        if (seatId === null) return;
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
        await this.persist(record, now);
        closeSocket(ws, 1000, "left");
        return;
      }
      // Gameplay actions and sync are wired in the next step.
      this.send(ws, buildError("bad_request"));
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
      closeSocket(ws, 1011, "error");
    }

    async alarm(): Promise<void> {
      if (this.deleting) return;
      const record = this.readRecord();
      if (!record) return;
      const now = clock();
      const result = await this.housekeeping(record, now);
      if (!result.record) return;
      await this.persist(result.record, now);
      this.closeExpired(result.expired);
    }
  };
}
