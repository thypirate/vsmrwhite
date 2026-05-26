export interface User {
  id: string;
  username: string;
  avatarUrl: string;
  githubId: string;
}

export interface Player {
  id: string;
  username: string;
  avatarUrl: string;
  isHost: boolean;
  isAlive: boolean;
  status: "connected" | "in-lobby" | "in-game" | "disconnected";
}

export interface Room {
  code: string;
  players: Player[];
  hostId: string;
  status: "waiting" | "playing" | "finished";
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

export interface LeaderboardEntry {
  githubId: string;
  username: string;
  avatarUrl: string;
  gamesPlayed: number;
  gamesWonAsCivilian: number;
  gamesWonAsMrWhite: number;
  totalWins: number;
}

export type AppView = "loading" | "login" | "lobby" | "game";
