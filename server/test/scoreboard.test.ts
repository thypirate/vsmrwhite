import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { RecordMatchPayload } from "../src/scoreboard";

function stubFor(name: string) {
  return env.SCOREBOARD.get(env.SCOREBOARD.idFromName(name));
}

function player(id: string, role: "civilian" | "mr_white" = "civilian") {
  return {
    id,
    username: `user-${id}`,
    avatarUrl: `https://avatars.example/${id}.png`,
    role,
  };
}

async function rows(stub: ReturnType<typeof stubFor>) {
  return runInDurableObject(stub, (_instance, state) => {
    return {
      matches: state.storage.sql
        .exec("SELECT id FROM matches ORDER BY id")
        .toArray(),
      players: state.storage.sql
        .exec(
          `SELECT github_id, username, avatar_url, games_played,
                  games_won_as_civilian, games_won_as_mr_white
           FROM players ORDER BY github_id`,
        )
        .toArray(),
    };
  });
}

describe("Scoreboard", () => {
  it("counts a duplicate match id once and acknowledges it", async () => {
    const stub = stubFor("duplicate");
    const payload: RecordMatchPayload = {
      matchId: "match-duplicate",
      winner: "civilians",
      players: [player("7"), player("8", "mr_white")],
    };

    expect(await stub.recordMatch(payload)).toEqual({
      ok: true,
      duplicate: false,
    });
    expect(
      await stub.recordMatch({
        ...payload,
        players: [
          { ...player("7"), username: "changed-name" },
          player("8", "mr_white"),
        ],
      }),
    ).toEqual({ ok: true, duplicate: true });

    const actual = await rows(stub);
    expect(actual.matches).toEqual([{ id: "match-duplicate" }]);
    expect(actual.players).toEqual([
      {
        github_id: "7",
        username: "user-7",
        avatar_url: "https://avatars.example/7.png",
        games_played: 1,
        games_won_as_civilian: 1,
        games_won_as_mr_white: 0,
      },
      {
        github_id: "8",
        username: "user-8",
        avatar_url: "https://avatars.example/8.png",
        games_played: 1,
        games_won_as_civilian: 0,
        games_won_as_mr_white: 0,
      },
    ]);
  });

  it("rolls back the whole match on a mid-update error and retries cleanly", async () => {
    const stub = stubFor("rollback");
    await stub.recordMatch({
      matchId: "match-first",
      winner: "civilians",
      players: [player("1"), player("2", "mr_white")],
    });

    const broken = {
      matchId: "match-broken",
      winner: "mr_white",
      players: [player("1"), null],
    } as unknown as RecordMatchPayload;
    await runInDurableObject(stub, async (instance) => {
      let failed = false;
      try {
        await instance.recordMatch(broken);
      } catch {
        failed = true;
      }
      expect(failed).toBe(true);
    });

    const afterFailure = await rows(stub);
    expect(afterFailure.matches).toEqual([{ id: "match-first" }]);
    expect(afterFailure.players).toEqual([
      {
        github_id: "1",
        username: "user-1",
        avatar_url: "https://avatars.example/1.png",
        games_played: 1,
        games_won_as_civilian: 1,
        games_won_as_mr_white: 0,
      },
      {
        github_id: "2",
        username: "user-2",
        avatar_url: "https://avatars.example/2.png",
        games_played: 1,
        games_won_as_civilian: 0,
        games_won_as_mr_white: 0,
      },
    ]);

    const retry: RecordMatchPayload = {
      matchId: "match-broken",
      winner: "mr_white",
      players: [
        { ...player("1"), username: "renamed-1" },
        player("2", "mr_white"),
      ],
    };
    expect(await stub.recordMatch(retry)).toEqual({
      ok: true,
      duplicate: false,
    });
    expect(await rows(stub)).toEqual({
      matches: [{ id: "match-broken" }, { id: "match-first" }],
      players: [
        {
          github_id: "1",
          username: "renamed-1",
          avatar_url: "https://avatars.example/1.png",
          games_played: 2,
          games_won_as_civilian: 1,
          games_won_as_mr_white: 0,
        },
        {
          github_id: "2",
          username: "user-2",
          avatar_url: "https://avatars.example/2.png",
          games_played: 2,
          games_won_as_civilian: 0,
          games_won_as_mr_white: 1,
        },
      ],
    });
  });

  it("tracks both winning teams, breaks ties and returns only the top ten", async () => {
    const stub = stubFor("ranking");
    const ids = Array.from({ length: 12 }, (_, i) =>
      String(i + 1).padStart(2, "0"),
    );

    await stub.recordMatch({
      matchId: "m-a",
      winner: "mr_white",
      players: ids.map((id) => player(id, id === "01" ? "mr_white" : "civilian")),
    });
    await stub.recordMatch({
      matchId: "m-b",
      winner: "civilians",
      players: ["02", "03", "04"].map((id) =>
        player(id, id === "02" ? "mr_white" : "civilian"),
      ),
    });

    const board = await stub.leaderboard();
    expect(board.map((entry) => entry.githubId)).toEqual([
      "03",
      "04",
      "01",
      "02",
      "05",
      "06",
      "07",
      "08",
      "09",
      "10",
    ]);
    expect(board[0]).toMatchObject({
      githubId: "03",
      gamesPlayed: 2,
      gamesWonAsCivilian: 1,
      gamesWonAsMrWhite: 0,
      totalWins: 1,
    });
    expect(board[1]).toMatchObject({
      githubId: "04",
      gamesPlayed: 2,
      gamesWonAsCivilian: 1,
      gamesWonAsMrWhite: 0,
      totalWins: 1,
    });
    expect(board[2]).toEqual({
      githubId: "01",
      username: "user-01",
      avatarUrl: "https://avatars.example/01.png",
      gamesPlayed: 1,
      gamesWonAsCivilian: 0,
      gamesWonAsMrWhite: 1,
      totalWins: 1,
    });
    expect(board[3]).toMatchObject({
      githubId: "02",
      gamesPlayed: 2,
      gamesWonAsCivilian: 0,
      gamesWonAsMrWhite: 0,
      totalWins: 0,
    });
    expect(board.slice(4).every((entry) => entry.gamesPlayed === 1)).toBe(true);
  });
});
