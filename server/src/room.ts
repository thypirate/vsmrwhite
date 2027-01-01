import { DurableObject } from "cloudflare:workers";
import type { Language, UserDTO } from "../../shared/protocol";
import {
  createWaitingState,
  EMPTY_TTL_MS,
  type GameState,
} from "./game/engine";

export interface RoomRecord {
  game: GameState;
  /** Creator reservation until the first admission. */
  creatorId: string | null;
}

export const STATE_KEY = "state";

export interface CreateRoomInput {
  code: string;
  creator: UserDTO;
  language: Language;
}

export class Room extends DurableObject<Env> {
  private readRecord(): RoomRecord | undefined {
    return this.ctx.storage.kv.get<RoomRecord>(STATE_KEY);
  }

  async create(input: CreateRoomInput): Promise<{ created: boolean }> {
    if (this.readRecord()) return { created: false };

    const now = Date.now();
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
    this.ctx.storage.kv.put(STATE_KEY, record);
    const alarm = this.ctx.storage.setAlarm(now + EMPTY_TTL_MS);
    await Promise.all([alarm, this.ctx.storage.sync()]);
    return { created: true };
  }

  async fetch(_request: Request): Promise<Response> {
    // Unknown rooms must not write state or set an alarm.
    if (!this.readRecord()) {
      return new Response(null, { status: 404 });
    }
    return new Response(null, { status: 400 });
  }

  async alarm(): Promise<void> {
    const record = this.readRecord();
    if (!record) return;
    const now = Date.now();
    const { game } = record;

    if (
      game.cleanupAt !== null &&
      now >= game.cleanupAt &&
      game.seats.length === 0 &&
      (game.status === "waiting" ||
        (game.status === "finished" && game.scoreRetryAt === null))
    ) {
      await this.ctx.storage.deleteAll();
      return;
    }

    if (game.status === "waiting" && game.cleanupAt !== null) {
      await this.ctx.storage.setAlarm(Math.max(game.cleanupAt, now + 1));
      return;
    }
    await this.ctx.storage.deleteAlarm();
  }
}
