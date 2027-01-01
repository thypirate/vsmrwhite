import { describe, expect, it } from "vitest";
import roomSource from "../src/room.ts?raw";

describe("Room persistence ordering", () => {
  it("writes state and queues the alarm without an await between them", () => {
    const start = roomSource.indexOf("private async persist(");
    const end = roomSource.indexOf("private async housekeeping(", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const persist = roomSource.slice(start, end);

    const putCall = persist.indexOf(
      "this.ctx.storage.kv.put(STATE_KEY, record)",
    );
    const alarmCall = persist.indexOf(
      "this.ctx.storage.setAlarm(alarmAt)",
    );
    expect(putCall).toBeGreaterThan(-1);
    expect(alarmCall).toBeGreaterThan(putCall);

    const putStatementStart = persist.lastIndexOf("\n", putCall) + 1;
    const sameTurn = persist.slice(putStatementStart, alarmCall);
    expect(sameTurn).not.toContain("await");
  });
});
