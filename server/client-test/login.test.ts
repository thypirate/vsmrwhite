import { beforeEach, describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import { GamePanelProvider } from "../../src/GamePanelProvider";
import {
  getClientServerConfig,
} from "../../src/serverConfig";

interface FakeView {
  webview: {
    options: unknown;
    html: string;
    cspSource: string;
    asWebviewUri: ReturnType<typeof vi.fn>;
    postMessage: ReturnType<typeof vi.fn>;
    onDidReceiveMessage: ReturnType<typeof vi.fn>;
  };
}

const productionConfig = {
  httpOrigin: "https://mr-white.thypirate.workers.dev",
  wsOrigin: "wss://mr-white.thypirate.workers.dev",
  fakeUser: null,
  setupRequired: false,
};

const placeholderConfig = {
  httpOrigin: "https://mr-white.invalid",
  wsOrigin: "wss://mr-white.invalid",
  fakeUser: null,
  setupRequired: true,
};

function fakeContext(extensionMode = vscode.ExtensionMode.Production) {
  return {
    extensionMode,
    extensionUri: { path: "/extension" },
    globalState: { setKeysForSync: vi.fn(), update: vi.fn() },
    secrets: { get: vi.fn(), store: vi.fn() },
  } as unknown as vscode.ExtensionContext;
}

function fakeView(): FakeView {
  return {
    webview: {
      options: undefined,
      html: "",
      cspSource: "vscode-webview://source",
      asWebviewUri: vi.fn(() => ({ toString: () => "vscode-resource" })),
      postMessage: vi.fn(async () => true),
      onDidReceiveMessage: vi.fn(),
    },
  };
}

async function settle() {
  await Promise.resolve();
  await Promise.resolve();
}

function ready(view: FakeView) {
  const handler = view.webview.onDidReceiveMessage.mock.calls[0][0] as (
    message: { type: string },
  ) => Promise<void>;
  return handler({ type: "ready" });
}

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("client server configuration", () => {
  it("uses loopback only for a valid Development fake user", () => {
    expect(
      getClientServerConfig(vscode.ExtensionMode.Development, "test_user"),
    ).toEqual({
      httpOrigin: "http://127.0.0.1:8788",
      wsOrigin: "ws://127.0.0.1:8788",
      fakeUser: "test_user",
      setupRequired: false,
    });

    for (const name of [undefined, "", "has spaces", "x".repeat(33)]) {
      expect(
        getClientServerConfig(vscode.ExtensionMode.Development, name),
      ).toEqual({
        httpOrigin: "https://mr-white.thypirate.workers.dev",
        wsOrigin: "wss://mr-white.thypirate.workers.dev",
        fakeUser: null,
        setupRequired: false,
      });
    }

    expect(
      getClientServerConfig(vscode.ExtensionMode.Production, "test_user"),
    ).toEqual({
      httpOrigin: "https://mr-white.thypirate.workers.dev",
      wsOrigin: "wss://mr-white.thypirate.workers.dev",
      fakeUser: null,
      setupRequired: false,
    });
  });
});

describe("extension login", () => {
  it("waits for the webview ready message before restoring a session", async () => {
    const getSession = vi
      .spyOn(vscode.authentication, "getSession")
      .mockResolvedValue({ accessToken: "marker" } as vscode.AuthenticationSession);
    const view = fakeView();
    const context = fakeContext();
    const provider = new GamePanelProvider(
      context.extensionUri,
      context,
      productionConfig,
    );

    provider.resolveWebviewView(view as unknown as vscode.WebviewView);
    await settle();
    expect(getSession).not.toHaveBeenCalled();

    const handler = view.webview.onDidReceiveMessage.mock.calls[0][0] as (
      message: { type: string },
    ) => Promise<void>;
    await handler({ type: "ready" });

    expect(getSession).toHaveBeenCalledOnce();
    expect(view.webview.postMessage).toHaveBeenCalledWith({
      type: "github_token",
      token: "marker",
    });
  });

  it("asks only for read:user on explicit and silent GitHub login", async () => {
    const marker = "synthetic-token-marker";
    const getSession = vi
      .spyOn(vscode.authentication, "getSession")
      .mockResolvedValue({ accessToken: marker } as vscode.AuthenticationSession);
    const view = fakeView();
    const context = fakeContext();
    const provider = new GamePanelProvider(
      context.extensionUri,
      context,
      productionConfig,
    );

    provider.resolveWebviewView(view as unknown as vscode.WebviewView);
    await ready(view);
    await settle();
    await provider.requestLogin();

    expect(getSession).toHaveBeenNthCalledWith(
      1,
      "github",
      ["read:user"],
      { createIfNone: false },
    );
    expect(getSession).toHaveBeenNthCalledWith(
      2,
      "github",
      ["read:user"],
      { createIfNone: true },
    );
    expect(view.webview.postMessage).toHaveBeenCalledWith({
      type: "github_token",
      token: marker,
    });
    expect(view.webview.html).not.toContain(marker);
    expect(context.globalState.update).not.toHaveBeenCalled();
    expect(context.secrets.store).not.toHaveBeenCalled();
  });

  it("uses dev login without calling getSession", async () => {
    const getSession = vi.spyOn(vscode.authentication, "getSession");
    const view = fakeView();
    const context = fakeContext(vscode.ExtensionMode.Development);
    const provider = new GamePanelProvider(
      context.extensionUri,
      context,
      getClientServerConfig(vscode.ExtensionMode.Development, "local_user"),
    );

    provider.resolveWebviewView(view as unknown as vscode.WebviewView);
    await ready(view);
    await settle();
    await provider.requestLogin();

    expect(getSession).not.toHaveBeenCalled();
    expect(view.webview.postMessage).toHaveBeenCalledWith({
      type: "github_token",
      token: "dev:local_user",
    });
    expect(view.webview.html).toContain("connect-src http://127.0.0.1:8788 ws://127.0.0.1:8788");
  });

  it("does not authenticate while the production host is still a placeholder", async () => {
    const getSession = vi.spyOn(vscode.authentication, "getSession");
    const view = fakeView();
    const context = fakeContext();
    const provider = new GamePanelProvider(
      context.extensionUri,
      context,
      placeholderConfig,
    );

    provider.resolveWebviewView(view as unknown as vscode.WebviewView);
    await ready(view);
    await settle();
    await provider.requestLogin();

    expect(getSession).not.toHaveBeenCalled();
    expect(view.webview.postMessage).toHaveBeenCalledWith({
      type: "server_not_configured",
    });
    expect(view.webview.html).not.toContain("__SERVER_URL__");
  });

  it("pins the configured origins in HTML and permits no workspace override", async () => {
    const getSession = vi
      .spyOn(vscode.authentication, "getSession")
      .mockResolvedValue(undefined);
    const view = fakeView();
    const context = fakeContext();
    const workspace = vi.fn(() => {
      throw new Error("workspace configuration must not be read");
    });
    (vscode as unknown as { workspace: { getConfiguration: typeof workspace } })
      .workspace = { getConfiguration: workspace };
    const provider = new GamePanelProvider(
      context.extensionUri,
      context,
      productionConfig,
    );

    provider.resolveWebviewView(view as unknown as vscode.WebviewView);
    await ready(view);

    expect(view.webview.html).toContain(
      'window.__MRWHITE_CONFIG__ = {"httpOrigin":"https://mr-white.thypirate.workers.dev","wsOrigin":"wss://mr-white.thypirate.workers.dev"}',
    );
    expect(view.webview.html).toContain(
      "connect-src https://mr-white.thypirate.workers.dev wss://mr-white.thypirate.workers.dev;",
    );
    expect(view.webview.html).toContain(
      "img-src vscode-webview://source https://avatars.githubusercontent.com data:;",
    );
    expect(view.webview.html).not.toContain("connect-src wss://");
    expect(workspace).not.toHaveBeenCalled();
    expect(getSession).toHaveBeenCalledTimes(1);
  });

  it("ignores a silent or explicit login result from an older request", async () => {
    const silent = deferred<undefined | vscode.AuthenticationSession>();
    const explicitOld = deferred<undefined | vscode.AuthenticationSession>();
    const explicitNew = deferred<undefined | vscode.AuthenticationSession>();
    vi.spyOn(vscode.authentication, "getSession")
      .mockImplementationOnce(() => silent.promise)
      .mockImplementationOnce(() => explicitOld.promise)
      .mockImplementationOnce(() => explicitNew.promise);
    const view = fakeView();
    const context = fakeContext();
    const provider = new GamePanelProvider(
      context.extensionUri,
      context,
      productionConfig,
    );

    provider.resolveWebviewView(view as unknown as vscode.WebviewView);
    void ready(view);
    const oldLogin = provider.requestLogin();
    const newLogin = provider.requestLogin();
    explicitNew.resolve({
      accessToken: "new-marker",
    } as vscode.AuthenticationSession);
    explicitOld.resolve({
      accessToken: "old-marker",
    } as vscode.AuthenticationSession);
    silent.resolve({
      accessToken: "silent-marker",
    } as vscode.AuthenticationSession);
    await Promise.all([oldLogin, newLogin]);

    expect(view.webview.postMessage).toHaveBeenCalledTimes(1);
    expect(view.webview.postMessage).toHaveBeenCalledWith({
      type: "github_token",
      token: "new-marker",
    });
    expect(JSON.stringify(view.webview.postMessage.mock.calls)).not.toContain(
      "old-marker",
    );
    expect(JSON.stringify(view.webview.postMessage.mock.calls)).not.toContain(
      "silent-marker",
    );
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
