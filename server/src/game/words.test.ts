import { describe, expect, it } from "vitest";
import { WORDS_EN, WORDS_PT, drawWord } from "./words";

describe("approved word lists", () => {
  it("copies the full approved lists without truncation", () => {
    // Counts verified against the approved source on 2027-01-01.
    expect(WORDS_EN).toHaveLength(150);
    expect(WORDS_PT).toHaveLength(203);
  });

  it("contains only non-blank trimmed strings", () => {
    for (const word of [...WORDS_EN, ...WORDS_PT]) {
      expect(typeof word).toBe("string");
      expect(word.length).toBeGreaterThan(0);
      expect(word).toBe(word.trim());
    }
  });

  it("draws deterministically from the requested language", () => {
    expect(drawWord("en", () => 0)).toBe(WORDS_EN[0]);
    expect(drawWord("pt", () => 0)).toBe(WORDS_PT[0]);
    expect(drawWord("en", () => 0.999999)).toBe(WORDS_EN[WORDS_EN.length - 1]);
  });

  it("allows repeats across draws (no shared pool)", () => {
    // The old process-wide pool was deliberately dropped; two independent
    // draws may return the same word.
    const rng = () => 0;
    expect(drawWord("en", rng)).toBe(drawWord("en", rng));
  });
});
