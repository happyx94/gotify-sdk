import { errorFor, GotifyError } from './errors.js';
import {
  basicHeader,
  buildURL,
  fetchSameOrigin,
  multipartImage,
  parseBaseURL,
  type AbortSignalLike,
  type FetchLike,
  type ImageData,
  type Query,
  type ResponseLike,
} from './http.js';
import { GotifyStream, type StreamInit, type StreamOptions, type WebSocketCtor } from './stream.js';
import type {
  Application,
  ApplicationParams,
  Client,
  ClientParams,
  CreateUser,
  CurrentUser,
  Health,
  Message,
  PagedMessages,
  Plugin,
  SendMessage,
  ServerInfo,
  UpdateUser,
  User,
  VersionInfo,
} from './types.js';

export interface GotifyClientOptions {
  /** An application token. Used to send messages. */
  appToken?: string | undefined;
  /** A client token. Used for everything else, including `stream()`. */
  clientToken?: string | undefined;
  /**
   * A user name and password. Used where no client token is set, and in preference to the client
   * token for calls that need an elevated session (Gotify 3+), since Basic auth always counts as
   * elevated. Also the way to create your first client token.
   */
  basicAuth?: { username: string; password: string } | undefined;
  /** Defaults to the global fetch. */
  fetch?: FetchLike | undefined;
  /** Defaults to the global WebSocket (Node 22+, Deno, Bun, browsers). On Node 18 and 20 pass one, e.g. from `ws`. */
  WebSocket?: WebSocketCtor | undefined;
  /**
   * Extra headers for every HTTP request, e.g. for an auth proxy in front of Gotify. They reach the
   * `stream()` WebSocket only with `streamHeaders: true`.
   */
  headers?: Record<string, string> | undefined;
  /**
   * Open `stream()` with headers instead of a token in the URL: the credential goes in
   * `X-Gotify-Key` (or `Authorization` for Basic auth) together with the `headers` option, so the
   * stream works behind an auth proxy and the token stays out of URLs and proxy logs. The
   * WebSocket is constructed as `new WebSocket(url, { headers })`, which the `ws` package, Node 22+'s
   * global WebSocket and Bun accept. Browsers don't; leave this off there. Default false.
   */
  streamHeaders?: boolean | undefined;
}

export interface CallOptions {
  signal?: AbortSignalLike | undefined;
}

export interface ListMessagesOptions extends CallOptions {
  /** Only the messages of the application with this ID. */
  appId?: number;
  /** 1 to 200, server default 100. Other values throw a RangeError before any request. */
  limit?: number;
  /** Only messages with an ID below this. A non-negative integer; 0 means no bound. */
  since?: number;
}

export interface IterateMessagesOptions extends CallOptions {
  /** Only the messages of the application with this ID. */
  appId?: number;
  /** Messages per request, 1 to 200. Default 100. */
  pageSize?: number;
}

/** Which credential a call uses. @internal */
type AuthKind = 'none' | 'app' | 'client' | 'elevated';

interface RequestInit {
  auth: AuthKind;
  query?: Query | undefined;
  json?: unknown;
  body?: string | Uint8Array;
  contentType?: string;
  signal?: AbortSignalLike;
  /** Return the response for these non-2xx statuses instead of throwing. */
  allow?: number[];
  /** `#json` returns undefined for an empty body instead of throwing. */
  emptyOk?: boolean;
}

export interface RequestJSONInit extends CallOptions {
  query?: Query;
  json?: unknown;
  /**
   * Which credential to send. `client` (default): the client token, else Basic auth. `elevated`:
   * Basic auth first, for routes that need an elevated session. `none`: no credential.
   */
  auth?: 'client' | 'elevated' | 'none';
}

/** How much of an error body is kept on the error message. */
const ERROR_BODY_KEEP = 64 * 1024;

/**
 * A client for the Gotify server API. Works with Gotify 3 and, for the parts that exist there, 2.x.
 *
 * Tokens go in the `X-Gotify-Key` header. The only place a token is put in a URL is `stream()`,
 * because browsers can't set headers on a WebSocket. With `streamHeaders: true` it goes in a header there too.
 */
export class GotifyClient {
  /** The normalized base URL, without a trailing slash. */
  readonly baseURL: string;
  readonly #fetch: FetchLike;
  readonly #appToken: string | undefined;
  readonly #clientToken: string | undefined;
  readonly #basic: string | undefined;
  readonly #headers: Record<string, string>;
  readonly #WebSocket: WebSocketCtor | undefined;
  readonly #streamHeaders: boolean;

  constructor(baseURL: string, options: GotifyClientOptions = {}) {
    this.baseURL = parseBaseURL(baseURL);
    const f = options.fetch ?? (globalThis as unknown as { fetch?: FetchLike }).fetch;
    if (typeof f !== 'function') throw new TypeError('gotify: no global fetch; pass the fetch option');
    // Call the global fetch unbound-safe (browsers throw "Illegal invocation" otherwise).
    this.#fetch = options.fetch ?? ((url, init) => (f as FetchLike).call(globalThis, url, init));
    this.#appToken = nonEmpty(options.appToken);
    this.#clientToken = nonEmpty(options.clientToken);
    if (options.basicAuth) {
      const { username, password } = options.basicAuth;
      if (typeof username !== 'string' || username === '' || username.includes(':')) {
        throw new TypeError('gotify: basicAuth.username must be a non-empty string without ":"');
      }
      if (typeof password !== 'string') throw new TypeError('gotify: basicAuth.password must be a string');
      this.#basic = basicHeader(username, password);
    }
    this.#headers = {};
    for (const [k, v] of Object.entries(options.headers ?? {})) {
      if (v !== undefined) this.#headers[k.toLowerCase()] = v;
    }
    this.#WebSocket = options.WebSocket;
    this.#streamHeaders = options.streamHeaders === true;
  }

  // ---- HTTP core

  #authHeaders(kind: AuthKind): Record<string, string> {
    const basic = this.#basic ? { authorization: this.#basic } : undefined;
    const token = (t: string) => ({ 'x-gotify-key': t });
    switch (kind) {
      case 'none':
        return {};
      case 'app':
        if (this.#appToken) return token(this.#appToken);
        if (this.#clientToken) return token(this.#clientToken);
        if (basic) return basic;
        throw new TypeError('gotify: sending needs an appToken (or a clientToken or basicAuth with appid)');
      case 'client':
        if (this.#clientToken) return token(this.#clientToken);
        if (basic) return basic;
        throw new TypeError('gotify: this call needs a clientToken or basicAuth');
      case 'elevated':
        if (basic) return basic;
        if (this.#clientToken) return token(this.#clientToken);
        throw new TypeError('gotify: this call needs basicAuth or an elevated clientToken');
    }
  }

  async #request(method: string, path: string, init: RequestInit): Promise<ResponseLike> {
    const headers: Record<string, string> = { accept: 'application/json', ...this.#headers, ...this.#authHeaders(init.auth) };
    let body = init.body;
    if (init.json !== undefined) {
      body = JSON.stringify(init.json);
      headers['content-type'] = 'application/json';
    } else if (init.contentType) {
      headers['content-type'] = init.contentType;
    }
    if (body === undefined) delete headers['content-type'];
    const url = buildURL(this.baseURL, path, init.query);
    const res = await fetchSameOrigin(this.#fetch, url, {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
      ...(init.signal !== undefined ? { signal: init.signal } : {}),
      redirect: 'manual',
    });
    if (res.ok || init.allow?.includes(res.status)) return res;
    const text = (await res.text().catch(() => '')).slice(0, ERROR_BODY_KEEP);
    throw errorFor(res.status, method, path, text);
  }

  async #json<T>(method: string, path: string, init: RequestInit): Promise<T> {
    const res = await this.#request(method, path, init);
    const text = await res.text();
    if (init.emptyOk && (res.status === 204 || text === '')) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch (err) {
      throw new GotifyError(res.status, `gotify: ${method} ${path}: response is not JSON`, { method, path, cause: err });
    }
  }

  async #empty(method: string, path: string, init: RequestInit): Promise<void> {
    const res = await this.#request(method, path, init);
    await res.text().catch(() => undefined);
  }

  /**
   * Sends a request to any API path and returns the parsed JSON, or undefined when the response has
   * no body. For endpoints this package doesn't wrap. Uses the client token (or Basic auth) unless
   * `auth` says otherwise.
   */
  async requestJSON<T = unknown>(method: string, path: string, init: RequestJSONInit = {}): Promise<T> {
    if (!path.startsWith('/')) throw new TypeError('gotify: path must start with /');
    const { auth = 'client', query, json, signal } = init;
    if (auth !== 'client' && auth !== 'elevated' && auth !== 'none') throw new TypeError('gotify: auth must be client, elevated or none');
    return this.#json<T>(method, path, { auth, query, json, signal, emptyOk: true });
  }

  // ---- Messages

  /** Sends a message. Uses the app token; with only a client token or Basic auth, set `appid`. */
  async sendMessage(msg: SendMessage, opts: CallOptions = {}): Promise<Message> {
    if (typeof msg?.message !== 'string' || msg.message === '') throw new TypeError('gotify: message is required');
    if (msg.priority !== undefined && !Number.isInteger(msg.priority)) throw new TypeError('gotify: priority must be an integer');
    if (!this.#appToken && msg.appid === undefined) {
      throw new TypeError('gotify: sending without an appToken needs appid');
    }
    return this.#json<Message>('POST', '/message', { auth: 'app', json: msg, signal: opts.signal });
  }

  /** One page of messages, newest first. */
  async getMessages(opts: ListMessagesOptions = {}): Promise<PagedMessages> {
    if (opts.limit !== undefined && (!Number.isInteger(opts.limit) || opts.limit < 1 || opts.limit > 200)) {
      throw new RangeError('gotify: limit must be 1 to 200');
    }
    if (opts.since !== undefined && (!Number.isInteger(opts.since) || opts.since < 0)) {
      throw new RangeError('gotify: since must be a non-negative integer');
    }
    const path = opts.appId === undefined ? '/message' : `/application/${id(opts.appId)}/message`;
    const page = await this.#json<PagedMessages>('GET', path, {
      auth: 'client',
      query: { limit: opts.limit, since: opts.since || undefined },
      signal: opts.signal,
    });
    page.messages ??= [];
    return page;
  }

  /**
   * Every message, newest first, fetching pages as you go. Pages with `paging.since`, so it works the
   * same with Gotify 3's relative `paging.next` and Gotify 2's absolute one, and behind a reverse proxy
   * that serves Gotify under a subpath.
   */
  async *messages(opts: IterateMessagesOptions = {}): AsyncGenerator<Message, void, undefined> {
    const limit = opts.pageSize ?? 100;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new RangeError('gotify: pageSize must be 1 to 200');
    let since: number | undefined;
    for (;;) {
      const page = await this.getMessages({
        limit,
        ...(since !== undefined ? { since } : {}),
        ...(opts.appId !== undefined ? { appId: opts.appId } : {}),
        ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
      });
      yield* page.messages;
      const next = page.paging?.since ?? 0;
      if (!page.paging?.next || next <= 0 || page.messages.length === 0) return;
      if (since !== undefined && next >= since) {
        throw new GotifyError(0, 'gotify: paging did not move forward; stopping');
      }
      since = next;
    }
  }

  async deleteMessage(messageId: number, opts: CallOptions = {}): Promise<void> {
    return this.#empty('DELETE', `/message/${id(messageId)}`, { auth: 'client', signal: opts.signal });
  }

  /** Deletes every message of the user. */
  async deleteAllMessages(opts: CallOptions = {}): Promise<void> {
    return this.#empty('DELETE', '/message', { auth: 'client', signal: opts.signal });
  }

  /** Deletes every message of the application with this ID. */
  async deleteApplicationMessages(appId: number, opts: CallOptions = {}): Promise<void> {
    return this.#empty('DELETE', `/application/${id(appId)}/message`, { auth: 'client', signal: opts.signal });
  }

  /**
   * Opens the `/stream` WebSocket and returns a stream of new messages: iterate it with `for await`,
   * or pass `onMessage`. Reconnects with backoff until closed, aborted, or the token is rejected.
   * Needs a client token, which goes in the URL as `?token=`, since browsers can't set WebSocket headers.
   * With `streamHeaders: true` it goes in a header instead, and Basic auth works too.
   */
  stream(opts: StreamOptions = {}): GotifyStream {
    if (!this.#clientToken && !(this.#streamHeaders && this.#basic)) {
      throw new TypeError(
        this.#streamHeaders ? 'gotify: stream() needs a clientToken or basicAuth' : 'gotify: stream() needs a clientToken',
      );
    }
    const WS = this.#WebSocket ?? (globalThis as unknown as { WebSocket?: WebSocketCtor }).WebSocket;
    if (typeof WS !== 'function') {
      throw new TypeError('gotify: no global WebSocket (Node 18 and 20 have none); pass the WebSocket option, e.g. from the ws package');
    }
    const base = this.baseURL.replace(/^http/, 'ws') + '/stream';
    let url: string;
    let init: StreamInit | undefined;
    if (this.#streamHeaders) {
      url = base;
      const headers: Record<string, string> = { ...this.#headers };
      // Leave the handshake headers to the WebSocket.
      for (const k of Object.keys(headers)) {
        if (['content-type', 'host', 'connection', 'upgrade'].includes(k) || k.startsWith('sec-websocket-')) delete headers[k];
      }
      if (this.#clientToken) headers['x-gotify-key'] = this.#clientToken;
      else headers['authorization'] = this.#basic as string;
      init = { headers };
    } else {
      url = base + `?token=${encodeURIComponent(this.#clientToken as string)}`;
    }
    return new GotifyStream(url, WS, opts, {
      check: (signal) => this.currentUser(signal === undefined ? {} : { signal }).then(() => undefined),
      since: (lastId, signal) => this.#newerThan(lastId, signal),
      latestId: (signal) => this.getMessages({ limit: 1, signal }).then((p) => p.messages[0]?.id ?? 0),
    }, init);
  }

  /** Messages with an ID above lastId, oldest first, at most 1000. @internal */
  async #newerThan(lastId: number, signal: AbortSignalLike | undefined): Promise<Message[]> {
    const out: Message[] = [];
    for await (const m of this.messages({ pageSize: 200, ...(signal !== undefined ? { signal } : {}) })) {
      if (m.id <= lastId || out.length >= 1000) break;
      out.push(m);
    }
    return out.reverse();
  }

  // ---- Applications

  /** Your applications. Tokens are not included on Gotify 3. */
  async applications(opts: CallOptions = {}): Promise<Application[]> {
    return (await this.#json<Application[] | null>('GET', '/application', { auth: 'client', signal: opts.signal })) ?? [];
  }

  /** Creates an application. The result has its token; this is the only time you'll see it. */
  async createApplication(params: ApplicationParams, opts: CallOptions = {}): Promise<Application & { token: string }> {
    return this.#json('POST', '/application', { auth: 'client', json: params, signal: opts.signal });
  }

  /**
   * Updates an application. Gotify replaces name, description and defaultPriority, so a field you
   * leave out is reset (description to "", priority to 0). The token is not returned.
   */
  async updateApplication(appId: number, params: ApplicationParams, opts: CallOptions = {}): Promise<Application> {
    return this.#json('PUT', `/application/${id(appId)}`, { auth: 'client', json: params, signal: opts.signal });
  }

  /** Deletes an application and its messages. Needs elevation on Gotify 3. */
  async deleteApplication(appId: number, opts: CallOptions = {}): Promise<void> {
    return this.#empty('DELETE', `/application/${id(appId)}`, { auth: 'elevated', signal: opts.signal });
  }

  /**
   * Issues a new token for an application and returns it. The old one stops working. Gotify 3+, needs
   * elevation.
   */
  async rotateApplicationToken(appId: number, opts: CallOptions = {}): Promise<string> {
    const res = await this.#json<{ regenerateToken?: { token: string } }>('PUT', `/application/${id(appId)}/security`, {
      auth: 'elevated',
      json: { regenerateToken: true },
      signal: opts.signal,
    });
    const token = res.regenerateToken?.token;
    if (!token) throw new GotifyError(0, 'gotify: server did not return a new token');
    return token;
  }

  /** Sets the application image. `filename` must end in .png, .jpg, .jpeg or .gif. */
  async uploadApplicationImage(appId: number, data: ImageData, filename: string, opts: CallOptions = {}): Promise<Application> {
    if (!filename) throw new TypeError('gotify: filename is required');
    const { body, contentType } = await multipartImage(data, filename);
    return this.#json('POST', `/application/${id(appId)}/image`, { auth: 'client', body, contentType, signal: opts.signal });
  }

  async deleteApplicationImage(appId: number, opts: CallOptions = {}): Promise<Application> {
    return this.#json('DELETE', `/application/${id(appId)}/image`, { auth: 'client', signal: opts.signal });
  }

  /** Absolute URL of an application's image. Images are public, no token needed. */
  imageURL(app: Pick<Application, 'image'>): string {
    return `${this.baseURL}/${app.image.replace(/^\/+/, '')}`;
  }

  // ---- Clients

  /** Your clients. Tokens are not included on Gotify 3. */
  async clients(opts: CallOptions = {}): Promise<Client[]> {
    return (await this.#json<Client[] | null>('GET', '/client', { auth: 'client', signal: opts.signal })) ?? [];
  }

  /**
   * Creates a client. The result has its token; this is the only time you'll see it. With only
   * `basicAuth` set, this is how you get a client token in the first place.
   */
  async createClient(params: ClientParams, opts: CallOptions = {}): Promise<Client & { token: string }> {
    return this.#json('POST', '/client', { auth: 'client', json: params, signal: opts.signal });
  }

  /**
   * Renames a client or changes its inactivity expiry. Leave `expiresAfterInactivitySeconds` out to
   * keep the current expiry. The token is not returned.
   */
  async updateClient(clientId: number, params: ClientParams, opts: CallOptions = {}): Promise<Client> {
    return this.#json('PUT', `/client/${id(clientId)}`, { auth: 'client', json: params, signal: opts.signal });
  }

  /** Deletes a client; its token stops working. Needs elevation on Gotify 3. */
  async deleteClient(clientId: number, opts: CallOptions = {}): Promise<void> {
    return this.#empty('DELETE', `/client/${id(clientId)}`, { auth: 'elevated', signal: opts.signal });
  }

  /**
   * Elevates a client for `durationSeconds` (default one hour), so its token can do the calls that
   * need elevation. Gotify 3+. Needs Basic auth or an already elevated client. A negative duration
   * ends the elevation.
   */
  async elevateClient(clientId: number, durationSeconds = 3600, opts: CallOptions = {}): Promise<void> {
    if (!Number.isInteger(durationSeconds) || durationSeconds === 0) throw new TypeError('gotify: durationSeconds must be a non-zero integer');
    return this.#empty('POST', `/client/${id(clientId)}/elevate`, { auth: 'elevated', json: { durationSeconds }, signal: opts.signal });
  }

  // ---- Users

  async currentUser(opts: CallOptions = {}): Promise<CurrentUser> {
    return this.#json('GET', '/current/user', { auth: 'client', signal: opts.signal });
  }

  /**
   * Deletes the Gotify client behind the client token, so the token stops working. Needs a
   * clientToken; Basic auth alone has no client to delete, so it throws a TypeError without sending
   * anything. Unlike `deleteClient`, this needs no elevation.
   */
  async logout(opts: CallOptions = {}): Promise<void> {
    if (!this.#clientToken) throw new TypeError('gotify: logout() needs a clientToken');
    return this.#empty('POST', '/auth/logout', { auth: 'client', signal: opts.signal });
  }

  /** Changes your own password. Needs elevation on Gotify 3. */
  async changePassword(newPassword: string, opts: CallOptions = {}): Promise<void> {
    if (typeof newPassword !== 'string' || newPassword === '') throw new TypeError('gotify: password must not be empty');
    return this.#empty('POST', '/current/user/password', { auth: 'elevated', json: { pass: newPassword }, signal: opts.signal });
  }

  /** All users. Admin only; needs elevation on Gotify 3. */
  async users(opts: CallOptions = {}): Promise<User[]> {
    return (await this.#json<User[] | null>('GET', '/user', { auth: 'elevated', signal: opts.signal })) ?? [];
  }

  async user(userId: number, opts: CallOptions = {}): Promise<User> {
    return this.#json('GET', `/user/${id(userId)}`, { auth: 'elevated', signal: opts.signal });
  }

  /**
   * Creates a user. With credentials this needs an admin user and, on Gotify 3, elevation. With no
   * credentials at all it is a public sign-up, which works only when the server has registration on
   * (`info().register`) and can't create an admin.
   */
  async createUser(user: CreateUser, opts: CallOptions = {}): Promise<User> {
    const auth: AuthKind = this.#basic || this.#clientToken ? 'elevated' : 'none';
    return this.#json('POST', '/user', { auth, json: user, signal: opts.signal });
  }

  /** Updates a user. `admin` is replaced, so leaving it out makes the user a non-admin. */
  async updateUser(userId: number, user: UpdateUser, opts: CallOptions = {}): Promise<User> {
    return this.#json('POST', `/user/${id(userId)}`, { auth: 'elevated', json: user, signal: opts.signal });
  }

  async deleteUser(userId: number, opts: CallOptions = {}): Promise<void> {
    return this.#empty('DELETE', `/user/${id(userId)}`, { auth: 'elevated', signal: opts.signal });
  }

  // ---- Plugins

  async plugins(opts: CallOptions = {}): Promise<Plugin[]> {
    return (await this.#json<Plugin[] | null>('GET', '/plugin', { auth: 'client', signal: opts.signal })) ?? [];
  }

  async enablePlugin(pluginId: number, opts: CallOptions = {}): Promise<void> {
    return this.#empty('POST', `/plugin/${id(pluginId)}/enable`, { auth: 'client', signal: opts.signal });
  }

  async disablePlugin(pluginId: number, opts: CallOptions = {}): Promise<void> {
    return this.#empty('POST', `/plugin/${id(pluginId)}/disable`, { auth: 'client', signal: opts.signal });
  }

  /** The plugin's config as YAML text. */
  async pluginConfig(pluginId: number, opts: CallOptions = {}): Promise<string> {
    const res = await this.#request('GET', `/plugin/${id(pluginId)}/config`, { auth: 'client', signal: opts.signal });
    return res.text();
  }

  /** Replaces the plugin's config with this YAML text. */
  async updatePluginConfig(pluginId: number, yaml: string, opts: CallOptions = {}): Promise<void> {
    return this.#empty('POST', `/plugin/${id(pluginId)}/config`, {
      auth: 'client',
      body: yaml,
      contentType: 'application/x-yaml',
      signal: opts.signal,
    });
  }

  /** The plugin's display text (Markdown). */
  async pluginDisplay(pluginId: number, opts: CallOptions = {}): Promise<string> {
    return this.#json('GET', `/plugin/${id(pluginId)}/display`, { auth: 'client', signal: opts.signal });
  }

  // ---- Server

  /** Server health. Returns the body for a 500 too, so you can see which part is red. No auth. */
  async health(opts: CallOptions = {}): Promise<Health> {
    return this.#json('GET', '/health', { auth: 'none', allow: [500], signal: opts.signal });
  }

  /** No auth. */
  async version(opts: CallOptions = {}): Promise<VersionInfo> {
    return this.#json('GET', '/version', { auth: 'none', signal: opts.signal });
  }

  /** Server features: registration, local auth, OIDC. Gotify 3+ (404 before). No auth. */
  async info(opts: CallOptions = {}): Promise<ServerInfo> {
    return this.#json('GET', '/gotifyinfo', { auth: 'none', signal: opts.signal });
  }
}

function nonEmpty(v: string | undefined): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || v === '') throw new TypeError('gotify: tokens must be non-empty strings');
  return v;
}

function id(v: number): string {
  if (!Number.isSafeInteger(v) || v < 1) throw new TypeError(`gotify: invalid id ${String(v)}`);
  return String(v);
}
