# gotify-sdk

[![npm](https://img.shields.io/npm/v/gotify-sdk)](https://www.npmjs.com/package/gotify-sdk)
[![CI](https://github.com/happyx94/gotify-sdk/actions/workflows/ci.yml/badge.svg)](https://github.com/happyx94/gotify-sdk/actions/workflows/ci.yml)

Typed TypeScript client for the [Gotify](https://gotify.net) server API, written for Gotify 3.

Maintained by [@happyx94](https://github.com/happyx94). Not affiliated with the Gotify project.

- No dependencies. Uses `fetch` and `WebSocket`, so it runs on Node 18+, Deno, Bun and in browsers.
- ESM and CommonJS builds with type definitions (TypeScript 5.0+).
- Handles the Gotify 3 changes: tokens only on create or rotate, session elevation, relative paging links.
- Tested in CI against a real Gotify 3.2.0 server.

## Install

```sh
npm install gotify-sdk
```

## Send a message

```ts
import { GotifyClient } from 'gotify-sdk';

const gotify = new GotifyClient('https://push.example.com', { appToken: process.env.GOTIFY_APP_TOKEN });

await gotify.sendMessage({
  title: 'Backup',
  message: 'Nightly backup **finished** in 4m',
  priority: 5,
  extras: {
    'client::display': { contentType: 'text/markdown' },
    'client::notification': { click: { url: 'https://example.com/backups' } },
  },
});
```

## Stream new messages

```ts
const gotify = new GotifyClient('https://push.example.com', { clientToken: process.env.GOTIFY_CLIENT_TOKEN });

const ac = new AbortController();
for await (const msg of gotify.stream({ signal: ac.signal })) {
  console.log(msg.appid, msg.title, msg.message);
}
```

Or with a callback:

```ts
const stream = gotify.stream({ onMessage: (msg) => console.log(msg.title) });
// later
stream.close();
```

The stream reconnects with backoff (about 1s doubling to 30s, with jitter) and, after a reconnect,
fetches the messages that came in while it was down (up to 1000), since Gotify doesn't replay them.
To know where to start, it asks for the newest message ID when it first connects. If the
server rejects the token it stops and throws an `UnauthorizedError` from the loop (or calls `onError`)
instead of retrying forever. A socket that closes within 5 seconds of opening (or `maxDelayMs`, if
lower) counts as a failed attempt, so a server that accepts the socket and drops it at once still
backs off. Options: `reconnect: false | { initialDelayMs, maxDelayMs, maxAttempts }`,
`catchUp: false`, `onOpen`, `onReconnect`.

Node 18 and 20 have no global `WebSocket`; pass one in:

```ts
import WebSocket from 'ws';
const gotify = new GotifyClient(url, { clientToken, WebSocket });
```

The token goes in the stream URL as `?token=`, because browsers can't set headers on a
WebSocket (see `streamHeaders` below for runtimes that can). Every other call sends it in the
`X-Gotify-Key` header.

In a browser on another origin, Gotify has to allow it: list the page's origin in
`GOTIFY_SERVER_STREAM_ALLOWEDORIGINS` for the stream, and in `GOTIFY_SERVER_CORS_ALLOWORIGINS` for the
HTTP calls, with `X-Gotify-Key` and `Content-Type` in `GOTIFY_SERVER_CORS_ALLOWHEADERS`.

### Stream behind an auth proxy

Behind a proxy that wants its own headers (Cloudflare Access service tokens, for example), or to keep
the token out of URLs and proxy logs, set `streamHeaders: true`:

```ts
import WebSocket from 'ws';

const gotify = new GotifyClient('https://push.example.com', {
  clientToken,
  WebSocket, // or Node 22+'s global WebSocket, or Bun's
  streamHeaders: true,
  headers: { 'CF-Access-Client-Id': id, 'CF-Access-Client-Secret': secret },
});
```

The stream then opens with `new WebSocket(url, { headers })`: the `headers` option plus the token in
`X-Gotify-Key`, or Basic auth in `Authorization` when there's no client token. The `ws` package,
Node 22+'s global WebSocket and Bun accept that; browsers don't, so leave it off there.

Without `streamHeaders`, the `headers` option applies to HTTP calls only, and behind such a proxy
`stream()` keeps retrying because the HTTP token check passes.

## Auth

| Option        | Used for                                                                 |
| ------------- | ------------------------------------------------------------------------ |
| `appToken`    | `sendMessage`                                                            |
| `clientToken` | everything else, and `stream()`                                          |
| `basicAuth`   | where no client token is set, and first choice for calls that need elevation |

Getting a client token from a user name and password:

```ts
const login = new GotifyClient('https://push.example.com', { basicAuth: { username: 'me', password } });
const { token } = await login.createClient({ name: 'my-script' });
```

## Gotify 3 notes

- **Tokens are shown once.** `createApplication` and `createClient` return the token. List and update
  calls don't, so `token` is optional on the other types. To get a new app token, use `rotateApplicationToken(id)`; the old one stops working.
- **Elevation.** With a plain client token, these throw `ElevationRequiredError`: `deleteApplication`,
  `rotateApplicationToken`, `deleteClient`, `elevateClient`, `changePassword`, and, for an admin
  user's client, all user admin calls including `createUser` (a non-admin gets `ForbiddenError`).
  Basic auth always counts as elevated, so the client prefers it for these when you set both. Or
  elevate a client first: `await basicClient.elevateClient(clientId, 3600)`.
- **Sign-up.** A client with no credentials can call `createUser` when the server has registration on
  (`(await gotify.info()).register`). It can't create an admin.
- **Sending without an app token.** Gotify 3 accepts a client token or Basic auth on `POST /message`
  if you say which app: `sendMessage({ message, appid })`.
- **Paging.** `paging.next` is a relative path on Gotify 3 and an absolute URL on 2.x. `messages()`
  ignores it and pages with `paging.since`, so it works on both and behind a proxy that serves Gotify
  under a subpath.
- `updateApplication` replaces description and defaultPriority; leaving them out resets them.
  `updateUser` does the same with `admin`. `updateClient` keeps the current inactivity expiry when
  you leave it out.

Gotify 2.x servers work for the calls they have. Fields added in 3 (`createdAt`, `sortKey`,
`elevatedUntil` and so on) are optional in the types.

## Errors

Non-2xx answers throw a `GotifyError` with `status`, the server's `body` (`{ error, errorCode,
errorDescription }`) and `description`. Subclasses: `UnauthorizedError` (401), `ForbiddenError` (403),
`ElevationRequiredError` (403, not elevated), `NotFoundError` (404).

```ts
import { ElevationRequiredError } from 'gotify-sdk';

try {
  await gotify.deleteApplication(4);
} catch (e) {
  if (e instanceof ElevationRequiredError) console.log('needs basic auth or an elevated client');
}
```

## Covered

| Area         | Methods                                                                                                         |
| ------------ | --------------------------------------------------------------------------------------------------------------- |
| Messages     | `sendMessage`, `getMessages` (one page), `messages()` (async iterator), `deleteMessage`, `deleteAllMessages`, `deleteApplicationMessages` |
| Stream       | `stream()`                                                                                                      |
| Applications | `applications`, `createApplication`, `updateApplication`, `deleteApplication`, `rotateApplicationToken`, `uploadApplicationImage`, `deleteApplicationImage`, `imageURL` |
| Clients      | `clients`, `createClient`, `updateClient`, `deleteClient`, `elevateClient`                                      |
| Users        | `currentUser`, `logout`, `changePassword`, `users`, `user`, `createUser`, `updateUser`, `deleteUser`            |
| Plugins      | `plugins`, `enablePlugin`, `disablePlugin`, `pluginConfig`, `updatePluginConfig` (YAML text), `pluginDisplay`  |
| Server       | `health`, `version`, `info` (`/gotifyinfo`, 3.0+)                                                               |
| Anything else | `requestJSON(method, path, { query, json, auth })`, which returns undefined for an empty body                 |

Every method takes an optional last argument `{ signal }` for cancelling.

## Not covered

- OIDC login and elevation, and the cookie login endpoint (`/auth/local/login`). Use Basic auth or a
  client token instead. `logout()` covers `/auth/logout` for client tokens.
- The MCP endpoint (`/mcp`).
- Signed (timestamped) token forms. Tokens are sent as issued.
- Plugin custom routes under `/plugin/{id}/custom/`.

## Safety

- Credentials are never sent to another host, with a fetch that honours `redirect: 'manual'` (the
  global fetch does). The client follows redirects itself and only within the server's origin; any
  other redirect is an error.
- With `streamHeaders`, don't turn on `followRedirects` in `ws`: it would carry `X-Gotify-Key` and
  your `headers` to wherever the server redirects.
- Base URLs with a user name or password in them are rejected. Use `basicAuth`.
- A base URL with a path (`https://example.com/gotify`) works for reverse proxies.

## License

MIT
