import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  GameEndMessage,
  Language,
  ServerMessage,
  Snapshot,
} from "../../shared/protocol";
import { MrWhiteConnection } from "./connection";
import { errorCopy, normalizeRoomCode, snapshotToRoom } from "./lobby";
import { vscode } from "./vscode";
import {
  type AppView,
  type ChatMessage,
  type GameState,
  type LeaderboardEntry,
  type User,
} from "./types";
import Login from "./components/Login";
import Lobby from "./components/Lobby";
import GameRoom from "./components/GameRoom";
import "./styles.css";

declare global {
  interface Window {
    __MRWHITE_CONFIG__: {
      httpOrigin: string;
      wsOrigin: string;
    };
  }
}

type ConnectionStatus =
  | "disconnected"
  | "connecting"
  | "connected"
  | "error";

interface TypingUser {
  id: string;
  username: string;
}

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
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [gameEnd, setGameEnd] = useState<GameEndMessage | null>(null);
  const [extraClues, setExtraClues] = useState<ChatMessage[]>([]);
  const [typingUsers, setTypingUsers] = useState<TypingUser[]>([]);
  const [status, setStatus] =
    useState<ConnectionStatus>("disconnected");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [language, setLanguage] = useState<Language>("pt");
  const [leaderboard, setLeaderboard] =
    useState<LeaderboardEntry[] | null>([]);

  const connectionRef = useRef<MrWhiteConnection | null>(null);
  const tokenRef = useRef<string | null>(null);
  const snapshotRef = useRef<Snapshot | null>(null);

  const clearRoom = useCallback(() => {
    snapshotRef.current = null;
    setSnapshot(null);
    setGameEnd(null);
    setExtraClues([]);
    setTypingUsers([]);
  }, []);

  const clearSession = useCallback(() => {
    tokenRef.current = null;
    setUser(null);
    setLeaderboard([]);
    clearRoom();
    setView("login");
    setStatus("disconnected");
  }, [clearRoom]);

  const applyServerMessage = useCallback(
    (message: ServerMessage) => {
      switch (message.type) {
        case "snapshot": {
          const previous = snapshotRef.current;
          if (!previous || previous.matchId !== message.matchId) {
            setGameEnd(null);
            setExtraClues([]);
          }
          snapshotRef.current = message;
          setSnapshot(message);
          setTypingUsers([]);
          setBusy(false);
          setError(null);
          setView(
            message.status === "waiting" ? "lobby" : "game",
          );
          break;
        }
        case "game_end":
          if (
            snapshotRef.current &&
            snapshotRef.current.matchId === message.matchId
          ) {
            setGameEnd(message);
          }
          break;
        case "chat_message":
          setExtraClues((current) =>
            current.some((clue) => clue.id === message.message.id)
              ? current
              : [
                  ...current,
                  {
                    id: message.message.id,
                    userId: message.message.playerId,
                    username: message.message.username,
                    avatarUrl: message.message.avatarUrl,
                    content: message.message.text,
                    timestamp: new Date(message.message.at).toISOString(),
                    type: "message",
                  },
                ],
          );
          break;
        case "typing":
          setTypingUsers((current) =>
            current.some((player) => player.id === message.userId)
              ? current
              : [
                  ...current,
                  { id: message.userId, username: message.username },
                ],
          );
          break;
        case "stop_typing":
          setTypingUsers((current) =>
            current.filter((player) => player.id !== message.userId),
          );
          break;
        case "error":
          setError(errorCopy(message.code));
          break;
      }
    },
    [],
  );

  useEffect(() => {
    const connection = new MrWhiteConnection(
      window.__MRWHITE_CONFIG__,
      {
        onMessage: applyServerMessage,
        onStatus: setStatus,
        onError: (code) => {
          setBusy(false);
          setError(errorCopy(code));
        },
        onRoomExit: (reason) => {
          setBusy(false);
          if (
            reason === "leave" ||
            reason === "logout" ||
            reason === "denied" ||
            reason === "gone" ||
            reason === "flooded" ||
            reason === "replaced" ||
            reason === "exhausted"
          ) {
            clearRoom();
            if (reason !== "logout") {
              setView(tokenRef.current ? "lobby" : "login");
            }
            if (reason === "replaced") {
              setError(
                "This seat is open in another window. Join again to take it back.",
              );
            }
          }
        },
        onTokenCleared: () => clearSession(),
      },
    );
    connectionRef.current = connection;

    const handleMessage = async (event: MessageEvent) => {
      const message = event.data as Record<string, unknown>;
      if (
        message.type === "github_token" &&
        typeof message.token === "string"
      ) {
        tokenRef.current = message.token;
        setStatus("connecting");
        setError(null);
        const session = await connection.login(message.token);
        if (!session || tokenRef.current !== message.token) return;
        setUser(session.user);
        setLeaderboard(session.leaderboard);
        clearRoom();
        setView("lobby");
        setStatus("disconnected");
        return;
      }
      if (message.type === "logged_out") {
        clearSession();
        return;
      }
      if (message.type === "server_not_configured") {
        setView("login");
        setStatus("disconnected");
        setError("The game server is not configured for this build.");
      }
    };

    window.addEventListener("message", handleMessage);
    vscode.postMessage({ type: "ready" });

    const fallback = setTimeout(
      () => setView((current) => (current === "loading" ? "login" : current)),
      2_000,
    );

    return () => {
      clearTimeout(fallback);
      window.removeEventListener("message", handleMessage);
      connection.dispose();
      connectionRef.current = null;
    };
  }, [applyServerMessage, clearRoom, clearSession]);

  const refreshSession = useCallback(async () => {
    const token = tokenRef.current;
    if (!token || !connectionRef.current) return;
    setBusy(true);
    const session = await connectionRef.current.login(token);
    setBusy(false);
    if (!session || tokenRef.current !== token) return;
    setUser(session.user);
    setLeaderboard(session.leaderboard);
    setError(
      session.leaderboard === null
        ? errorCopy("leaderboard_failed")
        : null,
    );
  }, []);

  const room = useMemo(
    () => (snapshot ? snapshotToRoom(snapshot) : null),
    [snapshot],
  );

  const gameState = useMemo<GameState>(() => {
    if (!snapshot || !room) return DEFAULT_GAME_STATE;
    const eliminated = snapshot.lastResult
      ? room.players.find(
          (player) =>
            player.id === snapshot.lastResult?.eliminatedId,
        ) ?? null
      : null;
    const snapshotMessages: ChatMessage[] = snapshot.clues.map((clue) => ({
      id: clue.id,
      userId: clue.playerId,
      username: clue.username,
      avatarUrl: clue.avatarUrl,
      content: clue.text,
      timestamp: new Date(clue.at).toISOString(),
      type: "message",
    }));
    const messages = [
      ...new Map(
        [...snapshotMessages, ...extraClues].map((clue) => [
          clue.id,
          clue,
        ]),
      ).values(),
    ];
    const phase =
      snapshot.phase === "voting"
        ? "vote"
        : snapshot.phase === "writing"
          ? "start"
          : "result";
    const winner = gameEnd?.winner ?? snapshot.winner;
    return {
      phase,
      round: snapshot.round,
      word: snapshot.word,
      isMrWhite: snapshot.myRole === "mr_white",
      messages,
      typingUsers,
      votes: snapshot.lastResult
        ? Object.fromEntries(
            snapshot.lastResult.ballots.map((ballot) => [
              ballot.voterId,
              ballot.targetId,
            ]),
          )
        : {},
      eliminatedPlayer: eliminated,
      isMrWhiteRevealed:
        snapshot.lastResult?.captured ?? snapshot.whiteId !== null,
      winner,
      revealedWord: winner
        ? (gameEnd?.word ?? snapshot.word)
        : null,
      timerDuration:
        snapshot.deadline === null
          ? 0
          : Math.max(
              0,
              Math.ceil(
                (snapshot.deadline - snapshot.serverTime) / 1_000,
              ),
            ),
    };
  }, [extraClues, gameEnd, room, snapshot, typingUsers]);

  const sendStamped = useCallback(
    (
      action:
        | "start_game"
        | "typing_start"
        | "typing_stop"
        | "start_vote",
    ) => {
      const current = snapshotRef.current;
      if (!current) return false;
      return connectionRef.current?.send({
        type: action,
        matchId: current.matchId,
        round: current.round,
        phase: current.phase,
      }) ?? false;
    },
    [],
  );

  const createRoom = useCallback(async () => {
    if (!connectionRef.current) return;
    setBusy(true);
    setError(null);
    const code = await connectionRef.current.createRoom(language);
    if (code) {
      connectionRef.current.connectRoom(code);
    } else {
      setBusy(false);
    }
  }, [language]);

  const joinRoom = useCallback((value: string) => {
    const code = normalizeRoomCode(value);
    if (!code || !connectionRef.current) {
      setError("Enter a complete six-character room code.");
      return;
    }
    setBusy(true);
    setError(null);
    connectionRef.current.connectRoom(code);
  }, []);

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

  if (view === "lobby" && user) {
    return (
      <Lobby
        user={user}
        room={room}
        leaderboard={leaderboard}
        busy={busy}
        error={error}
        language={language}
        onCreateRoom={createRoom}
        onJoinRoom={joinRoom}
        onLeaveRoom={() => {
          connectionRef.current?.leaveRoom();
          clearRoom();
          setView("lobby");
          void refreshSession();
        }}
        onStartGame={() => {
          sendStamped("start_game");
        }}
        onLogout={() => {
          connectionRef.current?.logout();
          clearSession();
          vscode.postMessage({ type: "logout" });
        }}
        onRefreshLeaderboard={refreshSession}
        onLanguageChange={setLanguage}
      />
    );
  }

  if (view === "game" && user && room && snapshot) {
    return (
      <GameRoom
        user={user}
        room={room}
        gameState={gameState}
        setGameState={() => undefined}
        onSendMessage={(message) =>
          connectionRef.current?.send({
            type: "chat",
            matchId: snapshot.matchId,
            round: snapshot.round,
            phase: snapshot.phase,
            message,
          })
        }
        onTypingStart={() => sendStamped("typing_start")}
        onTypingStop={() => sendStamped("typing_stop")}
        onVote={(targetId) =>
          connectionRef.current?.send({
            type: "vote",
            matchId: snapshot.matchId,
            round: snapshot.round,
            phase: snapshot.phase,
            targetId,
          })
        }
        onGuessWord={(word) =>
          connectionRef.current?.send({
            type: "guess_word",
            matchId: snapshot.matchId,
            round: snapshot.round,
            phase: snapshot.phase,
            word,
          })
        }
        onStartVote={() => sendStamped("start_vote")}
        onBackToLobby={() => {
          connectionRef.current?.leaveRoom();
          clearRoom();
          setView("lobby");
          void refreshSession();
        }}
      />
    );
  }

  return null;
}
