import { GotifyError, UnauthorizedError, ForbiddenError } from './errors.js';
import { sleep, type AbortSignalLike } from './http.js';
import type { Message } from './types.js';

/**
 * The parts of a WebSocket the stream uses. The global WebSocket and the `ws` package both fit.
 * With the client's `streamHeaders` option it is constructed as `new WebSocket(url, { headers })`.
 */
export interface WebSocketLike {
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
  close(code?: number, reason?: string): void;
}

/**
 * A WebSocket constructor. With the client's `streamHeaders` option it must also accept
 * `(url, { headers })`; one that ignores the second argument connects without the credential and
 * keeps retrying.
 */
export type WebSocketCtor = new (url: string) => WebSocketLike;

/** @internal */
export type StreamInit = { headers: Record<string, string> };
type WebSocketCtorWithInit = new (url: string, init: StreamInit) => WebSocketLike;

export interface ReconnectOptions {
  /** Delay before the first retry. Default 1000 ms. Doubles each time, with jitter. Waits are capped at 2^31-1 ms, the longest a timer allows. */
  initialDelayMs?: number;
  /** Default 30000 ms. `Infinity` means no cap. NaN, zero or negative values get the default. */
  maxDelayMs?: number;
  /**
   * Give up after this many failed attempts in a row. Default: never. A socket that opens but closes
   * within 5 seconds (or `maxDelayMs`, if lower) counts as a failed attempt.
   */
  maxAttempts?: number;
}

export interface StreamOptions {
  /** Closes the stream when aborted. Iteration then ends without an error. */
  signal?: AbortSignalLike | undefined;
  /** `false` to stop after the first disconnect. Default: reconnect with backoff. */
  reconnect?: boolean | ReconnectOptions;
  /**
   * After a reconnect, fetch messages that arrived while disconnected (up to 1000) and deliver them
   * first, oldest first. Gotify doesn't replay them on the socket. To know where to start, the
   * stream asks for the newest message ID when it first connects. Default true.
   */
  catchUp?: boolean;
  /**
   * Called for each message. Without it, messages are queued for `for await`. The queue holds up to
   * 10,000 messages; past that the oldest are dropped, so keep the loop moving.
   */
  onMessage?: (msg: Message) => void;
  /** Called each time the socket opens. */
  onOpen?: () => void;
  /** Called when the socket drops and a retry is scheduled. */
  onReconnect?: (info: { attempt: number; delayMs: number }) => void;
  /** Called once if the stream stops because of an error (bad token, too many failed attempts). */
  onError?: (err: Error) => void;
}

/** @internal */
export interface StreamHooks {
  /** Checks the token over HTTP; throws UnauthorizedError when it's rejected. */
  check(signal: AbortSignalLike | undefined): Promise<void>;
  /** Messages newer than lastId, oldest first. */
  since(lastId: number, signal: AbortSignalLike | undefined): Promise<Message[]>;
  /** ID of the newest message, 0 when there are none. */
  latestId(signal: AbortSignalLike | undefined): Promise<number>;
}

/** How long a socket must stay open before the retry count resets (capped at maxDelayMs). */
const MIN_HEALTHY_MS = 5000;
const MAX_QUEUE = 10_000;

/**
 * A live stream of new messages from `/stream`. Create it with `client.stream()`. Async iterable
 * (one consumer at a time); call `close()` when done, or break out of the loop.
 */
export class GotifyStream implements AsyncIterable<Message> {
  /** Resolves when the stream has stopped for good. Never rejects; see `error`. */
  readonly closed: Promise<void>;
  #error: Error | undefined;
  /** Why the stream stopped, when it was an error. */
  get error(): Error | undefined {
    return this.#error;
  }

  readonly #url: string;
  readonly #WS: WebSocketCtor;
  readonly #opts: StreamOptions;
  readonly #hooks: StreamHooks;
  readonly #init: StreamInit | undefined;
  readonly #reconnect: Required<ReconnectOptions> | false;
  #ws: WebSocketLike | undefined;
  #stopped = false;
  #resolveClosed!: () => void;
  #queue: Message[] = [];
  #waiters: { resolve: (r: IteratorResult<Message>) => void; reject: (e: unknown) => void }[] = [];
  #lastId = 0;
  #iterating = false;
  #wake: (() => void) | undefined;
  readonly #ctl: { abort(): void; signal: AbortSignalLike } | undefined;
  #signal: { removeEventListener?: Function } | undefined;
  readonly #onAbort = (): void => this.close();
  /** Bumped on every open; a catch-up from an older socket drops its results. */
  #gen = 0;
  /** Whether #lastId is a real starting point for a catch-up. */
  #anchored = false;
  #seeding: Promise<void> | undefined;
  #catchingUp = false;
  #held: Message[] = [];

  /** @internal */
  constructor(url: string, WS: WebSocketCtor, opts: StreamOptions, hooks: StreamHooks, init?: StreamInit) {
    this.#url = url;
    this.#init = init;
    this.#WS = WS;
    this.#opts = opts;
    this.#hooks = hooks;
    const r = opts.reconnect ?? true;
    this.#reconnect =
      r === false
        ? false
        : {
            initialDelayMs: positive(r === true ? undefined : r.initialDelayMs, 1000, false),
            maxDelayMs: positive(r === true ? undefined : r.maxDelayMs, 30_000, true),
            maxAttempts: (r === true ? undefined : r.maxAttempts) ?? Infinity,
          };
    this.closed = new Promise((resolve) => (this.#resolveClosed = resolve));
    const AC = (globalThis as unknown as { AbortController?: new () => { abort(): void; signal: AbortSignalLike } }).AbortController;
    this.#ctl = AC ? new AC() : undefined;
    const signal = opts.signal as { aborted?: boolean; addEventListener?: Function; removeEventListener?: Function } | undefined;
    if (signal?.aborted) {
      this.#stop();
      return;
    }
    if (signal?.addEventListener) {
      signal.addEventListener('abort', this.#onAbort, { once: true });
      this.#signal = signal;
    }
    void this.#run();
  }

  /** Closes the socket and ends iteration. Safe to call more than once. */
  close(): void {
    this.#stop();
  }

  [Symbol.asyncIterator](): AsyncIterator<Message> {
    if (this.#iterating) throw new TypeError('gotify: a stream can only be iterated by one loop at a time');
    this.#iterating = true;
    return {
      next: () => {
        const m = this.#queue.shift();
        if (m) return Promise.resolve({ value: m, done: false });
        if (this.#stopped) {
          if (this.#error && !this.#errorSeen) {
            this.#errorSeen = true;
            return Promise.reject(this.#error);
          }
          return Promise.resolve({ value: undefined, done: true });
        }
        return new Promise((resolve, reject) => this.#waiters.push({ resolve, reject }));
      },
      return: () => {
        this.#iterating = false;
        this.close();
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }

  #errorSeen = false;

  /** `dedupe` drops messages already delivered; used for catch-up results and held messages. */
  #deliver(msg: Message, dedupe = false): void {
    if (typeof msg?.id === 'number') {
      if (dedupe && msg.id <= this.#lastId) return;
      if (msg.id > this.#lastId) this.#lastId = msg.id;
      this.#anchored = true;
    }
    if (this.#opts.onMessage) {
      try {
        this.#opts.onMessage(msg);
      } catch {
        // a throwing callback must not kill the stream
      }
    }
    if (!this.#opts.onMessage || this.#iterating) {
      const w = this.#waiters.shift();
      if (w) return w.resolve({ value: msg, done: false });
      this.#queue.push(msg);
      if (this.#queue.length > MAX_QUEUE) this.#queue.shift();
    }
  }

  #stop(err?: Error): void {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#ctl?.abort();
    this.#wake?.();
    this.#signal?.removeEventListener?.('abort', this.#onAbort);
    this.#signal = undefined;
    this.#held = [];
    if (err) {
      this.#error = err;
      try {
        this.#opts.onError?.(err);
      } catch {
        // ignore
      }
    }
    const ws = this.#ws;
    this.#ws = undefined;
    if (ws) closeQuietly(ws);
    const waiters = this.#waiters.splice(0);
    for (const w of waiters) {
      if (err && !this.#errorSeen) {
        this.#errorSeen = true;
        w.reject(err);
      } else {
        w.resolve({ value: undefined, done: true });
      }
    }
    this.#resolveClosed();
  }

  /** Opens one socket; resolves with whether it ever opened, once it closes. */
  #connect(onOpen: () => void): Promise<boolean> {
    return new Promise((resolve) => {
      let opened = false;
      let ws: WebSocketLike;
      try {
        ws = this.#init
          ? new (this.#WS as unknown as WebSocketCtorWithInit)(this.#url, this.#init)
          : new this.#WS(this.#url);
      } catch (err) {
        // The runtime's message can include the URL, and with it the token. Keep only the error type.
        const kind = err instanceof Error ? err.name : typeof err;
        const hint = this.#init
          ? "check the base URL, or turn off streamHeaders if this WebSocket doesn't take { headers }"
          : 'check the base URL';
        this.#stop(new GotifyError(0, `gotify: cannot open WebSocket (${kind}); ${hint}`));
        return resolve(false);
      }
      this.#ws = ws;
      const done = () => {
        ws.onopen = ws.onmessage = ws.onclose = null;
        ws.onerror = () => {};
        if (this.#ws === ws) this.#ws = undefined;
        this.#wake = undefined;
        resolve(opened);
      };
      this.#wake = () => {
        closeQuietly(ws);
        done();
      };
      ws.onopen = () => {
        opened = true;
        onOpen();
      };
      ws.onmessage = (ev) => {
        const text = toText(ev.data);
        if (text === undefined) return;
        let msg: Message;
        try {
          msg = JSON.parse(text) as Message;
        } catch {
          return;
        }
        this.#onSocketMessage(msg);
      };
      ws.onerror = () => {
        // onclose follows
      };
      ws.onclose = done;
    });
  }

  #onSocketMessage(msg: Message): void {
    if (this.#catchingUp) this.#held.push(msg);
    else this.#deliver(msg);
  }

  #onOpened(reconnecting: boolean): void {
    if (this.#opts.catchUp === false) return;
    const gen = ++this.#gen;
    if (!reconnecting) {
      this.#seeding = this.#seed();
      return;
    }
    this.#catchingUp = true;
    void this.#catchUp(gen);
  }

  /** On the first open, note the newest message ID so a later catch-up knows where to start. */
  async #seed(): Promise<void> {
    try {
      const id = await this.#hooks.latestId(this.#ctl?.signal);
      if (id > this.#lastId) this.#lastId = id;
      this.#anchored = true;
    } catch {
      // best effort; a live message anchors it too
    }
  }

  async #catchUp(gen: number): Promise<void> {
    let missed: Message[] = [];
    try {
      await this.#seeding;
      if (this.#anchored) missed = await this.#hooks.since(this.#lastId, this.#ctl?.signal);
    } catch {
      // best effort; live messages still flow
    }
    // A newer socket opened meanwhile: its own catch-up covers this range and owns #held.
    if (gen !== this.#gen || this.#stopped) return;
    for (const m of missed) this.#deliver(m, true);
    this.#catchingUp = false;
    // A message sent during catch-up can come both ways; deliver it once.
    for (const m of this.#held.splice(0)) this.#deliver(m, true);
  }

  async #run(): Promise<void> {
    let failures = 0;
    let first = true;
    while (!this.#stopped) {
      const reconnecting = !first;
      first = false;
      let openedAt = 0;
      const opened = await this.#connect(() => {
        openedAt = Date.now();
        this.#onOpened(reconnecting);
        try {
          this.#opts.onOpen?.();
        } catch {
          // ignore
        }
      });
      if (this.#stopped) return;
      if (!opened) {
        // The handshake failed. A WebSocket doesn't expose the HTTP status, so ask over HTTP whether
        // the token is still good; there's no point retrying a rejected one.
        try {
          await this.#hooks.check(this.#ctl?.signal);
        } catch (err) {
          if (err instanceof UnauthorizedError || err instanceof ForbiddenError) {
            return this.#stop(err);
          }
        }
        if (this.#stopped) return;
      }
      if (this.#reconnect === false) {
        return this.#stop(opened ? undefined : new GotifyError(0, 'gotify: could not connect to the stream'));
      }
      // A server or proxy that accepts the socket and drops it at once still counts as failing, so the
      // backoff grows and maxAttempts applies. The bar is capped at maxDelayMs: once the delay is at its
      // cap, a socket that lasts that long can't reconnect much faster than full backoff would.
      if (opened && Date.now() - openedAt >= Math.min(MIN_HEALTHY_MS, this.#reconnect.maxDelayMs)) failures = 0;
      failures++;
      if (failures > this.#reconnect.maxAttempts) {
        return this.#stop(new GotifyError(0, `gotify: stream could not stay connected after ${this.#reconnect.maxAttempts} retries; giving up`));
      }
      const base = Math.min(this.#reconnect.maxDelayMs, this.#reconnect.initialDelayMs * 2 ** Math.min(failures - 1, 30));
      const delayMs = Math.min(MAX_TIMER_MS, Math.round(base / 2 + (Math.random() * base) / 2));
      try {
        this.#opts.onReconnect?.({ attempt: failures, delayMs });
      } catch {
        // ignore
      }
      try {
        await sleep(delayMs, this.#ctl?.signal);
      } catch {
        return;
      }
    }
  }
}

// setTimeout fires at once for NaN, negative and over 2^31-1 ms, so a bad option would reconnect in a
// tight loop. Missing, NaN, zero or negative values get the default; Infinity is allowed as no cap.
function positive(v: number | undefined, fallback: number, allowInfinity: boolean): number {
  if (typeof v !== 'number' || !(v > 0)) return fallback;
  return Number.isFinite(v) || allowInfinity ? v : fallback;
}

const MAX_TIMER_MS = 2 ** 31 - 1;

function closeQuietly(ws: WebSocketLike): void {
  ws.onopen = ws.onmessage = ws.onclose = null;
  ws.onerror = () => {};
  try {
    ws.close(1000);
  } catch {
    // already closed or still connecting in a runtime that throws
  }
}

function toText(data: unknown): string | undefined {
  if (typeof data === 'string') return data;
  if (data instanceof Uint8Array || data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  return undefined;
}
