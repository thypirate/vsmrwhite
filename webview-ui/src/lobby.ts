import {
  ROOM_CODE_PATTERN,
  type ErrorCode,
  type Snapshot,
} from "../../shared/protocol";
import type { AppView, Room } from "./types";
import type {
  ConnectionStatus,
  StopReason,
} from "./connection";

export type ClientError =
  | ErrorCode
  | "request_failed"
  | "retry_exhausted"
  | "leaderboard_failed"
  | "leaderboard_empty";

export function normalizeRoomCode(value: string): string | null {
  const code = value.replace(/\s+/g, "").toUpperCase();
  return ROOM_CODE_PATTERN.test(code) ? code : null;
}

export function lobbyActionsBlocked(
  busy: boolean,
  joining: boolean,
): boolean {
  return busy || joining;
}

export function snapshotToRoom(snapshot: Snapshot): Room {
  return {
    code: snapshot.code,
    players: snapshot.roster.map((player) => ({ ...player })),
    hostId: snapshot.hostId,
    status: snapshot.status,
    maxPlayers: snapshot.maxPlayers,
  };
}

export function viewAfterLogin(
  currentView: AppView,
  hasRoom: boolean,
): AppView {
  return hasRoom ? currentView : "lobby";
}

export function errorCopy(code: ClientError): string | null {
  switch (code) {
    case "room_full":
      return "This room is full. Leave it or try another code.";
    case "forbidden":
    case "not_in_room":
    case "room_gone":
      return "That room cannot accept you now. Return to the lobby or try later.";
    case "not_found":
      return "That room was not found. Check the code and try again.";
    case "unauthorized":
      return "Your sign-in is no longer valid. Please sign in again.";
    case "request_failed":
      return "Could not reach the game server. Retry.";
    case "retry_exhausted":
      return "Could not reconnect. Retry or return to the lobby.";
    case "leaderboard_failed":
      return "Scores could not load. Retry.";
    case "leaderboard_empty":
      return null;
    default:
      return "The server could not accept that request.";
  }
}

export function connectionCopy(
  status: ConnectionStatus,
): string | null {
  return status === "connected"
    ? null
    : "Connection lost. Reconnecting…";
}

export function exitCopy(reason: StopReason): string | null {
  switch (reason) {
    case "replaced":
      return "This seat is open in another window. Join again to take it back.";
    case "denied":
      return "The server denied the room connection. You can sign in or try again.";
    case "gone":
      return "This room is no longer available.";
    case "flooded":
      return "The connection sent too many messages. Rejoin when ready.";
    case "exhausted":
      return "Could not reconnect. Retry or return to the lobby.";
    case "leave":
    case "logout":
      return null;
  }
}

export function joinRetryCopy(): string {
  return "Could not join. Check the code. Still trying…";
}

export function safeAvatarSource(url: string, username: string): string {
  try {
    const parsed = new URL(url);
    if (
      parsed.protocol === "https:" &&
      parsed.hostname === "avatars.githubusercontent.com"
    ) {
      return url;
    }
  } catch {
    // Invalid and non-GitHub URLs use the local fallback below.
  }

  const initial = Array.from(username.trim())[0]?.toUpperCase() ?? "?";
  const svg = [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40">',
    '<rect width="40" height="40" rx="20" fill="#3a3d41"/>',
    `<text x="20" y="26" text-anchor="middle" font-size="18" fill="#ffffff">${escapeSvg(initial)}</text>`,
    "</svg>",
  ].join("");
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

function escapeSvg(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}
