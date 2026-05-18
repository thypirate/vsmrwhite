import React, { useState, useEffect, useRef, useCallback } from "react";
import { vscode } from "./vscode";
import { User, Room, GameState, AppView } from "./types";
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
};

export default function App() {
  const [view, setView] = useState<AppView>("loading");
  const [user, setUser] = useState<User | null>(null);
  const [room, setRoom] = useState<Room | null>(null);
  const [gameState, setGameState] = useState<GameState>(DEFAULT_GAME_STATE);
  const [status, setStatus] = useState<ConnectionStatus>("disconnected");
  const [error, setError] = useState<string | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const tokenRef = useRef<string | null>(null);
  const reconnectTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const authTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Always-current view for use inside stale closures (ws callbacks)
  const viewRef = useRef<AppView>("loading");

  useEffect(() => {
    viewRef.current = view;
  }, [view]);

  const clearAuthTimeout = () => {
    if (authTimeoutRef.current) {
      clearTimeout(authTimeoutRef.current);
      authTimeoutRef.current = null;
    }
  };

  const send = useCallback((msg: object) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(msg));
    }
  }, []);

  const connect = useCallback((token: string) => {
    if (reconnectTimer.current) {
      clearTimeout(reconnectTimer.current);
      reconnectTimer.current = null;
    }
    clearAuthTimeout();

    if (wsRef.current && wsRef.current.readyState !== WebSocket.CLOSED) {
      wsRef.current.close();
    }

    setStatus("connecting");
    const url = window.__SERVER_URL__ || "ws://localhost:3002";
    const ws = new WebSocket(url);
    wsRef.current = ws;

    // If auth_success/auth_error doesn't arrive in 10s, bail to login
    authTimeoutRef.current = setTimeout(() => {
      if (wsRef.current === ws) {
        ws.close();
        setStatus("error");
        setError("Connection timed out. Is the server running on " + url + "?");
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
          tokenRef.current = null; // stop reconnect loop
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
          });
          setView("game");
          break;

        case "game_rejoined":
          setRoom(msg.room as Room);
          setGameState({
            ...DEFAULT_GAME_STATE,
            phase: "start",
            round: msg.round as number,
            word: msg.word as string | null,
            isMrWhite: msg.isMrWhite as boolean,
            messages: msg.messages as GameState["messages"],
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
          setGameState((prev) => ({ ...prev, phase: "vote" }));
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

        case "error":
          setError(msg.message as string);
          break;
      }
    };

    ws.onerror = () => {
      clearAuthTimeout();
      setStatus("error");
      setError(
        "Cannot reach the game server at " + url + ". Make sure it is running.",
      );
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
          if (tokenRef.current) connect(tokenRef.current);
        }, 3000);
      }
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Listen for the GitHub token sent by the VS Code extension
  useEffect(() => {
    const handler = (event: MessageEvent) => {
      const msg = event.data as Record<string, unknown>;
      if (msg.type === "github_token") {
        tokenRef.current = msg.token as string;
        connect(msg.token as string);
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
        onCreateRoom={() => send({ type: "create_room" })}
        onJoinRoom={(code) => send({ type: "join_room", roomCode: code })}
        onLeaveRoom={() => {

          send({ type: "leave_room" });
          setRoom(null);
        }}
        onStartGame={() => send({ type: "start_game" })}
        onLogout={() => {

          wsRef.current?.close();
          tokenRef.current = null;
          vscode.postMessage({ type: "logout" });
          setView("login");
          setUser(null);
          setRoom(null);
        }}
        error={error}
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
        onSendMessage={(msg) => send({ type: "chat", message: msg })}
        onTypingStart={() => send({ type: "typing_start" })}
        onTypingStop={() => send({ type: "typing_stop" })}
        onVote={(targetId) => send({ type: "vote", targetId })}
        onGuessWord={(word) => send({ type: "guess_word", word })}
        onStartVote={() => send({ type: "start_vote" })}
        onBackToLobby={() => {

          send({ type: "leave_room" });
          setRoom(null);
          setView("lobby");
        }}
      />
    );
  }

  return null;
}
