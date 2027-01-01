import React, { useState } from "react";
import { User, Room, LeaderboardEntry } from "../types";
import {
  joinRetryCopy,
  lobbyActionsBlocked,
  normalizeRoomCode,
} from "../lobby";
import Avatar from "./Avatar";

interface LobbyProps {
  user: User;
  room: Room | null;
  leaderboard: LeaderboardEntry[] | null;
  error: string | null;
  busy: boolean;
  joining: boolean;
  roomRetrying: boolean;
  connectionNotice: string | null;
  language: "pt" | "en";
  onCreateRoom: () => void;
  onJoinRoom: (code: string) => void;
  onLeaveRoom: () => void;
  onStartGame: () => void;
  onLogout: () => void;
  onLanguageChange: (lang: "pt" | "en") => void;
  onRefreshLeaderboard: () => void;
  onCancelJoin: () => void;
}

export default function Lobby({
  user,
  room,
  leaderboard,
  error,
  busy,
  joining,
  roomRetrying,
  connectionNotice,
  language,
  onCreateRoom,
  onJoinRoom,
  onLeaveRoom,
  onStartGame,
  onLogout,
  onLanguageChange,
  onRefreshLeaderboard,
  onCancelJoin,
}: LobbyProps) {
  const [joinCode, setJoinCode] = useState("");
  const isHost = room?.hostId === user.id;
  const canStart = !!room && room.players.length >= 3 && isHost;
  const validJoinCode = normalizeRoomCode(joinCode);
  const actionsBlocked = lobbyActionsBlocked(busy, joining);

  return (
    <div className="lobby-container">
      <header className="lobby-header">
        <div className="user-chip">
          <Avatar
            url={user.avatarUrl}
            username={user.username}
            className="avatar-sm"
          />
          <span>{user.username}</span>
        </div>
        <button
          className="btn-ghost"
          onClick={() => onLanguageChange(language === "pt" ? "en" : "pt")}
        >
          {language === "pt" ? "PT" : "EN"}
        </button>
        <button
          className="btn-ghost"
          onClick={onRefreshLeaderboard}
          disabled={actionsBlocked}
        >
          Refresh
        </button>
        <button className="btn-ghost" onClick={onLogout}>
          Sign out
        </button>
      </header>

      {error && <div className="error-banner">{error}</div>}

      {joining && (
        <div className="connection-banner">
          <span>
            {roomRetrying ? joinRetryCopy() : "Joining room…"}
          </span>
          <button className="btn-ghost" onClick={onCancelJoin}>
            Cancel
          </button>
        </div>
      )}

      {room && connectionNotice && (
        <div className="connection-banner">
          <span>{connectionNotice}</span>
          <button className="btn-ghost" onClick={onLeaveRoom}>
            Leave
          </button>
        </div>
      )}

      {!room ? (
        <>
          <div className="lobby-actions">
            <h2>Play Mr. White</h2>
            <button
              className="btn-primary full-width"
              onClick={onCreateRoom}
              disabled={actionsBlocked}
            >
              Create Room
            </button>
            <div className="divider">
              <span>or join one</span>
            </div>
            <div className="join-row">
              <input
                className="input"
                type="text"
                placeholder="Room code"
                value={joinCode}
                onChange={(e) =>
                  setJoinCode(e.target.value.toUpperCase().slice(0, 6))
                }
                onKeyDown={(e) =>
                  e.key === "Enter" &&
                  !actionsBlocked &&
                  validJoinCode &&
                  onJoinRoom(validJoinCode)
                }
                maxLength={6}
              />
              <button
                className="btn-secondary"
                onClick={() => validJoinCode && onJoinRoom(validJoinCode)}
                disabled={!validJoinCode || actionsBlocked}
              >
                Join
              </button>
            </div>
          </div>

          {leaderboard === null ? (
            <div className="leaderboard leaderboard-empty">
              <p>Scores could not load.</p>
              <button
                className="btn-secondary"
                onClick={onRefreshLeaderboard}
                disabled={actionsBlocked}
              >
                Retry
              </button>
            </div>
          ) : leaderboard.length > 0 ? (
            <div className="leaderboard">
              <h3 className="leaderboard-title">Top 10</h3>
              <table className="leaderboard-table">
                <thead>
                  <tr>
                    <th>#</th>
                    <th>Player</th>
                    <th>Wins</th>
                    <th>Games</th>
                  </tr>
                </thead>
                <tbody>
                  {leaderboard.slice(0, 10).map((entry, i) => (
                    <tr key={entry.githubId} className={entry.githubId === user.githubId ? "leaderboard-me" : ""}>
                      <td className="leaderboard-rank">{i + 1}</td>
                      <td className="leaderboard-player">
                        <Avatar
                          url={entry.avatarUrl}
                          username={entry.username}
                          className="avatar-xs"
                        />
                        <span>{entry.username}</span>
                      </td>
                      <td>{entry.totalWins}</td>
                      <td className="muted">{entry.gamesPlayed}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </>
      ) : (
        <div className="room-view">
          <div className="room-code-row">
            <div>
              <p className="room-label">Room code</p>
              <code className="room-code">{room.code}</code>
            </div>
            <span className="player-count">
              {room.players.length} / {room.maxPlayers}
            </span>
          </div>

          <ul className="player-list">
            {room.players.map((player) => (
              <li key={player.id} className="player-item">
                <Avatar
                  url={player.avatarUrl}
                  username={player.username}
                  className="avatar-sm"
                />
                <span className="player-name">{player.username}</span>
                {player.isHost && <span className="badge-host">Host</span>}
                {player.id === user.id && (
                  <span className="badge-you">You</span>
                )}
              </li>
            ))}
          </ul>

          {room.players.length < 3 && (
            <p className="hint">Need at least 3 players to start</p>
          )}

          <div className="room-actions">
            {isHost ? (
              <button
                className="btn-primary full-width"
                onClick={onStartGame}
                disabled={!canStart || busy}
              >
                Start Game
              </button>
            ) : (
              <p className="hint">Waiting for the host to start…</p>
            )}
            <button className="btn-ghost btn-danger" onClick={onLeaveRoom}>
              Leave Room
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
