import {
  CLOSE_CODE,
  ROOM_CODE_PATTERN,
  SERVER_MESSAGE_TYPES,
  type ClientMessage,
  type CreateRoomResponse,
  type ErrorCode,
  type Language,
  type ServerMessage,
  type SessionResponse,
} from "../../shared/protocol";

export interface ClientServerEndpoints {
  httpOrigin: string;
  wsOrigin: string;
}

export type ConnectionStatus =
  | "disconnected"
  | "connecting"
  | "connected"
  | "error";

export type StopReason =
  | "replaced"
  | "denied"
  | "gone"
  | "flooded"
  | "leave"
  | "logout"
  | "exhausted";

export interface ConnectionCallbacks {
  onMessage?: (message: ServerMessage) => void;
  onStatus?: (status: ConnectionStatus) => void;
  onError?: (code: ErrorCode | "request_failed" | "retry_exhausted") => void;
  onRoomExit?: (reason: StopReason) => void;
  onRoomRetrying?: (retrying: boolean) => void;
  onTokenCleared?: (reason: "http_unauthorized" | "login_unauthorized") => void;
}

interface SocketLike {
  readonly readyState: number;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: (() => void) | null;
  onclose: ((event: { code: number; reason?: string }) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

interface ConnectionEnvironment {
  createSocket(url: string): SocketLike;
  fetch(input: string, init: RequestInit): Promise<Response>;
  setTimer(callback: () => void, delay: number): ReturnType<typeof setTimeout>;
  clearTimer(timer: ReturnType<typeof setTimeout>): void;
  random(): number;
}

function createBrowserSocket(url: string): SocketLike {
  const socket = new WebSocket(url);
  const adapter: SocketLike = {
    get readyState() {
      return socket.readyState;
    },
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
    send: (data) => socket.send(data),
    close: (code, reason) => socket.close(code, reason),
  };
  socket.onopen = () => adapter.onopen?.();
  socket.onmessage = (event) => adapter.onmessage?.({ data: event.data });
  socket.onerror = () => adapter.onerror?.();
  socket.onclose = (event) =>
    adapter.onclose?.({ code: event.code, reason: event.reason });
  return adapter;
}

const SOCKET_OPEN = 1;
const HANDSHAKE_TIMEOUT_MS = 10_000;
const MAX_RETRIES = 6;
const RETRY_BASE_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000] as const;

export function retryDelayMs(
  retryIndex: number,
  random: number,
): number {
  const base = RETRY_BASE_MS[
    Math.min(retryIndex, RETRY_BASE_MS.length - 1)
  ];
  return Math.round(base * (0.75 + random * 0.5));
}

function isServerMessage(value: unknown): value is ServerMessage {
  if (typeof value !== "object" || value === null) return false;
  const type = (value as { type?: unknown }).type;
  return (
    typeof type === "string" &&
    SERVER_MESSAGE_TYPES.includes(
      type as (typeof SERVER_MESSAGE_TYPES)[number],
    )
  );
}

export class MrWhiteConnection {
  private token: string | null = null;
  private userId: string | null = null;
  private desiredRoom: string | null = null;
  private socket: SocketLike | null = null;
  private connectionGeneration = 0;
  private requestGeneration = 0;
  private retryIndex = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  private syncTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private hasRoomSnapshot = false;

  constructor(
    private readonly endpoints: ClientServerEndpoints,
    private readonly callbacks: ConnectionCallbacks = {},
    private readonly environment: ConnectionEnvironment = {
      createSocket: createBrowserSocket,
      fetch: (input, init) => fetch(input, init),
      setTimer: (callback, delay) => setTimeout(callback, delay),
      clearTimer: (timer) => clearTimeout(timer),
      random: () => Math.random(),
    },
  ) {}

  async login(token: string): Promise<SessionResponse | null> {
    if (this.disposed) return null;
    const generation = ++this.requestGeneration;
    const confirmedToken = this.token;
    const confirmedUserId = this.userId;
    const roomToReplace = this.desiredRoom;
    if (!confirmedToken) {
      this.callbacks.onStatus?.("connecting");
    }
    const result = await this.requestJson<SessionResponse>(
      "/v1/session",
      {
        method: "POST",
        body: "",
      },
      generation,
      token,
    );
    if (!this.isCurrentRequest(generation)) return null;
    if (!result) {
      if (!confirmedToken) {
        this.callbacks.onStatus?.("disconnected");
      }
      return null;
    }

    const sameUser = confirmedUserId === result.user.id;
    if (confirmedUserId !== null && !sameUser) {
      this.leaveCurrentRoom();
      this.token = token;
      this.userId = result.user.id;
      this.callbacks.onStatus?.("disconnected");
      return result;
    }

    const tokenChanged = confirmedToken !== token;
    this.token = token;
    this.userId = result.user.id;
    if (
      tokenChanged &&
      roomToReplace &&
      this.desiredRoom === roomToReplace
    ) {
      this.cancelSocket();
      this.retryIndex = 0;
      this.hasRoomSnapshot = false;
      this.callbacks.onRoomRetrying?.(false);
      this.openSocket();
    } else if (!roomToReplace) {
      this.callbacks.onStatus?.("disconnected");
    }
    return result;
  }

  async refreshSession(): Promise<SessionResponse | null> {
    if (!this.token) {
      return null;
    }
    return await this.login(this.token);
  }

  isLoggedIn(): boolean {
    return this.token !== null && this.userId !== null;
  }

  private leaveCurrentRoom(): void {
    if (!this.desiredRoom && !this.socket) return;
    const socket = this.socket;
    if (socket?.readyState === SOCKET_OPEN && this.hasRoomSnapshot) {
      socket.send(JSON.stringify({ type: "leave_room" }));
    }
    this.desiredRoom = null;
    this.retryIndex = 0;
    this.hasRoomSnapshot = false;
    this.callbacks.onRoomRetrying?.(false);
    this.cancelSocket();
    this.callbacks.onRoomExit?.("leave");
  }

  async createRoom(language: Language): Promise<string | null> {
    if (this.disposed || !this.token) return null;
    const generation = ++this.requestGeneration;
    const result = await this.requestJson<CreateRoomResponse>(
      "/v1/rooms",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ lang: language }),
      },
      generation,
    );
    if (!this.isCurrentRequest(generation) || !result) return null;
    return ROOM_CODE_PATTERN.test(result.code) ? result.code : null;
  }

  connectRoom(code: string): boolean {
    if (
      this.disposed ||
      !this.token ||
      !ROOM_CODE_PATTERN.test(code)
    ) {
      return false;
    }
    this.cancelSocket();
    this.requestGeneration += 1;
    this.desiredRoom = code;
    this.retryIndex = 0;
    this.hasRoomSnapshot = false;
    this.callbacks.onRoomRetrying?.(false);
    this.openSocket();
    return true;
  }

  send(message: ClientMessage): boolean {
    if (
      !this.hasRoomSnapshot ||
      this.socket?.readyState !== SOCKET_OPEN
    ) {
      return false;
    }
    this.socket.send(JSON.stringify(message));
    return true;
  }

  sync(): boolean {
    const socket = this.socket;
    if (
      !this.hasRoomSnapshot ||
      !socket ||
      socket.readyState !== SOCKET_OPEN
    ) {
      return false;
    }
    const generation = this.connectionGeneration;
    this.clearSyncTimer();
    socket.send(JSON.stringify({ type: "sync" }));
    this.syncTimer = this.environment.setTimer(() => {
      this.syncTimer = null;
      if (this.isCurrentSocket(generation, socket)) socket.close();
    }, HANDSHAKE_TIMEOUT_MS);
    return true;
  }

  leaveRoom(): void {
    if (
      this.hasRoomSnapshot &&
      this.socket?.readyState === SOCKET_OPEN
    ) {
      this.socket.send(JSON.stringify({ type: "leave_room" }));
    }
    this.desiredRoom = null;
    this.retryIndex = 0;
    this.callbacks.onRoomRetrying?.(false);
    this.cancelSocket();
    this.requestGeneration += 1;
    this.callbacks.onRoomExit?.("leave");
  }

  logout(): void {
    if (
      this.hasRoomSnapshot &&
      this.socket?.readyState === SOCKET_OPEN
    ) {
      this.socket.send(JSON.stringify({ type: "leave_room" }));
    }
    this.desiredRoom = null;
    this.retryIndex = 0;
    this.token = null;
    this.userId = null;
    this.callbacks.onRoomRetrying?.(false);
    this.cancelSocket();
    this.requestGeneration += 1;
    this.callbacks.onRoomExit?.("logout");
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.desiredRoom = null;
    this.token = null;
    this.userId = null;
    this.retryIndex = 0;
    this.cancelSocket();
    this.requestGeneration += 1;
  }

  private async requestJson<T>(
    path: string,
    init: RequestInit,
    generation: number,
    token = this.token,
  ): Promise<T | null> {
    if (!token) return null;
    const controller = new AbortController();
    const timer = this.environment.setTimer(
      () => controller.abort(),
      HANDSHAKE_TIMEOUT_MS,
    );
    try {
      const response = await this.environment.fetch(
        new URL(path, this.endpoints.httpOrigin).toString(),
        {
          ...init,
          redirect: "error",
          cache: "no-store",
          credentials: "omit",
          signal: controller.signal,
          headers: {
            Authorization: `Bearer ${token}`,
            ...init.headers,
          },
        },
      );
      if (!this.isCurrentRequest(generation)) return null;
      if (response.status === 401) {
        this.clearToken("http_unauthorized");
        return null;
      }
      if (!response.ok) {
        this.callbacks.onError?.(
          response.status >= 500 ? "request_failed" : "bad_request",
        );
        return null;
      }
      return (await response.json()) as T;
    } catch {
      if (this.isCurrentRequest(generation)) {
        this.callbacks.onError?.("request_failed");
      }
      return null;
    } finally {
      this.environment.clearTimer(timer);
    }
  }

  private openSocket(): void {
    if (this.disposed || !this.token || !this.desiredRoom) return;
    this.stopTimers();
    this.hasRoomSnapshot = false;
    const generation = ++this.connectionGeneration;
    const url = new URL(
      `/v1/rooms/${this.desiredRoom}/ws?v=1`,
      this.endpoints.wsOrigin,
    ).toString();
    const socket = this.environment.createSocket(url);
    this.socket = socket;
    let authenticated = false;
    this.callbacks.onStatus?.("connecting");
    this.handshakeTimer = this.environment.setTimer(() => {
      if (this.isCurrentSocket(generation, socket)) socket.close();
    }, HANDSHAKE_TIMEOUT_MS);

    socket.onopen = () => {
      if (!this.isCurrentSocket(generation, socket) || !this.token) return;
      socket.send(JSON.stringify({ type: "auth", token: this.token }));
    };

    socket.onmessage = (event) => {
      if (!this.isCurrentSocket(generation, socket)) return;
      let message: ServerMessage;
      try {
        const parsed: unknown = JSON.parse(String(event.data));
        if (!isServerMessage(parsed)) return;
        message = parsed;
      } catch {
        return;
      }

      if (message.type === "snapshot") {
        authenticated = true;
        this.hasRoomSnapshot = true;
        this.retryIndex = 0;
        this.clearHandshakeTimer();
        this.clearSyncTimer();
        this.callbacks.onRoomRetrying?.(false);
        this.callbacks.onStatus?.("connected");
      } else if (message.type === "error" && !authenticated) {
        this.callbacks.onError?.(message.code);
        if (message.code === "unauthorized") {
          this.clearToken("login_unauthorized");
          this.stopAfterError("denied");
        }
      } else if (message.type === "error") {
        this.callbacks.onError?.(message.code);
      }
      if (this.isCurrentSocket(generation, socket)) {
        this.callbacks.onMessage?.(message);
      }
    };

    socket.onerror = () => {
      if (!this.isCurrentSocket(generation, socket)) return;
      this.callbacks.onStatus?.("error");
    };

    socket.onclose = (event) => {
      if (!this.isCurrentSocket(generation, socket)) return;
      this.socket = null;
      this.stopTimers();
      const stopped = this.stopReasonForClose(event.code);
      if (stopped) {
        this.stopAfterError(stopped);
        return;
      }
      this.callbacks.onStatus?.("disconnected");
      if (this.scheduleRetry(generation) && !this.hasRoomSnapshot) {
        this.callbacks.onRoomRetrying?.(true);
      }
    };
  }

  private scheduleRetry(generation: number): boolean {
    if (
      !this.token ||
      !this.desiredRoom ||
      this.retryIndex >= MAX_RETRIES
    ) {
      if (this.desiredRoom) {
        this.callbacks.onError?.("retry_exhausted");
        this.stopAfterError("exhausted");
      }
      return false;
    }
    const delay = retryDelayMs(
      this.retryIndex,
      this.environment.random(),
    );
    this.retryIndex += 1;
    this.retryTimer = this.environment.setTimer(() => {
      this.retryTimer = null;
      if (
        generation === this.connectionGeneration &&
        this.token &&
        this.desiredRoom
      ) {
        this.openSocket();
      }
    }, delay);
    return true;
  }

  private stopReasonForClose(code: number): StopReason | null {
    switch (code) {
      case CLOSE_CODE.replaced:
        return "replaced";
      case CLOSE_CODE.denied:
        return "denied";
      case CLOSE_CODE.gone:
        return "gone";
      case CLOSE_CODE.flood:
        return "flooded";
      default:
        return null;
    }
  }

  private stopAfterError(reason: StopReason): void {
    this.desiredRoom = null;
    this.retryIndex = 0;
    this.hasRoomSnapshot = false;
    this.callbacks.onRoomRetrying?.(false);
    this.invalidateSocket();
    this.callbacks.onStatus?.("disconnected");
    this.callbacks.onRoomExit?.(reason);
  }

  private clearToken(reason: "http_unauthorized" | "login_unauthorized") {
    if (!this.token) return;
    this.token = null;
    this.userId = null;
    this.desiredRoom = null;
    this.hasRoomSnapshot = false;
    this.cancelSocket();
    this.callbacks.onTokenCleared?.(reason);
  }

  private cancelSocket(): void {
    const socket = this.socket;
    this.invalidateSocket();
    socket?.close();
  }

  private invalidateSocket(): void {
    this.connectionGeneration += 1;
    this.socket = null;
    this.stopTimers();
  }

  private stopTimers(): void {
    if (this.retryTimer) {
      this.environment.clearTimer(this.retryTimer);
      this.retryTimer = null;
    }
    this.clearHandshakeTimer();
    this.clearSyncTimer();
  }

  private clearHandshakeTimer(): void {
    if (this.handshakeTimer) {
      this.environment.clearTimer(this.handshakeTimer);
      this.handshakeTimer = null;
    }
  }

  private clearSyncTimer(): void {
    if (this.syncTimer) {
      this.environment.clearTimer(this.syncTimer);
      this.syncTimer = null;
    }
  }

  private isCurrentRequest(generation: number): boolean {
    return !this.disposed && generation === this.requestGeneration;
  }

  private isCurrentSocket(
    generation: number,
    socket: SocketLike,
  ): boolean {
    return (
      !this.disposed &&
      generation === this.connectionGeneration &&
      socket === this.socket
    );
  }

}
