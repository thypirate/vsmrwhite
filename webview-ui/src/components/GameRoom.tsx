import React, { useState, useEffect, useRef } from "react";
import { User, Room, GameState, ChatMessage, Player } from "../types";

interface GameRoomProps {
  user: User;
  room: Room;
  gameState: GameState;
  setGameState: React.Dispatch<React.SetStateAction<GameState>>;
  onSendMessage: (msg: string) => void;
  onTypingStart: () => void;
  onTypingStop: () => void;
  onVote: (targetId: string) => void;
  onGuessWord: (word: string) => void;
  onStartVote: () => void;
  onBackToLobby: () => void;
}

export default function GameRoom({
  user,
  room,
  gameState,
  setGameState,
  onSendMessage,
  onTypingStart,
  onTypingStop,
  onVote,
  onGuessWord,
  onStartVote,
  onBackToLobby,
}: GameRoomProps) {
  const {
    phase,
    word,
    isMrWhite,
    messages,
    typingUsers,
    eliminatedPlayer,
    isMrWhiteRevealed,
    winner,
    revealedWord,
  } = gameState;

  const [input, setInput] = useState("");
  const [guessInput, setGuessInput] = useState("");
  const [voted, setVoted] = useState<string | null>(null);
  const [isTyping, setIsTyping] = useState(false);
  const [voteTimeLeft, setVoteTimeLeft] = useState<number | null>(null);
  const [fuseDuration, setFuseDuration] = useState<number>(40);
  const [fuseKey, setFuseKey] = useState(0);
  const [guessSent, setGuessSent] = useState(false);

  const typingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const voteIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const isHost = room.hostId === user.id;
  const isAlive = room.players.find((p) => p.id === user.id)?.isAlive ?? true;

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  // Reset vote indicator when phase changes
  useEffect(() => {
    if (phase === "result") {
      // Automatically advance from result to next round after a delay
      setTimeout(() => {
        setGameState((prev) => ({
          ...prev,
          phase: "start",
          round: prev.round + 1,
        }));
      }, 6000);
    }
    setVoted(null);
  }, [phase]);

  //if isMrWhiteRevealed use the votetimer for guess input, if timer is up and guess is not sent, civilians win, so show guess input as disabled with hint
  useEffect(() => {
    if (isMrWhiteRevealed && isMrWhite && !guessSent) {
      setVoteTimeLeft(gameState.timerDuration);
      const timer = setTimeout(() => {
        if (!guessSent) {
          setGuessSent(true);
        }
      }, gameState.timerDuration * 1000);
      return () => clearTimeout(timer);
    }
  }, [isMrWhiteRevealed, isMrWhite, gameState.timerDuration, guessSent]);

  //update player list when room changes
  useEffect(() => {
    // if player is disconnected during vote phase, reset vote to prevent stuck votes
    if (phase === "vote") {
      setGameState((prev) => ({
        ...prev,
        phase: "vote",
      }));
    }
    setVoted(null);
  }, [room.players]);

  // Phase countdown — seeded with server-provided duration
  useEffect(() => {
    if (voteIntervalRef.current) {
      clearInterval(voteIntervalRef.current);
      voteIntervalRef.current = null;
    }
    if (phase === "vote" || phase === "start") {
      const duration = gameState.timerDuration;
      setFuseDuration(duration);
      setFuseKey((k) => k + 1);
      setVoteTimeLeft(duration);
      voteIntervalRef.current = setInterval(() => {
        setVoteTimeLeft((prev) => {
          if (prev === null || prev <= 1) {
            clearInterval(voteIntervalRef.current!);
            voteIntervalRef.current = null;
            return 0;
          }
          return prev - 1;
        });
      }, 1000);
    } else {
      setVoteTimeLeft(null);
    }
    return () => {
      if (voteIntervalRef.current) clearInterval(voteIntervalRef.current);
    };
  }, [phase, gameState.timerDuration]);

  // Reset guessSent on new round
  useEffect(() => {
    setGuessSent(false);
  }, [gameState.round]);

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setInput(e.target.value);
    if (!isTyping) {
      setIsTyping(true);
      onTypingStart();
    }
    if (typingTimer.current) clearTimeout(typingTimer.current);
    typingTimer.current = setTimeout(() => {
      setIsTyping(false);
      onTypingStop();
    }, 1500);
  };

  const handleSend = () => {
    const trimmed = input.trim();
    if (!trimmed) return;
    onSendMessage(trimmed);
    setInput("");
    if (isTyping) {
      setIsTyping(false);
      onTypingStop();
      if (typingTimer.current) clearTimeout(typingTimer.current);
    }
  };

  const handleVote = (targetId: string) => {
    if (voted || targetId === user.id || !isAlive) return;
    setVoted(targetId);
    onVote(targetId);
  };

  const othersTyping = typingUsers.filter((u) => u.id !== user.id);

  // Game-over overlay
  if (winner) {
    const won = (winner === "mr_white") === isMrWhite;
    return (
      <div className="game-over-overlay">
        <div className="game-over-card">
          <span className="go-emoji">{won ? "🏆" : "💀"}</span>
          <h2>{won ? "You won!" : "You lost!"}</h2>
          <p className="go-result">
            {winner === "civilians"
              ? "The civilians caught Mr. White!"
              : "Mr. White escaped!"}
          </p>
          {revealedWord && (
            <p className="go-word">
              The word was: <strong>{revealedWord}</strong>
            </p>
          )}
          <button className="btn-primary" onClick={onBackToLobby}>
            Back to Lobby
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="game-room">
      {/* Word banner */}
      <div className={`word-banner ${isMrWhite ? "is-mr-white" : ""}`}>
        {isMrWhite ? (
          <span>
            You are <strong>Mr. White</strong>
          </span>
        ) : (
          <span>
            Word: <strong>{word}</strong>
          </span>
        )}
      </div>

      {(phase === "vote" || phase === "start") &&
        voteTimeLeft !== null &&
        voteTimeLeft > 0 && (
          <BurningFuse key={fuseKey} durationSec={fuseDuration} />
        )}

      {phase === "result" && eliminatedPlayer && (
        <div
          className={`phase-bar result-phase ${isMrWhiteRevealed ? "caught" : "wrong"}`}
        >
          {isMrWhiteRevealed
            ? `${eliminatedPlayer.username} was Mr. White!`
            : `${eliminatedPlayer.username} was innocent — the hunt continues`}
        </div>
      )}

      {/* Players strip */}
      <div className="players-strip">
        {room.players.map((p) => (
          <PlayerChip
            key={p.id}
            player={p}
            isMe={p.id === user.id}
            phase={phase}
            voted={voted}
            voterIsAlive={isAlive}
            onVote={handleVote}
          />
        ))}
      </div>

      {/* Messages */}
      <div className="messages-area">
        {messages.map((msg) => (
          <ChatBubble
            key={msg.id}
            message={msg}
            isOwn={msg.userId === user.id}
          />
        ))}

        {othersTyping.length > 0 && (
          <div className="typing-indicator">
            <span className="typing-dots">
              <span />
              <span />
              <span />
            </span>
            <span className="typing-label">
              {othersTyping.map((u) => u.username).join(", ")}{" "}
              {othersTyping.length === 1 ? "is" : "are"} typing…
            </span>
          </div>
        )}

        <div ref={bottomRef} />
      </div>

      {/* Mr. White guess input (shown after being eliminated) */}
      {isMrWhite &&
        isMrWhiteRevealed &&
        eliminatedPlayer?.id === user.id &&
        !winner && (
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
                    onChange={(e) => setGuessInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && guessInput.trim()) {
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

      {/* Chat input */}
      {phase === "start" && isAlive ? (
        <div className="chat-input-area">
          {isHost && (
            <button className="btn-small btn-warning" onClick={onStartVote}>
              Start Vote
            </button>
          )}
          {voteTimeLeft && voteTimeLeft > 0 && (
            <div className="input-row">
              <input
                className="input"
                value={input}
                onChange={handleInputChange}
                onKeyDown={(e) => e.key === "Enter" && handleSend()}
                placeholder="Give a clue…"
              />
              <button
                className="btn-primary"
                onClick={handleSend}
                disabled={!input.trim()}
              >
                Send
              </button>
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}

function BurningFuse({ durationSec = 60 }: { durationSec?: number }) {
  return (
    <div
      className="fuse-wrap"
      style={{ "--fuse-dur": `${durationSec}s` } as React.CSSProperties}
    >
      <div className="fuse-label">Round Timer</div>
      <div className="fuse-track">
        <div className="fuse-charred" />
        <div className="fuse-ember">
          <span
            className="fuse-spark"
            style={
              {
                "--sx": "-9px",
                "--sy": "-16px",
                "--sd": "0s",
              } as React.CSSProperties
            }
          />
          <span
            className="fuse-spark"
            style={
              {
                "--sx": "7px",
                "--sy": "-19px",
                "--sd": "0.18s",
              } as React.CSSProperties
            }
          />
          <span
            className="fuse-spark"
            style={
              {
                "--sx": "-2px",
                "--sy": "-14px",
                "--sd": "0.35s",
              } as React.CSSProperties
            }
          />
          <span
            className="fuse-spark"
            style={
              {
                "--sx": "11px",
                "--sy": "-13px",
                "--sd": "0.08s",
              } as React.CSSProperties
            }
          />
        </div>
      </div>
    </div>
  );
}

function PlayerChip({
  player,
  isMe,
  phase,
  voted,
  voterIsAlive,
  onVote,
}: {
  player: Player;
  isMe: boolean;
  phase: string;
  voted: string | null;
  voterIsAlive: boolean;
  onVote: (id: string) => void;
}) {
  const canVote =
    phase === "vote" && !isMe && player.isAlive && !voted && voterIsAlive;
  const isVoted = voted === player.id;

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
      disabled={!canVote && phase === "vote"}
      title={canVote ? `Vote for ${player.username}` : player.username}
    >
      <img src={player.avatarUrl} alt={player.username} className="avatar-xs" />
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
  message: ChatMessage;
  isOwn: boolean;
}) {
  if (message.type === "system") {
    return <div className="system-message">{message.content}</div>;
  }

  return (
    <div className={`chat-bubble ${isOwn ? "own" : "other"}`}>
      {!isOwn && (
        <div className="bubble-meta">
          <img
            src={message.avatarUrl}
            alt={message.username}
            className="avatar-xs"
          />
          <span className="bubble-name">{message.username}</span>
        </div>
      )}
      <div className="bubble-body">{message.content}</div>
      <div className="bubble-time">
        {new Date(message.timestamp).toLocaleTimeString([], {
          hour: "2-digit",
          minute: "2-digit",
        })}
      </div>
    </div>
  );
}
