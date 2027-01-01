# Changelog

## 0.2.2

- `logout()`: calls `POST /auth/logout`, which deletes the client behind the client token, so a
  script can remove its own short-lived client without an elevated session. Needs a `clientToken`
  and throws a `TypeError` before sending anything without one (#1).
- `stream()`: a `maxDelayMs` or `initialDelayMs` that was NaN, zero or negative (easy to get from
  `Number(process.env.X)` when the variable is unset) made every retry wait 0 ms, so the stream
  reconnected and sent a catch-up request in a tight loop, and a NaN `maxDelayMs` also kept the
  retry count from ever resetting. Those values now get the defaults, like
  gotify-sdk-go. Waits are also capped at 2^31-1 ms, since a longer timer fires at once.

## 0.2.1

- `stream()`: a socket that opens and then closes within 5 seconds (or `maxDelayMs`, if lower) now
  counts as a failed attempt. Before, every handshake reset the retry count, so a server or proxy
  that accepted the socket and dropped it at once got a reconnect and a catch-up request about
  every second, forever, and `maxAttempts` never applied. gotify-sdk-go already works this way.
- The give-up error now reads `stream could not stay connected after N retries`, since the sockets
  may have opened.

## 0.2.0

- `getMessages` checks `limit` (an integer from 1 to 200) and `since` (a non-negative integer) before sending the request, and throws a `RangeError` for other values. Thanks @Fr0styBox (#3).

## 0.1.1

- `streamHeaders` option: `stream()` sends the credential in a header (`X-Gotify-Key`, or
  `Authorization` for Basic auth) together with the `headers` option, instead of `?token=` in the
  URL. This gets the stream through auth proxies such as Cloudflare Access and keeps the token out of
  URLs and proxy logs. Works with the `ws` package, Node 22+'s global WebSocket and Bun; off by
  default, since browsers can't set WebSocket headers. Checked against Gotify 3.2.0 with `ws` and
  Node's global WebSocket.
- With `streamHeaders`, `stream()` also works with Basic auth alone.
- Release: a conflict from `npm publish` is checked again with `npm view`, so a slow registry can't
  fail a release that already went out.

## 0.1.0

First release. Written against Gotify 3.2.0.

- `GotifyClient` with app token, client token and Basic auth, sent in the `X-Gotify-Key` or
  `Authorization` header.
- Messages: send with extras, one page or an async iterator over all pages (works with Gotify 3's
  relative and Gotify 2's absolute `paging.next`), delete one, all or per application.
- `stream()`: the `/stream` WebSocket as an async iterator or callback, with reconnect and backoff,
  catch-up of missed messages, abort signal, and a stop on a rejected token.
- Applications, clients, users, plugins, health, version and server info.
- `rotateApplicationToken` and `elevateClient` for Gotify 3.
- `createUser` with no credentials for servers with registration on.
- `requestJSON` for endpoints not wrapped here, with a choice of credential.
- Typed errors: `GotifyError`, `UnauthorizedError`, `ForbiddenError`, `ElevationRequiredError`,
  `NotFoundError`.
- Redirects are followed only within the server's origin.
