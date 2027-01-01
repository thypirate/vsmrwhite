import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

describe("Worker harness", () => {
  it("answers health through the default handler", async () => {
    const response = await exports.default.fetch("http://local.test/health");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  it("reads a stored value through the ROOM binding", async () => {
    const id = env.ROOM.idFromName("HARNESS");
    const stub = env.ROOM.get(id);
    const probe = "stored \u2713 \u{1f9ea} value";

    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.kv.put("probe", { text: probe });
    });

    const stored = await runInDurableObject(stub, (_instance, state) =>
      state.storage.kv.get<{ text: string }>("probe"),
    );
    expect(stored).toEqual({ text: probe });
  });
});
