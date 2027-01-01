/**
 * Wire protocol for Mr. White.
 *
 * This file holds wire types and protocol constants only. It has no game
 * rules, no storage code and no runtime dependencies, so both the
 * Cloudflare server (server/) and the VS Code webview (webview-ui/) can
 * import it. The webview imports types only; constants are erased by the
 * TypeScript build when they are not used as values.
 *
 * The old socket action names are kept on purpose. The old join/start/vote/
 * result notifications are replaced by one private `snapshot` message.
 */

export const PROTOCOL_VERSION = 1;

/** Room codes: six characters from the unambiguous alphabet in the plan. */
export const ROOM_CODE_LENGTH = 6;
export const ROOM_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const ROOM_CODE_PATTERN = /^[A-HJ-NP-Z2-9]{6}$/;

export const MAX_PLAYERS = 10;
export const MIN_PLAYERS_TO_START = 3;
export const CLUE_MAX_LENGTH = 500;
export const CLUES_IN_SNAPSHOT = 200;

/** WebSocket close codes fixed by the plan (section "Transport"). */
export const CLOSE_CODE = {
  /** A newer connection for the same seat replaced this socket. */
  replaced: 4001,
  /** Authentication failed, expired or was denied. */
  denied: 4003,
  /** The room no longer exists. */
  gone: 4004,
  /** The socket sent too much, too fast. */
  flood: 4008,
} as const;

export type Language = "pt" | "en";

export type RoomStatus = "waiting" | "playing" | "finished";

/**
 * The full lifecycle phase as sent in a snapshot. The server's internal
 * active phases are writing/voting/result/guess; waiting and finished are
 * derived from the room status.
 */
export type SnapshotPhase =
  | "waiting"
  | "writing"
  | "voting"
  | "result"
  | "guess"
  | "finished";

export type Winner = "civilians" | "mr_white";

/* ------------------------------------------------------------------ */
/* HTTP DTOs                                                           */
/* ------------------------------------------------------------------ */

export interface UserDTO {
  /** Verified GitHub numeric id as a string. Same value as githubId. */
  id: string;
  githubId: string;
  username: string;
  avatarUrl: string;
}

export interface LeaderboardEntryDTO {
  githubId: string;
  username: string;
  avatarUrl: string;
  gamesPlayed: number;
  gamesWonAsCivilian: number;
  gamesWonAsMrWhite: number;
  totalWins: number;
}

/** `GET /health` response. Routing check only. */
export interface HealthResponse {
  ok: true;
}

/** `POST /v1/session` response. A null leaderboard means ranking failed and can be retried. */
export interface SessionResponse {
  user: UserDTO;
  leaderboard: LeaderboardEntryDTO[] | null;
}

/** `POST /v1/rooms` request body. Language defaults to PT. */
export interface CreateRoomRequest {
  lang?: Language;
}

/** `POST /v1/rooms` response. */
export interface CreateRoomResponse {
  code: string;
}

/* ------------------------------------------------------------------ */
/* Socket client -> server                                             */
/* ------------------------------------------------------------------ */

/**
 * Gameplay actions carry the match, round and expected phase the client
 * observed. The server checks these after settling due time, so a held
 * action from an earlier round, match or phase is refused. Auth, leave_room
 * and sync do not carry a stamp.
 */
export interface GameplayStamp {
  matchId: string;
  round: number;
  phase: SnapshotPhase;
}

export interface AuthClientMessage {
  type: "auth";
  token: string;
}

export interface LeaveRoomClientMessage {
  type: "leave_room";
}

export interface StartGameClientMessage extends GameplayStamp {
  type: "start_game";
}

export interface ChatClientMessage extends GameplayStamp {
  type: "chat";
  message: string;
}

export interface TypingStartClientMessage extends GameplayStamp {
  type: "typing_start";
}

export interface TypingStopClientMessage extends GameplayStamp {
  type: "typing_stop";
}

export interface StartVoteClientMessage extends GameplayStamp {
  type: "start_vote";
}

export interface VoteClientMessage extends GameplayStamp {
  type: "vote";
  targetId: string;
}

export interface GuessWordClientMessage extends GameplayStamp {
  type: "guess_word";
  word: string;
}

/** Request a fresh snapshot after the webview was hidden. */
export interface SyncClientMessage {
  type: "sync";
}

export type ClientMessage =
  | AuthClientMessage
  | LeaveRoomClientMessage
  | StartGameClientMessage
  | ChatClientMessage
  | TypingStartClientMessage
  | TypingStopClientMessage
  | StartVoteClientMessage
  | VoteClientMessage
  | GuessWordClientMessage
  | SyncClientMessage;

/** Every accepted client action name, in the order the plan lists them. */
export const CLIENT_MESSAGE_TYPES = [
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
] as const;

export type ClientMessageType = (typeof CLIENT_MESSAGE_TYPES)[number];

/* ------------------------------------------------------------------ */
/* Socket server -> client                                             */
/* ------------------------------------------------------------------ */

export interface PlayerView {
  id: string;
  username: string;
  avatarUrl: string;
  isHost: boolean;
  isAlive: boolean;
  /** True only when the seat's current authenticated socket is bound. */
  connected: boolean;
}

export interface ClueView {
  id: string;
  playerId: string;
  username: string;
  avatarUrl: string;
  text: string;
  /** Server time in epoch milliseconds. */
  at: number;
}

export interface BallotView {
  voterId: string;
  targetId: string;
}

/** The one resolved vote, published only after resolution. */
export interface VoteResultView {
  round: number;
  eliminatedId: string;
  /** True when the eliminated seat was Mr. White. */
  captured: boolean;
  /** Every valid ballot cast before resolution, in voter order. */
  ballots: BallotView[];
}

/**
 * The private per-seat snapshot. It is the only room/game state message:
 * it replaces join, start, vote, result and round notifications. Each
 * viewer gets different role/word fields. Never spread stored state into
 * this object; build it field by field.
 */
export interface Snapshot {
  type: "snapshot";
  serverTime: number;
  matchId: string;
  code: string;
  language: Language;
  status: RoomStatus;
  phase: SnapshotPhase;
  round: number;
  /** Absolute phase deadline in server ms, or null when no phase runs. */
  deadline: number | null;
  hostId: string | null;
  maxPlayers: number;
  /** Ordered seats (join order), public fields only. */
  roster: PlayerView[];
  /** Recent clues, oldest to newest, bounded to CLUES_IN_SNAPSHOT. */
  clues: ClueView[];
  lastResult: VoteResultView | null;
  /** The viewer's own current ballot target, or null. */
  myVote: string | null;
  /** The viewer's own role. Null in the waiting room. */
  myRole: "civilian" | "mr_white" | null;
  /** The civilian word. Null for Mr. White until the match ends. */
  word: string | null;
  /** Public White identity. Set only after capture or at finish. */
  whiteId: string | null;
  winner: Winner | null;
}

export interface SnapshotMessage extends Snapshot {}

/** Sent once per current seat on the terminal transition. */
export interface GameEndMessage {
  type: "game_end";
  matchId: string;
  winner: Winner;
  word: string;
  whiteId: string;
  round: number;
  at: number;
  /** The resolved vote, in the same shape as Snapshot.lastResult. */
  lastResult: VoteResultView;
}

export interface ChatMessageEvent {
  type: "chat_message";
  message: ClueView;
}

export interface TypingEvent {
  type: "typing";
  userId: string;
  username: string;
}

export interface StopTypingEvent {
  type: "stop_typing";
  userId: string;
}

/**
 * Fixed error codes. The server never echoes the incoming frame, token or
 * raw exception, so clients map these codes to localized copy.
 */
export type ErrorCode =
  | "bad_request"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "room_full"
  | "not_in_room"
  | "wrong_phase"
  | "not_host"
  | "not_alive"
  | "invalid_target"
  | "already_voted"
  | "guess_not_allowed"
  | "flooded"
  | "room_gone"
  | "internal";

export interface ErrorMessage {
  type: "error";
  code: ErrorCode;
}

export type ServerMessage =
  | SnapshotMessage
  | GameEndMessage
  | ChatMessageEvent
  | TypingEvent
  | StopTypingEvent
  | ErrorMessage;

export const SERVER_MESSAGE_TYPES = [
  "snapshot",
  "game_end",
  "chat_message",
  "typing",
  "stop_typing",
  "error",
] as const;

export type ServerMessageType = (typeof SERVER_MESSAGE_TYPES)[number];
