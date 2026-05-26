import React, { useState, useEffect, useRef, useCallback } from "react";
import { vscode } from "./vscode";
import { User, Room, GameState, AppView, LeaderboardEntry } from "./types";
import Login from "./components/Login";
import Lobby from "./components/Lobby";
import GameRoom from "./components/GameRoom";
import "./styles.css";

declare global {
  interface Window {
    __SERVER_URL__: string;
  }
}

type ConnectionStatus = "disconnected" | "connecting" | "connected" | "error";

const DEFAULT_GAME_STATE: GameState = {
  phase: "start",
  round: 1,
  word: null,
  isMrWhite: false,
  messages: [],
  typingUsers: [],
  votes: {},
  eliminatedPlayer: null,
  isMrWhiteRevealed: false,
  winner: null,
  revealedWord: null,
  timerDuration: 40,
};

export default function App() {
  const [view, setView] = useState<AppView>("loading");
  const [user, setUser] = useState<User | null>(null);
  const [room, setRoom] = useState<Room | null>(null);
  const [gameState, setGameState] = useState<GameState>(DEFAULT_GAME_STATE);
  const [status, setStatus] = useState<ConnectionStatus>("disconnected");
  const [error, setError] = useState<string | null>(null);
  const [language, setLanguage] = useState<"pt" | "en">("pt");
  const [leaderboard, setLeaderboard] = useState<LeaderboardEntry[]>([]);

  const wsRef = useRef<WebSocket | null>(null);
  const tokenRef = useRef<string | null>(null);
  const reconnectTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const authTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Always-current view for use inside stale closures (ws callbacks)
  const viewRef = useRef<AppView>("loading");
  const send = useRef((msg: object) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(msg));
    }
  });

  useEffect(() => {
    viewRef.current = view;
  }, [view]);

  const clearAuthTimeout = () => {
    if (authTimeoutRef.current) {
      clearTimeout(authTimeoutRef.current);
      authTimeoutRef.current = null;
    }
  };

  const connect = useRef((token: string) => {
    if (reconnectTimer.current) {
      clearTimeout(reconnectTimer.current);
      reconnectTimer.current = null;
    }
    clearAuthTimeout();

    if (wsRef.current && wsRef.current.readyState !== WebSocket.CLOSED) {
      wsRef.current.close();
    }

    setStatus("connecting");
    const url = window.__SERVER_URL__ || "ws://localhost:3001";
    const ws = new WebSocket(url);
    wsRef.current = ws;

    // If auth_success/auth_error doesn't arrive in 10s, bail to login
    authTimeoutRef.current = setTimeout(() => {
      if (wsRef.current === ws) {
        ws.close();
        setStatus("error");
        setError("Connection timed out");
        setView("login");
        tokenRef.current = null;
      }
    }, 10_000);

    ws.onopen = () => ws.send(JSON.stringify({ type: "auth", token }));

    ws.onmessage = (event) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(event.data as string);
      } catch {
        return;
      }

      switch (msg.type) {
        case "auth_success":
          clearAuthTimeout();
          setUser(msg.user as User);
          setStatus("connected");
          setView("lobby");
          setError(null);
          break;

        case "auth_error":
          clearAuthTimeout();
          setStatus("error");
          setError(msg.message as string);
          setView("login");
          tokenRef.current = null;
          break;

        case "room_joined":
        case "room_updated":
          setRoom(msg.room as Room);
          setView((v) => (v === "game" ? "game" : "lobby"));
          break;

        case "game_started":
          setGameState({
            ...DEFAULT_GAME_STATE,
            phase: "start",
            round: msg.round as number,
            word: msg.word as string | null,
            isMrWhite: msg.isMrWhite as boolean,
            timerDuration: (msg.timerDuration as number) ?? 40,
          });
          setView("game");
          break;

        case "chat_message":
          setGameState((prev) => ({
            ...prev,
            messages: [
              ...prev.messages,
              msg.message as GameState["messages"][0],
            ],
          }));
          break;

        case "typing":
          setGameState((prev) => {
            if (prev.typingUsers.find((u) => u.id === msg.userId)) return prev;
            return {
              ...prev,
              typingUsers: [
                ...prev.typingUsers,
                { id: msg.userId as string, username: msg.username as string },
              ],
            };
          });
          break;

        case "stop_typing":
          setGameState((prev) => ({
            ...prev,
            typingUsers: prev.typingUsers.filter((u) => u.id !== msg.userId),
          }));
          break;

        case "vote_phase":
          setGameState((prev) => ({
            ...prev,
            phase: "vote",
            timerDuration: (msg.timerDuration as number) ?? 60,
          }));
          break;

        case "vote_result":
          setGameState((prev) => ({
            ...prev,
            phase: "result",
            eliminatedPlayer:
              msg.eliminatedPlayer as GameState["eliminatedPlayer"],
            isMrWhiteRevealed: msg.isMrWhite as boolean,
            votes: msg.votes as Record<string, string>,
          }));
          setRoom(msg.room as Room);
          break;

        case "game_end":
          setGameState((prev) => ({
            ...prev,
            phase: "result",
            winner: msg.winner as "civilians" | "mr_white",
            revealedWord: msg.word as string,
          }));
          break;

        case "leaderboard_data":
          setLeaderboard(msg.leaderboard as LeaderboardEntry[]);
          break;

        case "error":
          setError(msg.message as string);
          break;
      }
    };

    ws.onerror = () => {
      clearAuthTimeout();
      setStatus("error");
      setError("Cannot reach the game server. Make sure it is running.");
      // Always go back to login so the user isn't stuck on a spinner
      setView("login");
      tokenRef.current = null; // stop reconnect loop
    };

    ws.onclose = () => {
      clearAuthTimeout();
      setStatus("disconnected");
      // Only auto-reconnect when the user is actively in a room/game, not on
      // the login or loading screen (uses viewRef to avoid stale closure)
      const currentView = viewRef.current;
      if (
        tokenRef.current &&
        currentView !== "login" &&
        currentView !== "loading"
      ) {
        reconnectTimer.current = setTimeout(() => {
          if (tokenRef.current) connect.current(tokenRef.current);
        }, 3000);
      }
    };
  });

  // Listen for the GitHub token sent by the VS Code extension
  useEffect(() => {
    const handler = (event: MessageEvent) => {
      const msg = event.data as Record<string, unknown>;
      if (msg.type === "github_token") {
        tokenRef.current = msg.token as string;
        connect.current(msg.token as string);
      }
      if (msg.type === "logged_out") {
        tokenRef.current = null;
        setView("login");
        setUser(null);
        setRoom(null);
      }
    };
    window.addEventListener("message", handler);
    return () => window.removeEventListener("message", handler);
  }, [connect]);

  // Fetch leaderboard each time we enter the lobby
  useEffect(() => {
    if (view === "lobby") send.current({ type: "get_leaderboard" });
  }, [view, send]);

  // Fall back to login if no token arrives within 2s
  useEffect(() => {
    const t = setTimeout(
      () => setView((v) => (v === "loading" ? "login" : v)),
      2000,
    );
    return () => clearTimeout(t);
  }, []);

  // Cleanup on unmount
  useEffect(
    () => () => {
      if (reconnectTimer.current) clearTimeout(reconnectTimer.current);
      clearAuthTimeout();
    },
    [],
  );

  if (view === "loading") {
    return (
      <div className="center-screen">
        <div className="spinner" />
        <p className="muted">Connecting…</p>
      </div>
    );
  }

  if (view === "login") {
    return (
      <Login
        onLogin={() => vscode.postMessage({ type: "request_login" })}
        error={error}
        status={status}
      />
    );
  }

  if (view === "lobby") {
    return (
      <Lobby
        user={user!}
        room={room}
        leaderboard={leaderboard}
        onCreateRoom={() =>
          send.current({ type: "create_room", lang: language })
        }
        onJoinRoom={(code) =>
          send.current({ type: "join_room", roomCode: code })
        }
        onLeaveRoom={() => {
          send.current({ type: "leave_room" });
          setRoom(null);
        }}
        onStartGame={() => send.current({ type: "start_game" })}
        onLogout={() => {
          wsRef.current?.close();
          tokenRef.current = null;
          vscode.postMessage({ type: "logout" });
          setView("login");
          setUser(null);
          setRoom(null);
        }}
        error={error}
        language={language}
        onLanguageChange={(lang) => setLanguage(lang)}
      />
    );
  }

  if (view === "game") {
    return (
      <GameRoom
        user={user!}
        room={room!}
        gameState={gameState}
        setGameState={setGameState}
        onSendMessage={(msg) => send.current({ type: "chat", message: msg })}
        onTypingStart={() => send.current({ type: "typing_start" })}
        onTypingStop={() => send.current({ type: "typing_stop" })}
        onVote={(targetId) => send.current({ type: "vote", targetId })}
        onGuessWord={(word) => send.current({ type: "guess_word", word })}
        onStartVote={() => send.current({ type: "start_vote" })}
        onBackToLobby={() => {
          send.current({ type: "leave_room" });
          setRoom(null);
          setView("lobby");
        }}
      />
    );
  }

  return null;
}
