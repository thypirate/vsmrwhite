import React, { useState } from "react";
import { User, Room } from "../types";

interface LobbyProps {
  user: User;
  room: Room | null;
  error: string | null;
  language: "pt" | "en";
  onCreateRoom: () => void;
  onJoinRoom: (code: string) => void;
  onLeaveRoom: () => void;
  onStartGame: () => void;
  onLogout: () => void;
  onLanguageChange: (lang: "pt" | "en") => void;
}

export default function Lobby({
  user,
  room,
  error,
  language,
  onCreateRoom,
  onJoinRoom,
  onLeaveRoom,
  onStartGame,
  onLogout,
  onLanguageChange,
}: LobbyProps) {
  const [joinCode, setJoinCode] = useState("");
  const isHost = room?.hostId === user.id;
  const canStart = !!room && room.players.length >= 3 && isHost;

  // update player join lobby
  React.useEffect(() => {}, [room]);

  return (
    <div className="lobby-container">
      <header className="lobby-header">
        <div className="user-chip">
          <img src={user.avatarUrl} alt={user.username} className="avatar-sm" />
          <span>{user.username}</span>
        </div>
        <button
          className="btn-ghost"
          onClick={() => onLanguageChange(language === "pt" ? "en" : "pt")}
        >
          {language === "pt" ? "PT" : "EN"}
        </button>
        <button className="btn-ghost" onClick={onLogout}>
          Sign out
        </button>
      </header>

      {error && <div className="error-banner">{error}</div>}

      {!room ? (
        <div className="lobby-actions">
          <h2>Play Mr. White</h2>
          <button className="btn-primary full-width" onClick={onCreateRoom}>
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
                setJoinCode(e.target.value.toUpperCase().slice(0, 12))
              }
              onKeyDown={(e) =>
                e.key === "Enter" &&
                joinCode.length >= 4 &&
                onJoinRoom(joinCode)
              }
              maxLength={12}
            />
            <button
              className="btn-secondary"
              onClick={() => onJoinRoom(joinCode)}
              disabled={joinCode.length < 4}
            >
              Join
            </button>
          </div>
        </div>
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
                <img
                  src={player.avatarUrl}
                  alt={player.username}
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
                disabled={!canStart}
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
