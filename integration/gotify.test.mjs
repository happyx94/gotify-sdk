// Runs against a real Gotify 3 server. Needs GOTIFY_URL, GOTIFY_ADMIN_USER and GOTIFY_ADMIN_PASS.
// The server should be throwaway: this creates and deletes apps, clients, users and messages.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { GotifyClient, UnauthorizedError, ElevationRequiredError, NotFoundError } from 'gotify-sdk';

const url = process.env.GOTIFY_URL;
const user = process.env.GOTIFY_ADMIN_USER ?? 'admin';
const pass = process.env.GOTIFY_ADMIN_PASS;
const expectVersion = process.env.GOTIFY_VERSION;
const skip = !url || !pass ? 'GOTIFY_URL and GOTIFY_ADMIN_PASS not set' : false;

// Node 22+ has a global WebSocket; on older Node use ws (a dev dependency).
const WebSocketImpl = globalThis.WebSocket ?? (await import('ws').catch(() => undefined))?.WebSocket;

// 1x1 transparent PNG
const PNG = Uint8Array.from(
  atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='),
  (ch) => ch.charCodeAt(0),
);

const basic = { username: user, password: pass };
let admin; // Basic auth
let client; // client token, not elevated
let clientInfo;
let app;
let sender;

const waitFor = async (cond, ms = 5000) => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
};

before(async () => {
  if (skip) return;
  admin = new GotifyClient(url, { basicAuth: basic, WebSocket: WebSocketImpl });
  await admin.deleteAllMessages();
  clientInfo = await admin.createClient({ name: 'sdk-it' });
  client = new GotifyClient(url, { clientToken: clientInfo.token, WebSocket: WebSocketImpl });
  app = await client.createApplication({ name: 'sdk-it', description: 'integration', defaultPriority: 4 });
  sender = new GotifyClient(url, { appToken: app.token });
});

test('server info', { skip }, async () => {
  const h = await admin.health();
  assert.equal(h.health, 'green');
  const v = await admin.version();
  if (expectVersion) assert.equal(v.version, expectVersion);
  const info = await admin.info();
  assert.equal(info.localAuth, true);
  const me = await client.currentUser();
  assert.equal(me.name, user);
  assert.equal(me.admin, true);
  assert.equal(me.clientId, clientInfo.id);
  assert.equal(me.elevatedUntil, undefined);
});

test('tokens show up only on create and rotate', { skip }, async () => {
  assert.equal(typeof clientInfo.token, 'string');
  assert.equal(typeof app.token, 'string');
  const apps = await client.applications();
  const listed = apps.find((a) => a.id === app.id);
  assert.ok(listed);
  assert.equal(listed.token, undefined);
  assert.equal(listed.defaultPriority, 4);
  const updated = await client.updateApplication(app.id, { name: 'sdk-it', description: 'changed', defaultPriority: 4 });
  assert.equal(updated.description, 'changed');
  assert.equal(updated.token, undefined);
  const clients = await client.clients();
  assert.ok(clients.every((c) => c.token === undefined));
  const cu = await client.updateClient(clientInfo.id, { name: 'sdk-it-renamed' });
  assert.equal(cu.name, 'sdk-it-renamed');
  assert.equal(cu.token, undefined);
});

test('updateApplication resets fields left out', { skip }, async () => {
  const a = await client.createApplication({ name: 'reset', description: 'd', defaultPriority: 7 });
  const u = await client.updateApplication(a.id, { name: 'reset2' });
  assert.equal(u.description, '');
  assert.equal(u.defaultPriority, 0);
  await admin.deleteApplication(a.id);
});

test('send with extras, then with a client token and appid', { skip }, async () => {
  const m = await sender.sendMessage({
    message: '**done**',
    title: 'backup',
    priority: 6,
    extras: {
      'client::display': { contentType: 'text/markdown' },
      'client::notification': { click: { url: 'https://example.com' } },
      'client::action': { buttons: [{ label: 'Open', http: { method: 'GET', url: 'https://example.com' } }] },
    },
  });
  assert.equal(m.appid, app.id);
  assert.equal(m.priority, 6);
  assert.deepEqual(m.extras['client::display'], { contentType: 'text/markdown' });
  assert.equal(m.extras['client::action'].buttons[0].label, 'Open');

  const d = await sender.sendMessage({ message: 'default prio' });
  assert.equal(d.priority, 4);
  assert.equal(d.title, 'sdk-it');

  const viaClient = await client.sendMessage({ message: 'from client', appid: app.id });
  assert.equal(viaClient.appid, app.id);
});

test('paging through many messages, all and per app', { skip }, async () => {
  const other = await client.createApplication({ name: 'other' });
  const otherSender = new GotifyClient(url, { appToken: other.token });
  for (let i = 0; i < 25; i++) await sender.sendMessage({ message: `p${i}` });
  for (let i = 0; i < 3; i++) await otherSender.sendMessage({ message: `o${i}` });

  const first = await client.getMessages({ limit: 10 });
  assert.equal(first.messages.length, 10);
  // Gotify 3: next is relative
  assert.match(first.paging.next, /^\/message\?limit=10&since=\d+$/);
  assert.equal(first.paging.since, first.messages[9].id);

  const all = [];
  for await (const m of client.messages({ pageSize: 10 })) all.push(m.id);
  const sorted = [...all].sort((a, b) => b - a);
  assert.deepEqual(all, sorted);
  assert.equal(new Set(all).size, all.length);
  assert.ok(all.length >= 28);

  const perApp = [];
  for await (const m of client.messages({ appId: other.id, pageSize: 2 })) perApp.push(m.message);
  assert.deepEqual(perApp, ['o2', 'o1', 'o0']);

  const appPage = await client.getMessages({ appId: other.id, limit: 2 });
  assert.match(appPage.paging.next, new RegExp(`^/application/${other.id}/message\\?limit=2&since=\\d+$`));

  await client.deleteApplicationMessages(other.id);
  assert.equal((await client.getMessages({ appId: other.id })).messages.length, 0);
  await admin.deleteApplication(other.id);
});

test('delete one message and all messages', { skip }, async () => {
  const m = await sender.sendMessage({ message: 'delete me' });
  await client.deleteMessage(m.id);
  await assert.rejects(client.deleteMessage(m.id), NotFoundError);
  await client.deleteAllMessages();
  assert.equal((await client.getMessages()).messages.length, 0);
});

test('stream gets new messages', { skip: skip || (!WebSocketImpl && 'no WebSocket') }, async () => {
  let opened = false;
  const s = client.stream({ onOpen: () => (opened = true), reconnect: { initialDelayMs: 100 } });
  try {
    await waitFor(() => opened);
    const it = s[Symbol.asyncIterator]();
    const sent = await sender.sendMessage({ message: 'live', priority: 2 });
    const { value } = await it.next();
    assert.equal(value.id, sent.id);
    assert.equal(value.message, 'live');
  } finally {
    s.close();
    await s.closed;
  }
  assert.equal(s.error, undefined);
});

for (const [label, opts] of [
  ['client token', () => ({ clientToken: clientInfo.token })],
  ['Basic auth', () => ({ basicAuth: basic })],
]) {
  test(`streamHeaders: stream with the ${label} in a header`, { skip: skip || (!WebSocketImpl && 'no WebSocket') }, async () => {
    const c = new GotifyClient(url, { ...opts(), WebSocket: WebSocketImpl, streamHeaders: true });
    let opened = false;
    const s = c.stream({ onOpen: () => (opened = true), reconnect: false });
    try {
      await waitFor(() => opened);
      const it = s[Symbol.asyncIterator]();
      const sent = await sender.sendMessage({ message: `header ${label}` });
      const { value } = await it.next();
      assert.equal(value.id, sent.id);
    } finally {
      s.close();
      await s.closed;
    }
    assert.equal(s.error, undefined);
  });
}

for (const [label, opts] of [
  ['a bogus client token', { clientToken: 'Cnot-a-token' }],
  ['wrong Basic credentials', { basicAuth: { username: 'admin', password: 'wrong-password' } }],
]) {
  test(`streamHeaders: ${label} ends with UnauthorizedError`, { skip: skip || (!WebSocketImpl && 'no WebSocket') }, async () => {
    const c = new GotifyClient(url, { ...opts, WebSocket: WebSocketImpl, streamHeaders: true });
    const s = c.stream({ reconnect: { initialDelayMs: 50, maxDelayMs: 200 } });
    await s.closed;
    assert.ok(s.error instanceof UnauthorizedError, String(s.error));
  });
}

test('stream ends with UnauthorizedError when its client is deleted', { skip: skip || (!WebSocketImpl && 'no WebSocket') }, async () => {
  const tmp = await admin.createClient({ name: 'sdk-it-stream' });
  const c = new GotifyClient(url, { clientToken: tmp.token, WebSocket: WebSocketImpl });
  let opened = false;
  const s = c.stream({ onOpen: () => (opened = true), reconnect: { initialDelayMs: 50, maxDelayMs: 200 } });
  await waitFor(() => opened);
  await admin.deleteClient(tmp.id);
  await s.closed;
  assert.ok(s.error instanceof UnauthorizedError, String(s.error));
});

test('elevation: a plain client token gets ElevationRequiredError, elevate fixes it', { skip }, async () => {
  const victim = await client.createApplication({ name: 'elevate-me' });
  await assert.rejects(client.deleteApplication(victim.id), (e) => e instanceof ElevationRequiredError && e.status === 403);
  await assert.rejects(client.rotateApplicationToken(victim.id), ElevationRequiredError);
  await assert.rejects(client.users(), ElevationRequiredError);
  await assert.rejects(client.createUser({ name: 'nope', pass: 'x' }), ElevationRequiredError);

  await admin.elevateClient(clientInfo.id, 120);
  const me = await client.currentUser();
  assert.ok(me.elevatedUntil);
  await client.deleteApplication(victim.id);
  assert.ok((await client.users()).length >= 1);
  await admin.elevateClient(clientInfo.id, -1);
  assert.equal((await client.currentUser()).elevatedUntil, undefined);
  await assert.rejects(client.users(), ElevationRequiredError);
});

test('rotate an application token', { skip }, async () => {
  const a = await client.createApplication({ name: 'rotate' });
  const fresh = await admin.rotateApplicationToken(a.id);
  assert.notEqual(fresh, a.token);
  await assert.rejects(new GotifyClient(url, { appToken: a.token }).sendMessage({ message: 'old' }), UnauthorizedError);
  const ok = await new GotifyClient(url, { appToken: fresh }).sendMessage({ message: 'new' });
  assert.equal(ok.appid, a.id);
  await admin.deleteApplication(a.id);
});

test('application image upload and delete', { skip }, async () => {
  const withImage = await client.uploadApplicationImage(app.id, PNG, 'dot.png');
  assert.match(withImage.image, /^image\/.+\.png$/);
  const res = await fetch(client.imageURL(withImage));
  assert.equal(res.status, 200);
  await res.arrayBuffer();
  await assert.rejects(client.uploadApplicationImage(app.id, new TextEncoder().encode('not an image'), 'x.png'), (e) => e.status === 400);
  const cleared = await client.deleteApplicationImage(app.id);
  assert.equal(cleared.image, 'static/defaultapp.png');
});

test('users admin and password change', { skip }, async () => {
  const name = `sdk-it-${Date.now()}`;
  const first = 'first-pass-1';
  const u = await admin.createUser({ name, pass: first });
  assert.equal(u.admin, false);
  assert.equal((await admin.user(u.id)).name, name);
  assert.ok((await admin.users()).some((x) => x.id === u.id));
  const renamed = await admin.updateUser(u.id, { name: `${name}-x` });
  assert.equal(renamed.name, `${name}-x`);

  const self = new GotifyClient(url, { basicAuth: { username: `${name}-x`, password: first } });
  await self.changePassword('second-pass-2');
  await assert.rejects(self.currentUser(), UnauthorizedError);
  const again = new GotifyClient(url, { basicAuth: { username: `${name}-x`, password: 'second-pass-2' } });
  assert.equal((await again.currentUser()).id, u.id);

  await admin.deleteUser(u.id);
  await assert.rejects(admin.user(u.id), NotFoundError);
});

test('updateClient keeps the expiry when left out; requestJSON takes empty bodies', { skip }, async () => {
  const c = await admin.createClient({ name: 'sdk-it-exp', expiresAfterInactivitySeconds: 3600 });
  assert.equal(c.expiresAfterInactivitySeconds, 3600);
  const u = await admin.updateClient(c.id, { name: 'sdk-it-exp2' });
  assert.equal(u.name, 'sdk-it-exp2');
  assert.equal(u.expiresAfterInactivitySeconds, 3600);
  const m = await sender.sendMessage({ message: 'raw delete' });
  await client.requestJSON('DELETE', `/message/${m.id}`);
  assert.ok(!(await client.getMessages()).messages.some((x) => x.id === m.id));
  await admin.requestJSON('DELETE', `/client/${c.id}`, { auth: 'elevated' });
  assert.ok(!(await admin.clients()).some((x) => x.id === c.id));
});

test('logout deletes its own client without elevation', { skip }, async () => {
  const tmp = await admin.createClient({ name: 'sdk-it-logout' });
  const c = new GotifyClient(url, { clientToken: tmp.token });
  await c.logout();
  assert.ok(!(await admin.clients()).some((x) => x.id === tmp.id));
  await assert.rejects(c.currentUser(), UnauthorizedError);
});

test('plugins list works without plugins', { skip }, async () => {
  assert.deepEqual(await client.plugins(), []);
});

test('errors', { skip }, async () => {
  await assert.rejects(new GotifyClient(url, { clientToken: 'Cnot-a-token' }).applications(), (e) => {
    assert.ok(e instanceof UnauthorizedError);
    assert.equal(e.body.errorCode, 401);
    return true;
  });
  await assert.rejects(client.updateApplication(999999, { name: 'x' }), NotFoundError);
  await assert.rejects(client.createApplication({ name: '' }), (e) => e.status === 400 && /name/.test(e.description));
});

test('cleanup', { skip }, async () => {
  await admin.deleteApplication(app.id);
  await admin.deleteClient(clientInfo.id);
  await assert.rejects(client.applications(), UnauthorizedError);
});
