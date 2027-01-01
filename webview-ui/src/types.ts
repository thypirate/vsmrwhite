import type {
  ClueView,
  LeaderboardEntryDTO,
  PlayerView,
  RoomStatus,
  UserDTO,
} from "../../shared/protocol";

export type User = UserDTO;
export type Player = PlayerView;
export type LeaderboardEntry = LeaderboardEntryDTO;

export interface Room {
  code: string;
  players: Player[];
  hostId: string | null;
  status: RoomStatus;
  maxPlayers: number;
}

export interface ChatMessage {
  id: string;
  userId: string;
  username: string;
  avatarUrl: string;
  content: string;
  timestamp: string;
  type: "message" | "system";
}

export type GamePhase = "start" | "vote" | "result";

export interface GameState {
  phase: GamePhase;
  round: number;
  word: string | null;
  isMrWhite: boolean;
  messages: ChatMessage[];
  typingUsers: { id: string; username: string }[];
  votes: Record<string, string>;
  eliminatedPlayer: Player | null;
  isMrWhiteRevealed: boolean;
  winner: "civilians" | "mr_white" | null;
  revealedWord: string | null;
  timerDuration: number;
}

export interface SnapshotClues {
  clues: ClueView[];
}

export type AppView = "loading" | "login" | "lobby" | "game";
