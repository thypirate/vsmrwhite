import * as vscode from "vscode";
import { getNonce } from "./getNonce";
import {
  getClientServerConfig,
  GITHUB_LOGIN_SCOPES,
  type ClientServerConfig,
} from "./serverConfig";

export class GamePanelProvider implements vscode.WebviewViewProvider {
  _view?: vscode.WebviewView;
  private readonly _serverConfig: ClientServerConfig;
  private _loginGeneration = 0;

  constructor(
    private readonly _extensionUri: vscode.Uri,
    private readonly _context: vscode.ExtensionContext,
    serverConfig = getClientServerConfig(
      _context.extensionMode,
      process.env.MRWHITE_DEV_USER,
    ),
  ) {
    this._serverConfig = serverConfig;
  }

  public resolveWebviewView(webviewView: vscode.WebviewView) {
    this._loginGeneration += 1;
    this._view = webviewView;

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [this._extensionUri],
    };

    webviewView.webview.html = this._getHtml(webviewView.webview);

    webviewView.webview.onDidReceiveMessage(async (message) => {
      switch (message.type) {
        case "ready":
          this._loginGeneration += 1;
          await this._restoreSession(
            webviewView.webview,
            this._loginGeneration,
          );
          break;
        case "request_login":
          await this.requestLogin();
          break;
        case "logout":
          this._loginGeneration += 1;
          this._view?.webview.postMessage({ type: "logged_out" });
          break;
      }
    });
  }

  public async requestLogin() {
    const generation = ++this._loginGeneration;
    if (this._serverConfig.fakeUser) {
      await this._sendToken(
        `dev:${this._serverConfig.fakeUser}`,
        generation,
        this._view?.webview,
      );
      return;
    }
    if (this._serverConfig.setupRequired) {
      await this._view?.webview.postMessage({ type: "server_not_configured" });
      return;
    }

    try {
      const session = await vscode.authentication.getSession(
        "github",
        [...GITHUB_LOGIN_SCOPES],
        { createIfNone: true },
      );
      if (session && this._view) {
        await this._sendToken(
          session.accessToken,
          generation,
          this._view.webview,
        );
      }
    } catch {
      if (
        generation === this._loginGeneration &&
        this._view?.webview
      ) {
        await vscode.window.showErrorMessage(
          "Mr. White: GitHub login failed.",
        );
      }
    }
  }

  private async _restoreSession(
    webview: vscode.Webview,
    generation: number,
  ) {
    if (this._serverConfig.fakeUser) {
      await this._sendToken(
        `dev:${this._serverConfig.fakeUser}`,
        generation,
        webview,
      );
      return;
    }
    if (this._serverConfig.setupRequired) {
      await webview.postMessage({ type: "server_not_configured" });
      return;
    }

    try {
      const session = await vscode.authentication.getSession(
        "github",
        [...GITHUB_LOGIN_SCOPES],
        { createIfNone: false },
      );
      if (session) {
        await this._sendToken(
          session.accessToken,
          generation,
          webview,
        );
      }
    } catch {
      // A failed silent lookup leaves the explicit login path available.
    }
  }

  private async _sendToken(
    token: string,
    generation: number,
    webview = this._view?.webview,
  ) {
    if (
      !webview ||
      generation !== this._loginGeneration ||
      webview !== this._view?.webview
    ) {
      return;
    }
    await webview.postMessage({ type: "github_token", token });
  }

  private _getHtml(webview: vscode.Webview): string {
    const nonce = getNonce();
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this._extensionUri, "dist", "webview.js"),
    );
    const resetCssUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this._extensionUri, "media", "reset.css"),
    );

    const webConfig = {
      httpOrigin: this._serverConfig.httpOrigin,
      wsOrigin: this._serverConfig.wsOrigin,
    };

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy"
    content="default-src 'none'; img-src ${webview.cspSource} https://avatars.githubusercontent.com data:; style-src 'unsafe-inline' ${webview.cspSource}; script-src 'nonce-${nonce}'; connect-src ${this._serverConfig.httpOrigin} ${this._serverConfig.wsOrigin};" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link href="${resetCssUri}" rel="stylesheet" />
  <title>Mr. White</title>
</head>
<body>
  <div id="root"></div>
  <script nonce="${nonce}">
    window.__MRWHITE_CONFIG__ = ${JSON.stringify(webConfig)};
  </script>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}
