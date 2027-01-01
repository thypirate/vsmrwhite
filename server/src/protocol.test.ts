import { describe, expect, it } from "vitest";
import {
  CLIENT_MESSAGE_TYPES,
  CLOSE_CODE,
  CLUES_IN_SNAPSHOT,
  MAX_PLAYERS,
  MIN_PLAYERS_TO_START,
  PROTOCOL_VERSION,
  ROOM_CODE_PATTERN,
  SERVER_MESSAGE_TYPES,
  CLUE_MAX_LENGTH,
} from "../../shared/protocol";

describe("shared wire protocol", () => {
  it("keeps every old socket action name and adds sync", () => {
    // The plan fixes these names so the extension transport can be wired
    // without renaming the protocol.
    expect([...CLIENT_MESSAGE_TYPES]).toEqual([
      "auth",
      "leave_room",
      "start_game",
      "chat",
      "typing_start",
      "typing_stop",
      "start_vote",
      "vote",
      "guess_word",
      "sync",
    ]);
    expect(new Set(CLIENT_MESSAGE_TYPES).size).toBe(
      CLIENT_MESSAGE_TYPES.length,
    );
  });

  it("lists the snapshot, end, chat, typing and error server messages", () => {
    expect([...SERVER_MESSAGE_TYPES]).toEqual([
      "snapshot",
      "game_end",
      "chat_message",
      "typing",
      "stop_typing",
      "error",
    ]);
  });

  it("validates six-character room codes from the unambiguous alphabet", () => {
    expect(ROOM_CODE_PATTERN.test("ABC234")).toBe(true);
    expect(ROOM_CODE_PATTERN.test("HJKLMN")).toBe(true);
    expect(ROOM_CODE_PATTERN.test("PQRSTU")).toBe(true);
    expect(ROOM_CODE_PATTERN.test("VWXYZ2")).toBe(true);

    // Ambiguous characters are excluded.
    for (const bad of ["ABCDEI", "ABCDEO", "ABCDE0", "ABCDE1"]) {
      expect(ROOM_CODE_PATTERN.test(bad), bad).toBe(false);
    }
    // Lowercase, wrong length and separators are rejected.
    for (const bad of ["abcdef", "ABC23", "ABC2345", "AB-234", ""]) {
      expect(ROOM_CODE_PATTERN.test(bad), JSON.stringify(bad)).toBe(false);
    }
  });

  it("fixes the close codes the client branches on", () => {
    expect(CLOSE_CODE).toEqual({
      replaced: 4001,
      denied: 4003,
      gone: 4004,
      flood: 4008,
    });
    expect(new Set(Object.values(CLOSE_CODE)).size).toBe(4);
  });

  it("pins the protocol version and gameplay limits", () => {
    expect(PROTOCOL_VERSION).toBe(1);
    expect(MAX_PLAYERS).toBe(10);
    expect(MIN_PLAYERS_TO_START).toBe(3);
    expect(CLUE_MAX_LENGTH).toBe(500);
    expect(CLUES_IN_SNAPSHOT).toBe(200);
  });
});
