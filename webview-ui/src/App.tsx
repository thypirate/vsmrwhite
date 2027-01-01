import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  Language,
  ServerMessage,
  Snapshot,
} from "../../shared/protocol";
import { MrWhiteConnection } from "./connection";
import {
  connectionCopy,
  errorCopy,
  exitCopy,
  lobbyActionsBlocked,
  normalizeRoomCode,
  snapshotToRoom,
  viewAfterLogin,
} from "./lobby";
import {
  applyMatchMessage,
  createMatchState,
  type MatchState,
} from "./match";
import { vscode } from "./vscode";
import type {
  AppView,
  LeaderboardEntry,
  User,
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

type AppViewUpdate =
  | AppView
  | ((current: AppView) => AppView);

export function applySuccessfulLogin(
  snapshot: Snapshot | null,
  setView: (update: AppViewUpdate) => void,
): void {
  const hasRoom = snapshot !== null;
  setView((current) => viewAfterLogin(current, hasRoom));
}

export default function App() {
  const [view, setView] = useState<AppView>("loading");
  const [user, setUser] = useState<User | null>(null);
  const [match, setMatch] = useState<MatchState>(createMatchState);
  const [status, setStatus] =
    useState<ConnectionStatus>("disconnected");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [joining, setJoining] = useState(false);
  const [roomRetrying, setRoomRetrying] = useState(false);
  const [language, setLanguage] = useState<Language>("pt");
  const [leaderboard, setLeaderboard] =
    useState<LeaderboardEntry[] | null>([]);

  const connectionRef = useRef<MrWhiteConnection | null>(null);
  const snapshotRef = useRef<Snapshot | null>(null);
  const loginGenerationRef = useRef(0);
  const busyGenerationRef = useRef(0);

  const clearRoom = useCallback(() => {
    snapshotRef.current = null;
    setMatch(createMatchState());
    setBusy(false);
    setJoining(false);
    setRoomRetrying(false);
  }, []);

  const clearSession = useCallback(() => {
    setUser(null);
    setLeaderboard([]);
    clearRoom();
    setView("login");
    setStatus("disconnected");
  }, [clearRoom]);

  const applyServerMessage = useCallback(
    (message: ServerMessage) => {
      if (message.type === "snapshot") {
        snapshotRef.current = message;
        setMatch((current) => applyMatchMessage(current, message));
        setView(
          message.status === "waiting" ? "lobby" : "game",
        );
        setBusy(false);
        setJoining(false);
        setError(null);
        return;
      }
      if (message.type === "error") {
        setMatch((current) => applyMatchMessage(current, message));
        setError(errorCopy(message.code));
        return;
      }
      setMatch((current) => applyMatchMessage(current, message));
    },
    [],
  );

  useEffect(() => {
    const connection = new MrWhiteConnection(
      window.__MRWHITE_CONFIG__,
      {
        onMessage: applyServerMessage,
        onStatus: setStatus,
        onRoomRetrying: (retrying) => {
          setRoomRetrying(retrying);
        },
        onError: (code) => {
          setBusy(false);
          setError(errorCopy(code));
        },
        onRoomExit: (reason) => {
          setBusy(false);
          setJoining(false);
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
            if (reason === "denied") {
              setError((current) =>
                current ?? exitCopy(reason),
              );
            } else {
              setError(exitCopy(reason));
            }
            if (reason !== "logout") {
              setView(
                connectionRef.current?.isLoggedIn()
                  ? "lobby"
                  : "login",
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
        setError(null);
        const generation = ++loginGenerationRef.current;
        const session = await connection.login(message.token);
        if (generation !== loginGenerationRef.current) return;
        if (!session) {
          if (!connection.isLoggedIn()) setView("login");
          return;
        }
        setError(null);
        setUser(session.user);
        setLeaderboard(session.leaderboard);
        applySuccessfulLogin(
          snapshotRef.current,
          setView,
        );
        return;
      }
      if (message.type === "logged_out") {
        loginGenerationRef.current += 1;
        connection.logout();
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

  useEffect(() => {
    const handleVisibility = () => {
      if (
        document.visibilityState === "visible" &&
        snapshotRef.current
      ) {
        connectionRef.current?.sync();
      }
    };
    document.addEventListener("visibilitychange", handleVisibility);
    return () =>
      document.removeEventListener(
        "visibilitychange",
        handleVisibility,
      );
  }, []);

  const refreshSession = useCallback(async () => {
    if (!connectionRef.current) return;
    const generation = ++busyGenerationRef.current;
    setBusy(true);
    const session = await connectionRef.current.refreshSession();
    if (generation === busyGenerationRef.current) setBusy(false);
    if (!session) return;
    setUser(session.user);
    setLeaderboard(session.leaderboard);
    setError(
      session.leaderboard === null
        ? errorCopy("leaderboard_failed")
        : null,
    );
  }, []);

  const snapshot = match.snapshot;
  const room = useMemo(
    () => (snapshot ? snapshotToRoom(snapshot) : null),
    [snapshot],
  );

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
      return (
        connectionRef.current?.send({
          type: action,
          matchId: current.matchId,
          round: current.round,
          phase: current.phase,
        }) ?? false
      );
    },
    [],
  );

  const sync = useCallback(() => {
    connectionRef.current?.sync();
  }, []);

  const createRoom = useCallback(async () => {
    if (
      !connectionRef.current ||
      lobbyActionsBlocked(busy, joining)
    ) {
      return;
    }
    const generation = ++busyGenerationRef.current;
    setBusy(true);
    setError(null);
    const code = await connectionRef.current.createRoom(language);
    if (code && connectionRef.current.connectRoom(code)) {
      setJoining(true);
    }
    if (generation === busyGenerationRef.current) setBusy(false);
  }, [busy, joining, language]);

  const joinRoom = useCallback((value: string) => {
    if (lobbyActionsBlocked(busy, joining)) return;
    const code = normalizeRoomCode(value);
    if (!code || !connectionRef.current) {
      setError("Enter a complete six-character room code.");
      return;
    }
    setError(null);
    if (connectionRef.current.connectRoom(code)) {
      setJoining(true);
    }
  }, [busy, joining]);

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
        joining={joining}
        roomRetrying={roomRetrying}
        connectionNotice={room ? connectionCopy(status) : null}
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
        onCancelJoin={() => {
          connectionRef.current?.leaveRoom();
          setJoining(false);
          setRoomRetrying(false);
          setBusy(false);
          setError(null);
        }}
      />
    );
  }

  if (view === "game" && user && room && snapshot) {
    return (
      <GameRoom
        user={user}
        room={room}
        snapshot={snapshot}
        match={match}
        error={error}
        connectionNotice={connectionCopy(status)}
        onSendMessage={(message) =>
          connectionRef.current?.send({
            type: "chat",
            matchId: snapshot.matchId,
            round: snapshot.round,
            phase: snapshot.phase,
            message,
          }) ?? false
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
          (connectionRef.current?.send({
            type: "guess_word",
            matchId: snapshot.matchId,
            round: snapshot.round,
            phase: snapshot.phase,
            word,
          }) ?? false)
        }
        onStartVote={() => sendStamped("start_vote")}
        onBackToLobby={() => {
          connectionRef.current?.leaveRoom();
          clearRoom();
          setView("lobby");
          void refreshSession();
        }}
        onSync={sync}
        onLeave={() => {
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
