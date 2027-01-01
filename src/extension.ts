import * as vscode from 'vscode';
import { GamePanelProvider } from './GamePanelProvider';

export function activate(context: vscode.ExtensionContext) {
  const provider = new GamePanelProvider(context.extensionUri, context);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('mr-white.gameView', provider, {
      webviewOptions: { retainContextWhenHidden: true },
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('mr-white.login', async () => {
      await provider.requestLogin();
    })
  );
}

export function deactivate() {}
