import { DurableObject } from "cloudflare:workers";
import type { LeaderboardEntryDTO, Winner } from "../../shared/protocol";

export interface ScorePlayer {
  id: string;
  username: string;
  avatarUrl: string;
  role: "civilian" | "mr_white";
}

export interface RecordMatchPayload {
  matchId: string;
  winner: Winner;
  players: ScorePlayer[];
}

export interface RecordMatchResult {
  ok: true;
  duplicate: boolean;
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS matches (
    id TEXT PRIMARY KEY
  );
  CREATE TABLE IF NOT EXISTS players (
    github_id TEXT NOT NULL PRIMARY KEY,
    username TEXT NOT NULL,
    avatar_url TEXT NOT NULL,
    games_played INTEGER NOT NULL DEFAULT 0,
    games_won_as_civilian INTEGER NOT NULL DEFAULT 0,
    games_won_as_mr_white INTEGER NOT NULL DEFAULT 0
  );
`;

export class Scoreboard extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(SCHEMA);
  }

  async recordMatch(payload: RecordMatchPayload): Promise<RecordMatchResult> {
    return this.ctx.storage.transactionSync(() => {
      const inserted = this.ctx.storage.sql
        .exec(
          "INSERT INTO matches (id) VALUES (?) ON CONFLICT(id) DO NOTHING RETURNING id",
          payload.matchId,
        )
        .toArray();
      if (inserted.length === 0) {
        return { ok: true as const, duplicate: true };
      }

      for (const player of payload.players) {
        const civilianWin =
          payload.winner === "civilians" && player.role === "civilian" ? 1 : 0;
        const whiteWin =
          payload.winner === "mr_white" && player.role === "mr_white" ? 1 : 0;
        this.ctx.storage.sql.exec(
          `INSERT INTO players (
             github_id, username, avatar_url,
             games_played, games_won_as_civilian, games_won_as_mr_white
           ) VALUES (?, ?, ?, 1, ?, ?)
           ON CONFLICT(github_id) DO UPDATE SET
             username = excluded.username,
             avatar_url = excluded.avatar_url,
             games_played = players.games_played + 1,
             games_won_as_civilian = players.games_won_as_civilian + excluded.games_won_as_civilian,
             games_won_as_mr_white = players.games_won_as_mr_white + excluded.games_won_as_mr_white`,
          player.id,
          player.username,
          player.avatarUrl,
          civilianWin,
          whiteWin,
        );
      }
      return { ok: true as const, duplicate: false };
    });
  }

  /** Local-only diagnostics used by scripts/bots.mjs. Not routed in prod. */
  async stats(): Promise<{
    matches: Array<{ id: string }>;
    players: Array<{
      github_id: string;
      username: string;
      avatar_url: string;
      games_played: number;
      games_won_as_civilian: number;
      games_won_as_mr_white: number;
    }>;
  }> {
    return {
      matches: this.ctx.storage.sql
        .exec("SELECT id FROM matches ORDER BY id")
        .toArray() as Array<{ id: string }>,
      players: this.ctx.storage.sql
        .exec(
          `SELECT github_id, username, avatar_url, games_played,
                  games_won_as_civilian, games_won_as_mr_white
           FROM players ORDER BY github_id`,
        )
        .toArray() as Array<{
        github_id: string;
        username: string;
        avatar_url: string;
        games_played: number;
        games_won_as_civilian: number;
        games_won_as_mr_white: number;
      }>,
    };
  }

  async leaderboard(): Promise<LeaderboardEntryDTO[]> {
    const rows = this.ctx.storage.sql
      .exec(
        `SELECT github_id, username, avatar_url, games_played,
                games_won_as_civilian, games_won_as_mr_white,
                (games_won_as_civilian + games_won_as_mr_white) AS total_wins
         FROM players
         ORDER BY total_wins DESC, games_played DESC, github_id ASC
         LIMIT 10`,
      )
      .toArray() as Array<Record<string, unknown>>;

    return rows.map((row) => ({
      githubId: String(row.github_id),
      username: String(row.username),
      avatarUrl: String(row.avatar_url),
      gamesPlayed: Number(row.games_played),
      gamesWonAsCivilian: Number(row.games_won_as_civilian),
      gamesWonAsMrWhite: Number(row.games_won_as_mr_white),
      totalWins: Number(row.total_wins),
    }));
  }
}
