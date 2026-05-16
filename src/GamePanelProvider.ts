import * as vscode from "vscode";
import { getNonce } from "./getNonce";

export class GamePanelProvider implements vscode.WebviewViewProvider {
  _view?: vscode.WebviewView;

  constructor(
    private readonly _extensionUri: vscode.Uri,
    private readonly _context: vscode.ExtensionContext,
  ) {}

  public resolveWebviewView(webviewView: vscode.WebviewView) {
    this._view = webviewView;

    const serverUrl = vscode.workspace
      .getConfiguration("mrWhite")
      .get<string>(
        "serverUrl",
        "wss://vsmrwhite-server-production.up.railway.app",
      );

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [this._extensionUri],
    };

    webviewView.webview.html = this._getHtml(webviewView.webview, serverUrl);

    webviewView.webview.onDidReceiveMessage(async (message) => {
      switch (message.type) {
        case "request_login":
          await this.requestLogin();
          break;
        case "logout":
          // VS Code manages the GitHub session; just notify the webview
          this._view?.webview.postMessage({ type: "logged_out" });
          break;
      }
    });
    // Try to restore an existing GitHub session silently
    this._restoreSession(webviewView.webview);
  }

  public async requestLogin() {
    try {
      const session = await vscode.authentication.getSession(
        "github",
        ["read:user", "user:email"],
        { createIfNone: true },
      );
      if (session && this._view) {
        this._view.webview.postMessage({
          type: "github_token",
          token: session.accessToken,
        });
      }
    } catch (err) {
      vscode.window.showErrorMessage(`Mr. White: GitHub login failed — ${err}`);
    }
  }

  private async _restoreSession(webview: vscode.Webview) {
    try {
      const session = await vscode.authentication.getSession(
        "github",
        ["read:user", "user:email"],
        { createIfNone: false },
      );
      if (session) {
        webview.postMessage({
          type: "github_token",
          token: session.accessToken,
        });
      }
    } catch {
      // No existing session — user needs to log in
    }
  }

  private _getHtml(webview: vscode.Webview, serverUrl: string): string {
    const nonce = getNonce();
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this._extensionUri, "dist", "webview.js"),
    );
    const resetCssUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this._extensionUri, "media", "reset.css"),
    );

    // Strip protocol to build CSP connect-src for both ws:// and wss://
    const wsHost = serverUrl.replace(/^wss?:\/\//, "");

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy"
    content="default-src 'none'; img-src https: data:; style-src 'unsafe-inline' ${webview.cspSource}; script-src 'nonce-${nonce}'; connect-src ws://${wsHost} wss://${wsHost};" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link href="${resetCssUri}" rel="stylesheet" />
  <title>Mr. White</title>
</head>
<body>
  <div id="root"></div>
  <script nonce="${nonce}">
    window.__SERVER_URL__ = ${JSON.stringify(serverUrl)};
  </script>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}
