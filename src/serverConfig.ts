import * as vscode from "vscode";

export const PRODUCTION_SERVER_HOST = "mr-white.thypirate.workers.dev";
export const GITHUB_LOGIN_SCOPES = ["read:user"] as const;

const DEV_USER_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

export interface ClientServerConfig {
  httpOrigin: string;
  wsOrigin: string;
  fakeUser: string | null;
  setupRequired: boolean;
}

export function getClientServerConfig(
  extensionMode: vscode.ExtensionMode,
  devUser: string | undefined,
): ClientServerConfig {
  if (
    extensionMode === vscode.ExtensionMode.Development &&
    devUser &&
    DEV_USER_PATTERN.test(devUser)
  ) {
    return {
      httpOrigin: "http://127.0.0.1:8788",
      wsOrigin: "ws://127.0.0.1:8788",
      fakeUser: devUser,
      setupRequired: false,
    };
  }

  return {
    httpOrigin: `https://${PRODUCTION_SERVER_HOST}`,
    wsOrigin: `wss://${PRODUCTION_SERVER_HOST}`,
    fakeUser: null,
    setupRequired: PRODUCTION_SERVER_HOST.endsWith(".invalid"),
  };
}
