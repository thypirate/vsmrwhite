import React from 'react';

interface LoginProps {
  onLogin: () => void;
  error: string | null;
  status: string;
}

export default function Login({ onLogin, error, status }: LoginProps) {
  return (
    <div className="login-container">
      <div className="login-card">
        <div className="logo-block">
          <span className="logo-emoji">🕵️</span>
          <h1>Mr. White</h1>
          <p className="tagline">Social deduction inside VS Code</p>
        </div>

        <div className="rules-block">
          <p className="rules-title">How it works</p>
          <ul className="rules-list">
            <li>Everyone gets the same secret word — except Mr. White</li>
            <li>Players give clues one by one without exposing the word</li>
            <li>Vote to eliminate who you think is Mr. White</li>
            <li>Mr. White wins by guessing the word after being caught!</li>
          </ul>
        </div>

        {error && <div className="error-banner">{error}</div>}

        <button
          className="github-btn"
          onClick={onLogin}
          disabled={status === 'connecting'}
        >
          <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
            <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"/>
          </svg>
          {status === 'connecting' ? 'Connecting…' : 'Login with GitHub'}
        </button>
      </div>
    </div>
  );
}
