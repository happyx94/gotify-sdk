import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GotifyClient, UnauthorizedError, GotifyError } from 'gotify-sdk';
import { fake, fakeWS, gotifyError, json, msg, tick, until } from './helpers.mjs';

const fast = { initialDelayMs: 5, maxDelayMs: 20 };

function setup(routes = {}, clientOpts = {}) {
  const { WS, sockets } = fakeWS();
  const { fetch, calls } = fake({ 'GET /gotify/current/user': () => ({ id: 1, name: 'a', admin: false }), ...routes });
  const c = new GotifyClient('https://example.com/gotify/', { fetch, clientToken: 'C a+b/c', WebSocket: WS, ...clientOpts });
  return { c, sockets, calls };
}

test('stream URL: ws scheme, subpath, token encoded in the query', async () => {
  const { c, sockets } = setup();
  const s = c.stream();
  assert.equal(sockets[0].url, 'wss://example.com/gotify/stream?token=C%20a%2Bb%2Fc');
  s.close();
  const plain = new GotifyClient('http://example.com', { fetch() {}, clientToken: 'C', WebSocket: fakeWS().WS });
  const s2 = plain.stream();
  s2.close();
});

test('default: the WebSocket gets only the URL', async () => {
  const { c, sockets } = setup({}, { headers: { 'X-Proxy': 'p' } });
  const s = c.stream();
  assert.deepEqual(sockets[0].args, []);
  s.close();
});

test('streamHeaders: token in X-Gotify-Key with the custom headers, none in the URL', async () => {
  const { c, sockets } = setup({}, { streamHeaders: true, headers: { 'CF-Access-Client-Id': 'id', 'Content-Type': 'x' } });
  const s = c.stream();
  assert.equal(sockets[0].url, 'wss://example.com/gotify/stream');
  assert.deepEqual(sockets[0].args, [{ headers: { 'cf-access-client-id': 'id', 'x-gotify-key': 'C a+b/c' } }]);
  s.close();
});

test('streamHeaders: Basic auth alone can open the stream; without the option it still needs a token', async () => {
  const { WS, sockets } = fakeWS();
  const { fetch } = fake({ 'GET /current/user': () => ({ id: 1, name: 'a', admin: false }) });
  const basicAuth = { username: 'me', password: 'pw' };
  const c = new GotifyClient('http://example.com', { fetch, basicAuth, WebSocket: WS, streamHeaders: true });
  const s = c.stream();
  assert.equal(sockets[0].url, 'ws://example.com/stream');
  assert.deepEqual(sockets[0].args, [{ headers: { authorization: 'Basic ' + Buffer.from('me:pw').toString('base64') } }]);
  s.close();
  const plain = new GotifyClient('http://example.com', { fetch, basicAuth, WebSocket: WS });
  assert.throws(() => plain.stream(), /needs a clientToken/);
  const none = new GotifyClient('http://example.com', { fetch, WebSocket: WS, streamHeaders: true });
  assert.throws(() => none.stream(), /needs a clientToken or basicAuth/);
});

test('streamHeaders: a reconnect uses the same headers and still no token in the URL', async () => {
  const { c, sockets } = setup({ 'GET /gotify/message': () => ({ messages: [], paging: { size: 0, since: 0, limit: 1 } }) }, { streamHeaders: true });
  const s = c.stream({ reconnect: fast, catchUp: false });
  await until(() => sockets.length === 1);
  sockets[0].open();
  sockets[0].drop();
  await until(() => sockets.length === 2);
  assert.deepEqual(sockets[1].args, sockets[0].args);
  assert.ok(!sockets[1].url.includes('token='));
  s.close();
});

test('streamHeaders: the client token wins over a custom X-Gotify-Key; handshake headers are dropped', async () => {
  const { c, sockets } = setup({}, {
    streamHeaders: true,
    headers: { 'X-Gotify-Key': 'other', Authorization: 'x', Host: 'h', Upgrade: 'u', 'Sec-WebSocket-Protocol': 'p' },
  });
  const s = c.stream();
  assert.deepEqual(sockets[0].args, [{ headers: { authorization: 'x', 'x-gotify-key': 'C a+b/c' } }]);
  s.close();
});

test('streamHeaders is only on for true', async () => {
  const { c, sockets } = setup({}, { streamHeaders: 'yes' });
  const s = c.stream();
  assert.ok(sockets[0].url.includes('token='));
  assert.deepEqual(sockets[0].args, []);
  s.close();
});

test('streamHeaders: a WebSocket that rejects { headers } stops the stream with a hint', async () => {
  class NoInit {
    constructor(url, init) {
      if (init !== undefined) throw new SyntaxError('bad protocol ' + url);
    }
  }
  const { fetch } = fake({ 'GET /current/user': () => ({ id: 1, name: 'a', admin: false }) });
  const c = new GotifyClient('http://example.com', { fetch, clientToken: 'C', WebSocket: NoInit, streamHeaders: true });
  const s = c.stream();
  await s.closed;
  assert.match(s.error.message, /streamHeaders/);
  assert.ok(!s.error.message.includes('example.com'));
});

test('for await yields messages in order; break closes the socket', async () => {
  const { c, sockets } = setup();
  const s = c.stream();
  const got = [];
  const loop = (async () => {
    for await (const m of s) {
      got.push(m.id);
      if (got.length === 3) break;
    }
  })();
  await until(() => sockets.length === 1);
  sockets[0].open();
  sockets[0].send(msg(1));
  sockets[0].send(new TextEncoder().encode(JSON.stringify(msg(2))));
  sockets[0].send('not json');
  sockets[0].send(msg(3));
  await loop;
  assert.deepEqual(got, [1, 2, 3]);
  assert.equal(sockets[0].closedWith, 1000);
  await s.closed;
  assert.equal(s.error, undefined);
});

test('onMessage callback, close() ends it cleanly', async () => {
  const { c, sockets } = setup();
  const got = [];
  let opens = 0;
  const s = c.stream({ onMessage: (m) => got.push(m.id), onOpen: () => opens++ });
  sockets[0].open();
  sockets[0].send(msg(10));
  sockets[0].send(msg(11));
  assert.deepEqual(got, [10, 11]);
  assert.equal(opens, 1);
  s.close();
  s.close();
  await s.closed;
  assert.equal(sockets[0].closedWith, 1000);
});

test('a throwing onMessage does not kill the stream', async () => {
  const { c, sockets } = setup();
  const got = [];
  const s = c.stream({
    onMessage: (m) => {
      got.push(m.id);
      throw new Error('boom');
    },
  });
  sockets[0].open();
  sockets[0].send(msg(1));
  sockets[0].send(msg(2));
  assert.deepEqual(got, [1, 2]);
  s.close();
});

test('reconnects with backoff after a drop and catches up on missed messages', async () => {
  const empty = { paging: { size: 0, since: 0, limit: 1 }, messages: [] };
  const missed = { paging: { size: 3, since: 0, limit: 200 }, messages: [msg(8), msg(7), msg(6), msg(5)] };
  const { c, sockets, calls } = setup({ 'GET /gotify/message': [() => empty, () => missed] });
  const reconnects = [];
  const got = [];
  const s = c.stream({ reconnect: fast, onReconnect: (i) => reconnects.push(i), onMessage: (m) => got.push(m.id) });
  sockets[0].open();
  sockets[0].send(msg(5));
  sockets[0].drop();
  await until(() => sockets.length === 2);
  sockets[1].open();
  // 8 arrives live while catch-up is in flight; it must come once, after 6 and 7.
  sockets[1].send(msg(8));
  await until(() => got.length === 4);
  sockets[1].send(msg(9));
  assert.deepEqual(got, [5, 6, 7, 8, 9]);
  assert.equal(reconnects[0].attempt, 1);
  assert.ok(reconnects[0].delayMs >= 2 && reconnects[0].delayMs <= 5);
  assert.ok(calls.some((x) => x.path === '/gotify/message' && x.query.limit === '200'));
  s.close();
});

test('catchUp: false skips the catch-up request', async () => {
  const { c, sockets, calls } = setup();
  const s = c.stream({ reconnect: fast, catchUp: false, onMessage() {} });
  sockets[0].open();
  sockets[0].send(msg(1));
  sockets[0].drop();
  await until(() => sockets.length === 2);
  sockets[1].open();
  await tick(10);
  assert.ok(!calls.some((x) => x.path === '/gotify/message'));
  s.close();
});

test('a rejected token stops the stream with UnauthorizedError instead of retrying forever', async () => {
  const { c, sockets } = setup({ 'GET /gotify/current/user': gotifyError(401, 'you need to provide a valid access token') });
  let reported;
  const s = c.stream({ reconnect: fast, onError: (e) => (reported = e) });
  const it = s[Symbol.asyncIterator]();
  const next = it.next();
  sockets[0].fail();
  await assert.rejects(next, (e) => e instanceof UnauthorizedError);
  await s.closed;
  assert.ok(s.error instanceof UnauthorizedError);
  assert.equal(reported, s.error);
  assert.equal(sockets.length, 1);
  assert.deepEqual(await it.next(), { value: undefined, done: true });
});

test('a failed handshake with a good token retries; maxAttempts gives up', async () => {
  const { c, sockets } = setup();
  const s = c.stream({ reconnect: { ...fast, maxAttempts: 2 } });
  const loop = (async () => {
    for await (const _ of s);
  })();
  sockets[0].fail();
  await until(() => sockets.length === 2);
  sockets[1].fail();
  await until(() => sockets.length === 3);
  sockets[2].fail();
  await assert.rejects(loop, (e) => e instanceof GotifyError && /after 2 retries/.test(e.message));
});

test('a socket that opens and drops at once still counts as a failed attempt', async (t) => {
  const { c, sockets } = setup();
  const reconnects = [];
  const s = c.stream({ reconnect: { initialDelayMs: 5, maxDelayMs: 1000, maxAttempts: 3 }, catchUp: false, onReconnect: (i) => reconnects.push(i) });
  t.after(() => s.close());
  const ended = (async () => {
    for await (const _ of s);
  })().then(
    () => undefined,
    (e) => e,
  );
  for (let i = 0; i < 3; i++) {
    await until(() => sockets.length === i + 1);
    sockets[i].open();
    sockets[i].drop();
  }
  await until(() => sockets.length === 4);
  sockets[3].open();
  sockets[3].drop();
  // gives up instead of opening a fifth socket
  await s.closed;
  assert.equal(sockets.length, 4);
  const err = await ended;
  assert.ok(err instanceof GotifyError && /after 3 retries/.test(err.message), String(err));
  assert.deepEqual(reconnects.map((r) => r.attempt), [1, 2, 3]);
  // the backoff grows instead of staying at the first delay
  assert.ok(reconnects[2].delayMs >= 10, `delay ${reconnects[2].delayMs}`);
});

test('a socket that stays open resets the retry count', async (t) => {
  const { c, sockets } = setup();
  const reconnects = [];
  const s = c.stream({ reconnect: fast, catchUp: false, onReconnect: (i) => reconnects.push(i) });
  t.after(() => s.close());
  sockets[0].fail();
  await until(() => sockets.length === 2);
  sockets[1].open();
  sockets[1].drop();
  await until(() => sockets.length === 3);
  sockets[2].open();
  // longer than maxDelayMs (20), so it counts as a healthy connection
  await tick(60);
  sockets[2].drop();
  await until(() => sockets.length === 4);
  assert.deepEqual(reconnects.map((r) => r.attempt), [1, 2, 1]);
});

test('with the default bar, a socket must stay open 5 seconds to reset the retry count', async (t) => {
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  t.after(() => (Date.now = realNow));
  const { c, sockets } = setup();
  const reconnects = [];
  const s = c.stream({ reconnect: { initialDelayMs: 5, maxDelayMs: 60_000 }, catchUp: false, onReconnect: (i) => reconnects.push(i) });
  t.after(() => s.close());
  sockets[0].fail();
  await until(() => sockets.length === 2);
  sockets[1].open();
  now += 4999;
  sockets[1].drop();
  await until(() => sockets.length === 3);
  sockets[2].open();
  now += 5000;
  sockets[2].drop();
  await until(() => sockets.length === 4);
  assert.deepEqual(reconnects.map((r) => r.attempt), [1, 2, 1]);
});

test('a network error on the token check is retried, not fatal', async () => {
  const { c, sockets } = setup({ 'GET /gotify/current/user': [() => Promise.reject(new TypeError('fetch failed')), () => ({ id: 1 })] });
  const s = c.stream({ reconnect: fast });
  sockets[0].fail();
  await until(() => sockets.length === 2);
  assert.equal(s.error, undefined);
  s.close();
});

test('reconnect: false ends after the first disconnect', async () => {
  const { c, sockets } = setup();
  const s = c.stream({ reconnect: false });
  const got = [];
  const loop = (async () => {
    for await (const m of s) got.push(m.id);
  })();
  sockets[0].open();
  sockets[0].send(msg(1));
  sockets[0].drop(1001);
  await loop;
  assert.deepEqual(got, [1]);
  assert.equal(sockets.length, 1);
});

test('abort signal closes the stream, while connected or while waiting to retry', async () => {
  const { c, sockets } = setup();
  const ac = new AbortController();
  const s = c.stream({ signal: ac.signal, reconnect: { initialDelayMs: 10_000 } });
  const loop = (async () => {
    for await (const _ of s);
  })();
  sockets[0].open();
  ac.abort();
  await loop;
  assert.equal(sockets[0].closedWith, 1000);

  const ac2 = new AbortController();
  const s2 = c.stream({ signal: ac2.signal, reconnect: { initialDelayMs: 10_000 } });
  sockets[1].open();
  sockets[1].drop();
  await tick(5);
  ac2.abort();
  await s2.closed;
  assert.equal(sockets.length, 2);

  const ac3 = new AbortController();
  ac3.abort();
  const s3 = c.stream({ signal: ac3.signal });
  await s3.closed;
  assert.equal(sockets.length, 2);
});

test('close() while still connecting', async () => {
  const { c, sockets } = setup();
  const s = c.stream();
  s.close();
  await s.closed;
  assert.equal(sockets[0].closedWith, 1000);
});

test('only one loop may iterate a stream', async () => {
  const { c } = setup();
  const s = c.stream();
  s[Symbol.asyncIterator]();
  assert.throws(() => s[Symbol.asyncIterator](), /one loop/);
  s.close();
});

test('stream() needs a client token and a WebSocket', () => {
  const ws = fakeWS().WS;
  assert.throws(() => new GotifyClient('https://example.com', { fetch() {}, appToken: 'A', WebSocket: ws }).stream(), /clientToken/);
  const saved = globalThis.WebSocket;
  try {
    globalThis.WebSocket = undefined;
    assert.throws(() => new GotifyClient('https://example.com', { fetch() {}, clientToken: 'C' }).stream(), /WebSocket option/);
  } finally {
    globalThis.WebSocket = saved;
  }
});

test('a WebSocket constructor that throws stops the stream with an error', async () => {
  class Bad {
    constructor() {
      throw new SyntaxError('bad url');
    }
  }
  const c = new GotifyClient('https://example.com', { fetch: async () => json({}), clientToken: 'C', WebSocket: Bad });
  const s = c.stream();
  await s.closed;
  assert.match(s.error.message, /cannot open WebSocket \(SyntaxError\)/);
});

test('the WebSocket constructor error never carries the token', async () => {
  class Leaky {
    constructor(url) {
      throw new SyntaxError(`Failed to construct 'WebSocket': The URL '${url}' is invalid.`);
    }
  }
  const c = new GotifyClient('https://example.com', { fetch: async () => json({}), clientToken: 'Csecret', WebSocket: Leaky });
  let reported;
  const s = c.stream({ onError: (e) => (reported = e) });
  await s.closed;
  assert.ok(!String(s.error.message).includes('Csecret'));
  assert.equal(s.error.cause, undefined);
  assert.equal(reported, s.error);
});

test('error is read only', async () => {
  const { c } = setup();
  const s = c.stream();
  assert.throws(() => {
    s.error = new Error('x');
  }, TypeError);
  s.close();
});

test('the abort listener on the caller signal is removed when the stream closes', async () => {
  const { c } = setup();
  const added = [];
  const removed = [];
  const signal = {
    aborted: false,
    addEventListener: (type, fn) => added.push([type, fn]),
    removeEventListener: (type, fn) => removed.push([type, fn]),
  };
  const s = c.stream({ signal });
  assert.equal(added.length, 1);
  s.close();
  await s.closed;
  assert.equal(removed.length, 1);
  assert.equal(removed[0][0], 'abort');
  assert.equal(removed[0][1], added[0][1]);
});

test('messages missed during the first outage are caught up, anchored on the newest ID at open', async () => {
  const pages = [
    { paging: { size: 1, since: 0, limit: 1 }, messages: [msg(3)] },
    { paging: { size: 2, since: 0, limit: 200 }, messages: [msg(5), msg(4), msg(3), msg(2)] },
  ];
  const { c, sockets, calls } = setup({ 'GET /gotify/message': [() => pages[0], () => pages[1]] });
  const got = [];
  const s = c.stream({ reconnect: fast, onMessage: (m) => got.push(m.id) });
  sockets[0].open();
  await until(() => calls.some((x) => x.path === '/gotify/message'));
  assert.equal(calls.find((x) => x.path === '/gotify/message').query.limit, '1');
  sockets[0].drop();
  await until(() => sockets.length === 2);
  sockets[1].open();
  await until(() => got.length === 2);
  assert.deepEqual(got, [4, 5]);
  s.close();
});

test('overlapping catch-ups deliver each message once and in order', async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const missed = { paging: { size: 2, since: 0, limit: 200 }, messages: [msg(7), msg(6), msg(5)] };
  const empty = { paging: { size: 0, since: 0, limit: 1 }, messages: [] };
  let n = 0;
  const { c, sockets } = setup({
    'GET /gotify/message': async () => {
      n++;
      if (n === 1) return empty; // seed on first open
      if (n === 2) {
        await gate; // the first catch-up hangs until the second one is done
        return missed;
      }
      return missed;
    },
  });
  const got = [];
  const s = c.stream({ reconnect: fast, onMessage: (m) => got.push(m.id) });
  sockets[0].open();
  sockets[0].send(msg(5));
  sockets[0].drop();
  await until(() => sockets.length === 2);
  sockets[1].open(); // catch-up 1 starts and stalls
  sockets[1].send(msg(6)); // held
  sockets[1].drop();
  await until(() => sockets.length === 3);
  sockets[2].open(); // catch-up 2
  await until(() => got.length === 3);
  release();
  await tick(10);
  sockets[2].send(msg(8));
  assert.deepEqual(got, [5, 6, 7, 8]);
  s.close();
});

test('reconnect delays stay finite and inside the timer range for bad or huge options', async (t) => {
  const cases = [
    [{ initialDelayMs: 5, maxDelayMs: NaN }, 3, 5],
    [{ initialDelayMs: NaN, maxDelayMs: 20 }, 10, 20],
    [{ initialDelayMs: -5, maxDelayMs: 20 }, 10, 20],
    [{ initialDelayMs: 5, maxDelayMs: -1 }, 3, 5],
    [{ initialDelayMs: 3e9, maxDelayMs: Infinity }, 1, 2 ** 31 - 1],
  ];
  for (const [reconnect, lo, hi] of cases) {
    const { c, sockets } = setup();
    const reconnects = [];
    const s = c.stream({ reconnect, catchUp: false, onReconnect: (i) => reconnects.push(i) });
    t.after(() => s.close());
    sockets[0].fail();
    await until(() => reconnects.length === 1);
    const d = reconnects[0].delayMs;
    assert.ok(Number.isFinite(d) && d >= lo && d <= hi, `${JSON.stringify(reconnect)}: delayMs ${d}`);
    s.close();
  }
});
