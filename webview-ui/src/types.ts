import type {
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

export type AppView = "loading" | "login" | "lobby" | "game";
