import { readFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";

async function source(path: string): Promise<string> {
  return await readFile(new URL(path, import.meta.url), "utf8");
}

describe("screen wiring", () => {
  it("owns visibility resync in App for every room view", async () => {
    const [app, game] = await Promise.all([
      source("../../webview-ui/src/App.tsx"),
      source("../../webview-ui/src/components/GameRoom.tsx"),
    ]);

    expect(app).toContain(
      'document.addEventListener("visibilitychange"',
    );
    expect(game).not.toContain(
      'document.addEventListener("visibilitychange"',
    );
  });

  it("keeps an active room screen and sends no room to the lobby", async () => {
    vi.stubGlobal("acquireVsCodeApi", () => ({ postMessage: vi.fn() }));
    const { applySuccessfulLogin } = await import(
      "../../webview-ui/src/App"
    );
    const snapshot = {} as Parameters<
      typeof applySuccessfulLogin
    >[0];
    const setView = vi.fn();

    applySuccessfulLogin(snapshot, setView);

    const updateView = setView.mock.calls[0][0] as (
      current: "game",
    ) => string;
    expect(updateView("game")).toBe("game");

    applySuccessfulLogin(null, setView);

    const updateEmptyView = setView.mock.calls[1][0] as (
      current: "loading",
    ) => string;
    expect(updateEmptyView("loading")).toBe("lobby");
  });

  it("does not clear the room while handling a successful login", async () => {
    const app = await source("../../webview-ui/src/App.tsx");
    const loginStart = app.indexOf("export function applySuccessfulLogin(");
    const loginEnd = app.indexOf("\n}\n", loginStart);
    const tokenStart = app.indexOf('message.type === "github_token"');
    const tokenEnd = app.indexOf(
      'if (message.type === "logged_out")',
      tokenStart,
    );

    expect(app.slice(loginStart, loginEnd)).not.toContain("clearRoom");
    expect(app.slice(tokenStart, tokenEnd)).not.toContain("clearRoom");
    expect(app).not.toContain("tokenRef");
  });

  it("keeps only the latest busy request responsible for unlocking", async () => {
    const app = await source("../../webview-ui/src/App.tsx");
    const refreshStart = app.indexOf(
      "const refreshSession = useCallback(async () => {",
    );
    const refreshEnd = app.indexOf("\n  const snapshot =", refreshStart);
    const createStart = app.indexOf(
      "const createRoom = useCallback(async () => {",
      refreshEnd,
    );
    const createEnd = app.indexOf("\n  const joinRoom =", createStart);

    expect(app).toContain("const busyGenerationRef = useRef(0);");
    for (const request of [
      app.slice(refreshStart, refreshEnd),
      app.slice(createStart, createEnd),
    ]) {
      expect(request).toContain(
        "const generation = ++busyGenerationRef.current;",
      );
      expect(request).toContain(
        "if (generation === busyGenerationRef.current) setBusy(false);",
      );
    }
  });

  it("clears an old login error only after the new login succeeds", async () => {
    const app = await source("../../webview-ui/src/App.tsx");
    const tokenStart = app.indexOf('message.type === "github_token"');
    const sessionStart = app.indexOf("if (!session)", tokenStart);
    const clearError = app.indexOf("setError(null);", sessionStart);
    const setUser = app.indexOf("setUser(session.user);", sessionStart);

    expect(clearError).toBeGreaterThan(sessionStart);
    expect(setUser).toBeGreaterThan(clearError);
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
