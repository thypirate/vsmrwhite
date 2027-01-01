import { createWorker } from "./index";
import { devVerifier, isDevTokenCandidate } from "./local-auth";
import { createRoomClass } from "./room";
import { Scoreboard } from "./scoreboard";

const worker = createWorker(devVerifier, {
  acceptToken: isDevTokenCandidate,
});

export class Room extends createRoomClass(devVerifier, {
  acceptToken: isDevTokenCandidate,
}) {}

export { Scoreboard };

/**
 * The local entry adds one loopback-only diagnostics route for
 * scripts/bots.mjs. Production `src/index.ts` has no equivalent route and
 * never imports the fake verifier.
 */
const localWorker: ExportedHandler<Env> = {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/local/scoreboard") {
      try {
        const scoreboard = env.SCOREBOARD.get(
          env.SCOREBOARD.idFromName("global"),
        );
        const stats = await scoreboard.stats();
        return Response.json(stats, {
          headers: { "Cache-Control": "no-store" },
        });
      } catch {
        return Response.json({ error: "internal" }, { status: 503 });
      }
    }
    if (!worker.fetch) {
      return Response.json({ error: "internal" }, { status: 500 });
    }
    return await worker.fetch(request, env, ctx);
  },
};

export default localWorker;
