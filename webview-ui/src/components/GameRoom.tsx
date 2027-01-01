import React, { useEffect, useRef, useState } from "react";
import type { Snapshot } from "../../../shared/protocol";
import {
  countdownMilliseconds,
  type MatchState,
} from "../match";
import type { Player, Room, User } from "../types";
import Avatar from "./Avatar";

interface GameRoomProps {
  user: User;
  room: Room;
  snapshot: Snapshot;
  match: MatchState;
  onSendMessage: (message: string) => void;
  onTypingStart: () => void;
  onTypingStop: () => void;
  onVote: (targetId: string) => void;
  onGuessWord: (word: string) => void;
  onStartVote: () => void;
  onBackToLobby: () => void;
  onSync: () => void;
}

export default function GameRoom({
  user,
  room,
  snapshot,
  match,
  onSendMessage,
  onTypingStart,
  onTypingStop,
  onVote,
  onGuessWord,
  onStartVote,
  onBackToLobby,
  onSync,
}: GameRoomProps) {
  const [input, setInput] = useState("");
  const [guessInput, setGuessInput] = useState("");
  const [guessSent, setGuessSent] = useState(false);
  const [isTyping, setIsTyping] = useState(false);
  const [localNow, setLocalNow] = useState(Date.now());
  const typingTimer = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const typingActiveRef = useRef(false);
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
    setGuessSent(false);
    setInput("");
    setGuessInput("");
  }, [snapshot.matchId, snapshot.round]);

  useEffect(() => {
    if (snapshot.phase === "writing" || !isTyping) return;
    if (typingTimer.current) clearTimeout(typingTimer.current);
    typingTimer.current = null;
    typingActiveRef.current = false;
    setIsTyping(false);
    onTypingStop();
  }, [isTyping, onTypingStop, snapshot.phase]);

  const stopTyping = () => {
    if (!typingActiveRef.current) return;
    typingActiveRef.current = false;
    setIsTyping(false);
    onTypingStop();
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
    const trimmed = input.trim();
    if (!trimmed) return;
    onSendMessage(trimmed);
    setInput("");
    stopTyping();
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

        {match.typingUsers.filter(
          (typing) => typing.id !== user.id,
        ).length > 0 && (
          <div className="typing-indicator">
            <span className="typing-dots">
              <span />
              <span />
              <span />
            </span>
            <span className="typing-label">
              {match.typingUsers
                .filter((typing) => typing.id !== user.id)
                .map((typing) => typing.username)
                .join(", ")}{" "}
              {match.typingUsers.filter(
                (typing) => typing.id !== user.id,
              ).length === 1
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
          {guessSent ? (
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
                      guessInput.trim()
                    ) {
                      setGuessSent(true);
                      onGuessWord(guessInput.trim());
                    }
                  }}
                  placeholder="Your guess…"
                  autoFocus
                />
                <button
                  className="btn-primary"
                  onClick={() => {
                    if (guessInput.trim()) {
                      setGuessSent(true);
                      onGuessWord(guessInput.trim());
                    }
                  }}
                  disabled={!guessInput.trim()}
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
              onKeyDown={(event) =>
                event.key === "Enter" && handleSend()
              }
              placeholder="Give a clue…"
            />
            <button
              className="btn-primary"
              onClick={handleSend}
              disabled={!input.trim() || secondsLeft === 0}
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
