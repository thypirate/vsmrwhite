import { readFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";

async function source(path: string): Promise<string> {
  return await readFile(new URL(path, import.meta.url), "utf8");
}

describe("screen wiring", () => {
  it("keeps an active room after login and clears only an empty lobby", async () => {
    vi.stubGlobal("acquireVsCodeApi", () => ({ postMessage: vi.fn() }));
    const { applySuccessfulLogin } = await import(
      "../../webview-ui/src/App"
    );
    const snapshot = {} as Parameters<
      typeof applySuccessfulLogin
    >[0];
    const setView = vi.fn();
    const clearRoom = vi.fn();

    applySuccessfulLogin(snapshot, setView, clearRoom);

    const updateView = setView.mock.calls[0][0] as (
      current: "game",
    ) => string;
    expect(updateView("game")).toBe("game");
    expect(clearRoom).not.toHaveBeenCalled();

    applySuccessfulLogin(null, setView, clearRoom);

    const updateEmptyView = setView.mock.calls[1][0] as (
      current: "loading",
    ) => string;
    expect(updateEmptyView("loading")).toBe("lobby");
    expect(clearRoom).toHaveBeenCalledOnce();
  });

  it("uses connection and lobby rules in App and Lobby", async () => {
    const [app, lobby] = await Promise.all([
      source("../../webview-ui/src/App.tsx"),
      source("../../webview-ui/src/components/Lobby.tsx"),
    ]);

    expect(app).toContain("onRoomRetrying:");
    expect(app).toContain("exitCopy(reason)");
    expect(app).toContain("connectionCopy(status)");
    expect(app).toContain("applySuccessfulLogin(");
    expect(app).toContain("onSendMessage={(message)");
    expect(app).toContain("onGuessWord={(word)");
    expect(app).toContain("?? false");
    expect(lobby).toContain("joinRetryCopy()");
    expect(lobby).toContain("onCancelJoin");
    expect(lobby).toContain("onClick={onRefreshLeaderboard}");
    expect(lobby).toContain("          Refresh");
    expect(lobby).toContain("connectionNotice");
  });

  it("uses send-aware and local match rules in GameRoom", async () => {
    const [game, styles, login] = await Promise.all([
      source("../../webview-ui/src/components/GameRoom.tsx"),
      source("../../webview-ui/src/styles.css"),
      source("../../webview-ui/src/components/Login.tsx"),
    ]);

    expect(game).toContain("clueAfterSend(input, sent)");
    expect(game).toContain("maxLength={CLUE_MAX_LENGTH}");
    expect(game).toContain("guessSnapshotAfterSend");
    expect(game).toContain("shouldSendTypingStop");
    expect(game).toContain("activeTypingUsers");
    expect(game).toContain("{connectionNotice}");
    expect(game).toContain("{error}");
    expect(styles).toContain(
      ".player-chip:disabled:not(.eliminated)",
    );
    expect(login).not.toContain("one by one");
  });
});
