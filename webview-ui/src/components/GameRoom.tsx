import React, { useEffect, useRef, useState } from "react";
import { CLUE_MAX_LENGTH, type Snapshot } from "../../../shared/protocol";
import {
  activeTypingUsers,
  clueAfterSend,
  clueText,
  countdownMilliseconds,
  guessSnapshotAfterError,
  guessSnapshotAfterSend,
  guessText,
  shouldAllowGuess,
  shouldClearTypingTimer,
  shouldSendTypingStop,
  type MatchState,
} from "../match";
import type { Player, Room, User } from "../types";
import Avatar from "./Avatar";

interface GameRoomProps {
  user: User;
  room: Room;
  snapshot: Snapshot;
  match: MatchState;
  error: string | null;
  connectionNotice: string | null;
  onSendMessage: (message: string) => boolean;
  onTypingStart: () => void;
  onTypingStop: () => void;
  onVote: (targetId: string) => void;
  onGuessWord: (word: string) => boolean;
  onStartVote: () => void;
  onBackToLobby: () => void;
  onSync: () => void;
  onLeave: () => void;
}

export default function GameRoom({
  user,
  room,
  snapshot,
  match,
  error,
  connectionNotice,
  onSendMessage,
  onTypingStart,
  onTypingStop,
  onVote,
  onGuessWord,
  onStartVote,
  onBackToLobby,
  onSync,
  onLeave,
}: GameRoomProps) {
  const [input, setInput] = useState("");
  const [guessInput, setGuessInput] = useState("");
  const [submittedGuessSnapshot, setSubmittedGuessSnapshot] =
    useState<Snapshot | null>(null);
  const [isTyping, setIsTyping] = useState(false);
  const [localNow, setLocalNow] = useState(Date.now());
  const typingTimer = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const typingActiveRef = useRef(false);
  const typingMatchIdRef = useRef(snapshot.matchId);
  const errorSequenceRef = useRef(match.errorSequence);
  const bottomRef = useRef<HTMLDivElement>(null);
  const syncKeyRef = useRef<string | null>(null);

  const isHost = snapshot.hostId === user.id;
  const me = room.players.find((player) => player.id === user.id);
  const isAlive = me?.isAlive ?? false;
  const isMrWhite = snapshot.myRole === "mr_white";
  const remainingMs = countdownMilliseconds(match, localNow);
  const secondsLeft = Math.ceil(remainingMs / 1_000);
  const elapsedDeadlineKey =
    snapshot.deadline === null
      ? null
      : `${snapshot.matchId}:${snapshot.phase}:${snapshot.round}:${snapshot.deadline}`;

  useEffect(() => {
    setLocalNow(Date.now());
    const timer = setInterval(() => setLocalNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, [
    snapshot.matchId,
    snapshot.deadline,
    snapshot.phase,
    match.serverOffsetMs,
  ]);

  useEffect(() => {
    syncKeyRef.current = null;
  }, [elapsedDeadlineKey]);

  useEffect(() => {
    if (!elapsedDeadlineKey) return;
    const syncIfVisible = () => {
      if (
        document.visibilityState === "visible" &&
        syncKeyRef.current !== elapsedDeadlineKey
      ) {
        syncKeyRef.current = elapsedDeadlineKey;
        onSync();
      }
    };
    const delay = countdownMilliseconds(match);
    const timer = setTimeout(syncIfVisible, delay);
    const onVisibility = () => {
      if (document.visibilityState === "visible") onSync();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [elapsedDeadlineKey, match, onSync]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [match.clues.length]);

  useEffect(() => {
    setSubmittedGuessSnapshot(null);
    setInput("");
    setGuessInput("");
  }, [snapshot.matchId, snapshot.round]);

  useEffect(() => {
    const previousMatchId = typingMatchIdRef.current;
    typingMatchIdRef.current = snapshot.matchId;
    if (
      !shouldClearTypingTimer(previousMatchId, snapshot.matchId)
    ) {
      return;
    }
    if (typingTimer.current) clearTimeout(typingTimer.current);
    typingTimer.current = null;
    typingActiveRef.current = false;
    setIsTyping(false);
  }, [snapshot.matchId]);

  useEffect(
    () => () => {
      if (typingTimer.current) clearTimeout(typingTimer.current);
      typingTimer.current = null;
      typingActiveRef.current = false;
    },
    [],
  );

  useEffect(() => {
    const previousErrorSequence = errorSequenceRef.current;
    errorSequenceRef.current = match.errorSequence;
    setSubmittedGuessSnapshot((current) =>
      guessSnapshotAfterError(
        current,
        previousErrorSequence,
        match.errorSequence,
      ),
    );
  }, [match.errorSequence]);

  useEffect(() => {
    if (
      snapshot.phase === "writing" ||
      !typingActiveRef.current
    ) {
      return;
    }
    if (typingTimer.current) clearTimeout(typingTimer.current);
    typingTimer.current = null;
    typingActiveRef.current = false;
    setIsTyping(false);
  }, [snapshot.phase]);

  const stopTyping = () => {
    if (!typingActiveRef.current) return;
    typingActiveRef.current = false;
    setIsTyping(false);
    if (shouldSendTypingStop(snapshot.phase)) {
      onTypingStop();
    }
    if (typingTimer.current) clearTimeout(typingTimer.current);
    typingTimer.current = null;
  };

  const handleInputChange = (
    event: React.ChangeEvent<HTMLInputElement>,
  ) => {
    setInput(event.target.value);
    if (!isTyping) {
      typingActiveRef.current = true;
      setIsTyping(true);
      onTypingStart();
    }
    if (typingTimer.current) clearTimeout(typingTimer.current);
    typingTimer.current = setTimeout(stopTyping, 1_500);
  };

  const handleSend = () => {
    const text = clueText(input);
    if (!text) return;
    const sent = onSendMessage(text);
    setInput(clueAfterSend(input, sent));
    if (sent) stopTyping();
  };

  const handleGuess = () => {
    const text = guessText(guessInput);
    if (!text) return;
    setSubmittedGuessSnapshot(
      guessSnapshotAfterSend(snapshot, onGuessWord(text)),
    );
  };

  if (match.ending) {
    const won =
      (match.ending.winner === "mr_white") === isMrWhite;
    return (
      <div className="game-over-overlay">
        <div className="game-over-card">
          <span className="go-emoji">{won ? "🏆" : "💀"}</span>
          <h2>{won ? "You won!" : "You lost!"}</h2>
          <p className="go-result">
            {match.ending.winner === "civilians"
              ? "The civilians caught Mr. White!"
              : "Mr. White escaped!"}
          </p>
          <p className="go-word">
            The word was: <strong>{match.ending.word}</strong>
          </p>
          <button className="btn-primary" onClick={onBackToLobby}>
            Back to Lobby
          </button>
        </div>
      </div>
    );
  }

  const eliminated = snapshot.lastResult
    ? room.players.find(
        (player) => player.id === snapshot.lastResult?.eliminatedId,
      )
    : null;
  const caughtWhiteCanGuess =
    snapshot.phase === "guess" &&
    isMrWhite &&
    eliminated?.id === user.id &&
    snapshot.lastResult?.captured === true;
  const guessAvailable = shouldAllowGuess(
    snapshot,
    submittedGuessSnapshot,
  );
  const visibleTypingUsers = activeTypingUsers(
    match,
    localNow,
  ).filter((typing) => typing.id !== user.id);

  return (
    <div className="game-room">
      <div className={`word-banner ${isMrWhite ? "is-mr-white" : ""}`}>
        {isMrWhite ? (
          <span>
            You are <strong>Mr. White</strong>
          </span>
        ) : (
          <span>
            Word: <strong>{snapshot.word}</strong>
          </span>
        )}
      </div>

      {error && <div className="error-banner">{error}</div>}

      {connectionNotice && (
        <div className="connection-banner">
          <span>{connectionNotice}</span>
          <button className="btn-ghost" onClick={onLeave}>
            Leave
          </button>
        </div>
      )}

      {snapshot.deadline !== null && (
        <div className="countdown" aria-live="polite">
          {secondsLeft > 0
            ? `${secondsLeft}s remaining`
            : "Waiting for server…"}
        </div>
      )}

      {snapshot.phase === "result" && eliminated && (
        <div
          className={`phase-bar result-phase ${
            snapshot.lastResult?.captured ? "caught" : "wrong"
          }`}
        >
          {snapshot.lastResult?.captured
            ? `${eliminated.username} was Mr. White!`
            : `${eliminated.username} was innocent — the hunt continues`}
        </div>
      )}

      {snapshot.phase === "guess" && eliminated && (
        <div className="phase-bar result-phase caught">
          {eliminated.username} was Mr. White! Waiting for the guess…
        </div>
      )}

      <div className="players-strip">
        {room.players.map((player) => (
          <PlayerChip
            key={player.id}
            player={player}
            isMe={player.id === user.id}
            phase={snapshot.phase}
            votedFor={snapshot.myVote}
            voterIsAlive={isAlive}
            onVote={onVote}
          />
        ))}
      </div>

      <div className="messages-area">
        {match.clues.map((message) => (
          <ChatBubble
            key={message.id}
            message={message}
            isOwn={message.playerId === user.id}
          />
        ))}

        {visibleTypingUsers.length > 0 && (
          <div className="typing-indicator">
            <span className="typing-dots">
              <span />
              <span />
              <span />
            </span>
            <span className="typing-label">
              {visibleTypingUsers
                .map((typing) => typing.username)
                .join(", ")}{" "}
              {visibleTypingUsers.length === 1
                ? "is"
                : "are"}{" "}
              typing…
            </span>
          </div>
        )}

        <div ref={bottomRef} />
      </div>

      {caughtWhiteCanGuess && (
        <div className="guess-zone">
          {!guessAvailable ? (
            <p className="hint">Guess submitted — waiting for result…</p>
          ) : (
            <>
              <p>You were caught! Guess the word to win:</p>
              <div className="input-row">
                <input
                  className="input"
                  value={guessInput}
                  onChange={(event) =>
                    setGuessInput(event.target.value)
                  }
                  onKeyDown={(event) => {
                    if (
                      event.key === "Enter" &&
                      guessText(guessInput)
                    ) {
                      handleGuess();
                    }
                  }}
                  maxLength={CLUE_MAX_LENGTH}
                  placeholder="Your guess…"
                  autoFocus
                />
                <button
                  className="btn-primary"
                  onClick={handleGuess}
                  disabled={!guessText(guessInput)}
                >
                  Guess
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {snapshot.phase === "writing" && isAlive && (
        <div className="chat-input-area">
          {isHost && (
            <button
              className="btn-small btn-warning"
              onClick={onStartVote}
              disabled={secondsLeft === 0}
            >
              Start Vote
            </button>
          )}
          <div className="input-row">
            <input
              className="input"
              value={input}
              onChange={handleInputChange}
              maxLength={CLUE_MAX_LENGTH}
              onKeyDown={(event) =>
                event.key === "Enter" && handleSend()
              }
              placeholder="Give a clue…"
            />
            <button
              className="btn-primary"
              onClick={handleSend}
              disabled={!clueText(input) || secondsLeft === 0}
            >
              Send
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function PlayerChip({
  player,
  isMe,
  phase,
  votedFor,
  voterIsAlive,
  onVote,
}: {
  player: Player;
  isMe: boolean;
  phase: Snapshot["phase"];
  votedFor: string | null;
  voterIsAlive: boolean;
  onVote: (id: string) => void;
}) {
  const canVote =
    phase === "voting" &&
    !isMe &&
    player.isAlive &&
    votedFor === null &&
    voterIsAlive;
  const isVoted = votedFor === player.id;

  return (
    <button
      className={[
        "player-chip",
        !player.isAlive && "eliminated",
        canVote && "voteable",
        isVoted && "voted",
      ]
        .filter(Boolean)
        .join(" ")}
      onClick={() => canVote && onVote(player.id)}
      disabled={!canVote}
      title={canVote ? `Vote for ${player.username}` : player.username}
    >
      <Avatar
        url={player.avatarUrl}
        username={player.username}
        className="avatar-xs"
      />
      <span>{player.username}</span>
      {isVoted && <span className="vote-mark">✓</span>}
      {!player.isAlive && <span className="elim-mark">✕</span>}
    </button>
  );
}

function ChatBubble({
  message,
  isOwn,
}: {
  message: MatchState["clues"][number];
  isOwn: boolean;
}) {
  return (
    <div className={`chat-bubble ${isOwn ? "own" : "other"}`}>
      {!isOwn && (
        <div className="bubble-meta">
          <Avatar
            url={message.avatarUrl}
            username={message.username}
            className="avatar-xs"
          />
          <span className="bubble-name">{message.username}</span>
        </div>
      )}
      <div className="bubble-body">{message.text}</div>
      <div className="bubble-time">
        {new Date(message.at).toLocaleTimeString([], {
          hour: "2-digit",
          minute: "2-digit",
        })}
      </div>
    </div>
  );
}
