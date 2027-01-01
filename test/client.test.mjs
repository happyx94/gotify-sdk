import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GotifyClient, GotifyError, UnauthorizedError, ForbiddenError, ElevationRequiredError, NotFoundError, isNotFound } from 'gotify-sdk';
import { fake, json, gotifyError, msg } from './helpers.mjs';

test('base URL: trailing slash and subpath kept, userinfo, query and odd schemes refused', () => {
  assert.equal(new GotifyClient('https://example.com/gotify/', { fetch() {} }).baseURL, 'https://example.com/gotify');
  assert.equal(new GotifyClient('http://example.com:8080', { fetch() {} }).baseURL, 'http://example.com:8080');
  assert.throws(() => new GotifyClient('https://admin:pw@example.com', { fetch() {} }), /user name or password/);
  assert.throws(() => new GotifyClient('https://user@example.com', { fetch() {} }), /user name or password/);
  assert.throws(() => new GotifyClient('https://example.com/?token=x', { fetch() {} }), /query/);
  assert.throws(() => new GotifyClient('ftp://example.com', { fetch() {} }), /http or https/);
  assert.throws(() => new GotifyClient('not a url', { fetch() {} }), /valid URL/);
  assert.throws(() => new GotifyClient('', { fetch() {} }), /required/);
});

test('options are checked', () => {
  assert.throws(() => new GotifyClient('https://example.com', { fetch() {}, appToken: '' }), /non-empty/);
  assert.throws(() => new GotifyClient('https://example.com', { fetch() {}, basicAuth: { username: 'a:b', password: 'x' } }), /username/);
});

test('sendMessage uses the app token header, never the query string', async () => {
  const { fetch, calls } = fake({ 'POST /gotify/message': (_u, init) => msg(7, JSON.parse(init.body)) });
  const c = new GotifyClient('https://example.com/gotify', { fetch, appToken: 'Aapp', clientToken: 'Cclient' });
  const m = await c.sendMessage({
    message: 'hello',
    title: 'Hi',
    priority: 8,
    extras: { 'client::display': { contentType: 'text/markdown' }, 'client::action': { buttons: [{ label: 'Go', http: { method: 'POST', url: 'https://example.com/x' } }] } },
  });
  assert.equal(m.id, 7);
  const call = calls[0];
  assert.equal(call.url, 'https://example.com/gotify/message');
  assert.equal(call.headers['x-gotify-key'], 'Aapp');
  assert.equal(call.headers['content-type'], 'application/json');
  assert.equal(call.headers.authorization, undefined);
  assert.equal(call.init.redirect, 'manual');
  assert.deepEqual(JSON.parse(call.init.body).extras['client::display'], { contentType: 'text/markdown' });
});

test('sendMessage without an app token needs appid and uses the client token', async () => {
  const { fetch, calls } = fake({ 'POST /message': (_u, init) => msg(1, JSON.parse(init.body)) });
  const c = new GotifyClient('https://example.com', { fetch, clientToken: 'Cc' });
  await assert.rejects(c.sendMessage({ message: 'x' }), /appid/);
  await c.sendMessage({ message: 'x', appid: 3 });
  assert.equal(calls[0].headers['x-gotify-key'], 'Cc');
  assert.equal(JSON.parse(calls[0].init.body).appid, 3);
  await assert.rejects(c.sendMessage({ message: '' }), /required/);
  await assert.rejects(c.sendMessage({ message: 'x', appid: 3, priority: 1.5 }), /integer/);
});

test('basic auth is UTF-8 and used where no client token is set', async () => {
  const { fetch, calls } = fake({ 'POST /client': () => ({ id: 2, name: 'cli', token: 'Cnew' }) });
  const c = new GotifyClient('https://example.com', { fetch, basicAuth: { username: 'admin', password: 'pässwörd' } });
  const cl = await c.createClient({ name: 'cli' });
  assert.equal(cl.token, 'Cnew');
  const auth = calls[0].headers.authorization;
  assert.match(auth, /^Basic /);
  assert.equal(Buffer.from(auth.slice(6), 'base64').toString('utf8'), 'admin:pässwörd');
  assert.equal(calls[0].headers['x-gotify-key'], undefined);
});

test('calls that need elevation prefer basic auth over the client token', async () => {
  const { fetch, calls } = fake({ 'DELETE /application/4': () => new Response('', { status: 200 }), 'GET /application': () => [] });
  const c = new GotifyClient('https://example.com', { fetch, clientToken: 'Cc', basicAuth: { username: 'a', password: 'b' } });
  await c.deleteApplication(4);
  await c.applications();
  assert.match(calls[0].headers.authorization, /^Basic /);
  assert.equal(calls[0].headers['x-gotify-key'], undefined);
  assert.equal(calls[1].headers['x-gotify-key'], 'Cc');
});

test('no credential for a call is a TypeError before any request', async () => {
  const { fetch, calls } = fake();
  const c = new GotifyClient('https://example.com', { fetch });
  await assert.rejects(c.applications(), TypeError);
  await assert.rejects(c.sendMessage({ message: 'x', appid: 1 }), TypeError);
  assert.equal(calls.length, 0);
});

test('typed errors carry status and the server error body', async () => {
  const { fetch } = fake({
    'GET /application': gotifyError(401, 'you need to provide a valid access token or user credentials to access this api'),
    'DELETE /client/3': gotifyError(403, 'session not elevated, use basic auth or call /client:elevate'),
    'GET /user': gotifyError(403, 'you are not allowed to access this api'),
    'DELETE /message/9': gotifyError(404, 'message does not exist'),
    'POST /application': gotifyError(400, "Field 'name' is required"),
  });
  const c = new GotifyClient('https://example.com', { fetch, clientToken: 'C' });
  await assert.rejects(c.applications(), (e) => {
    assert.ok(e instanceof UnauthorizedError && e instanceof GotifyError);
    assert.equal(e.status, 401);
    assert.equal(e.body.errorCode, 401);
    assert.equal(e.method, 'GET');
    assert.equal(e.path, '/application');
    return true;
  });
  await assert.rejects(c.deleteClient(3), (e) => e instanceof ElevationRequiredError && e instanceof ForbiddenError && /not elevated/.test(e.description));
  await assert.rejects(c.users(), (e) => e instanceof ForbiddenError && !(e instanceof ElevationRequiredError));
  await assert.rejects(c.deleteMessage(9), (e) => e instanceof NotFoundError && isNotFound(e));
  await assert.rejects(c.createApplication({ name: '' }), (e) => e.status === 400 && e.description === "Field 'name' is required");
});

test('a non-JSON error page still gives a GotifyError', async () => {
  const { fetch } = fake({ 'GET /current/user': () => new Response('<html>Bad gateway</html>', { status: 502 }) });
  const c = new GotifyClient('https://example.com', { fetch, clientToken: 'C' });
  await assert.rejects(c.currentUser(), (e) => e instanceof GotifyError && e.status === 502 && e.body === undefined && /Bad gateway/.test(e.message));
});

test('a 200 that is not JSON is a GotifyError', async () => {
  const { fetch } = fake({ 'GET /version': () => new Response('<html>login</html>') });
  const c = new GotifyClient('https://example.com', { fetch });
  await assert.rejects(c.version(), (e) => e instanceof GotifyError && /not JSON/.test(e.message));
});

test('health returns the body on 500, version and info need no auth', async () => {
  const { fetch, calls } = fake({
    'GET /health': json({ health: 'orange', database: 'red' }, 500),
    'GET /version': () => ({ version: '3.2.0', commit: 'abc', buildDate: '2026-12-04' }),
    'GET /gotifyinfo': () => ({ version: '3.2.0', register: false, localAuth: true, oidc: false, oidcIdpName: '', oidcAutoRedirect: false }),
  });
  const c = new GotifyClient('https://example.com', { fetch, clientToken: 'C' });
  assert.deepEqual(await c.health(), { health: 'orange', database: 'red' });
  assert.equal((await c.version()).version, '3.2.0');
  assert.equal((await c.info()).localAuth, true);
  for (const call of calls) assert.equal(call.headers['x-gotify-key'], undefined);
});

test('applications: CRUD paths, token only from create and rotate', async () => {
  const { fetch, calls } = fake({
    'GET /application': () => [{ id: 1, name: 'a', description: '', internal: false, image: 'static/defaultapp.png', defaultPriority: 0 }],
    'POST /application': (_u, init) => ({ id: 2, token: 'Anew', ...JSON.parse(init.body) }),
    'PUT /application/2': (_u, init) => ({ id: 2, ...JSON.parse(init.body) }),
    'PUT /application/2/security': (_u, init) => {
      assert.deepEqual(JSON.parse(init.body), { regenerateToken: true });
      return { regenerateToken: { token: 'Arotated' } };
    },
    'DELETE /application/2/image': () => ({ id: 2, image: 'static/defaultapp.png' }),
  });
  const c = new GotifyClient('https://example.com', { fetch, clientToken: 'C' });
  const apps = await c.applications();
  assert.equal(apps[0].token, undefined);
  assert.equal((await c.createApplication({ name: 'b', defaultPriority: 4 })).token, 'Anew');
  await c.updateApplication(2, { name: 'b2' });
  assert.equal(await c.rotateApplicationToken(2), 'Arotated');
  await c.deleteApplicationImage(2);
  assert.deepEqual(calls.map((x) => `${x.init.method} ${x.path}`), [
    'GET /application',
    'POST /application',
    'PUT /application/2',
    'PUT /application/2/security',
    'DELETE /application/2/image',
  ]);
  assert.equal(c.imageURL({ image: 'image/x.png' }), 'https://example.com/image/x.png');
});

test('rotate without a token in the answer throws', async () => {
  const { fetch } = fake({ 'PUT /application/1/security': () => ({}) });
  const c = new GotifyClient('https://example.com', { fetch, clientToken: 'C' });
  await assert.rejects(c.rotateApplicationToken(1), /did not return/);
});

test('uploadApplicationImage sends one multipart file field', async () => {
  const { fetch, calls } = fake({ 'POST /application/5/image': () => ({ id: 5, image: 'image/abc.png' }) });
  const c = new GotifyClient('https://example.com', { fetch, clientToken: 'C' });
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  await c.uploadApplicationImage(5, png, 'logo.PNG');
  const { headers, init } = calls[0];
  const boundary = headers['content-type'].match(/^multipart\/form-data; boundary=(.+)$/)[1];
  const body = Buffer.from(init.body);
  const text = body.toString('latin1');
  assert.ok(text.startsWith(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="logo.PNG"\r\nContent-Type: image/png\r\n\r\n`));
  assert.ok(text.endsWith(`\r\n--${boundary}--\r\n`));
  assert.ok(body.includes(Buffer.from(png)));
  // a Blob works too
  await c.uploadApplicationImage(5, new Blob([png]), 'a"b.gif');
  assert.match(Buffer.from(calls[1].init.body).toString('latin1'), /filename="a_b.gif"\r\nContent-Type: image\/gif/);
});

test('clients and elevation', async () => {
  const { fetch, calls } = fake({
    'GET /client': () => [{ id: 1, name: 'web' }],
    'PUT /client/1': (_u, init) => ({ id: 1, ...JSON.parse(init.body) }),
    'POST /client/1/elevate': () => new Response(null, { status: 204 }),
    'DELETE /client/1': () => new Response('', { status: 200 }),
  });
  const c = new GotifyClient('https://example.com', { fetch, basicAuth: { username: 'u', password: 'p' } });
  assert.equal((await c.clients())[0].token, undefined);
  await c.updateClient(1, { name: 'w', expiresAfterInactivitySeconds: 60 });
  await c.elevateClient(1);
  assert.deepEqual(JSON.parse(calls[2].init.body), { durationSeconds: 3600 });
  await c.elevateClient(1, -1);
  await assert.rejects(c.elevateClient(1, 0), TypeError);
  await c.deleteClient(1);
});

test('logout deletes the client behind the token', async () => {
  const { fetch, calls } = fake({ 'POST /auth/logout': () => new Response('', { status: 200 }) });
  const c = new GotifyClient('https://example.com', { fetch, clientToken: 'Cc', basicAuth: { username: 'u', password: 'p' } });
  await c.logout();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].path, '/auth/logout');
  assert.equal(calls[0].headers['x-gotify-key'], 'Cc');
  assert.equal(calls[0].headers.authorization, undefined);
  assert.equal(calls[0].init.body, undefined);
});

test('logout needs a client token', async () => {
  const { fetch, calls } = fake({ 'POST /auth/logout': () => new Response('', { status: 200 }) });
  const c = new GotifyClient('https://example.com', { fetch, basicAuth: { username: 'u', password: 'p' } });
  await assert.rejects(c.logout(), TypeError);
  assert.equal(calls.length, 0);
});

test('users, current user and password', async () => {
  const { fetch, calls } = fake({
    'GET /current/user': () => ({ id: 1, name: 'admin', admin: true, clientId: 3 }),
    'POST /current/user/password': () => new Response('', { status: 200 }),
    'GET /user': () => null,
    'GET /user/2': () => ({ id: 2, name: 'bob', admin: false }),
    'POST /user': (_u, init) => ({ id: 2, ...JSON.parse(init.body), pass: undefined }),
    'POST /user/2': (_u, init) => ({ id: 2, ...JSON.parse(init.body) }),
    'DELETE /user/2': () => new Response('', { status: 200 }),
  });
  const c = new GotifyClient('https://example.com', { fetch, clientToken: 'C' });
  assert.equal((await c.currentUser()).clientId, 3);
  await c.changePassword('new one');
  assert.deepEqual(JSON.parse(calls[1].init.body), { pass: 'new one' });
  await assert.rejects(c.changePassword(''), TypeError);
  assert.deepEqual(await c.users(), []);
  assert.equal((await c.user(2)).name, 'bob');
  await c.createUser({ name: 'bob', pass: 'x' });
  await c.updateUser(2, { name: 'bobby', admin: false });
  await c.deleteUser(2);
  await assert.rejects(c.user(0), /invalid id/);
  await assert.rejects(c.user(1.5), /invalid id/);
});

test('plugins', async () => {
  const { fetch, calls } = fake({
    'GET /plugin': () => [{ id: 1, name: 'echo', token: 'Pt', modulePath: 'm', enabled: false, capabilities: ['configurer'] }],
    'POST /plugin/1/enable': () => new Response('', { status: 200 }),
    'POST /plugin/1/disable': () => new Response('', { status: 200 }),
    'GET /plugin/1/config': () => new Response('key: value\n', { headers: { 'content-type': 'application/x-yaml' } }),
    'POST /plugin/1/config': () => new Response('', { status: 200 }),
    'GET /plugin/1/display': () => json('# hello'),
  });
  const c = new GotifyClient('https://example.com', { fetch, clientToken: 'C' });
  assert.equal((await c.plugins())[0].name, 'echo');
  await c.enablePlugin(1);
  await c.disablePlugin(1);
  assert.equal(await c.pluginConfig(1), 'key: value\n');
  await c.updatePluginConfig(1, 'key: other\n');
  assert.equal(calls[4].headers['content-type'], 'application/x-yaml');
  assert.equal(calls[4].init.body, 'key: other\n');
  assert.equal(await c.pluginDisplay(1), '# hello');
});

test('messages: delete variants and one page', async () => {
  const { fetch, calls } = fake({
    'GET /message': () => ({ paging: { size: 0, since: 0, limit: 10 }, messages: null }),
    'DELETE /message': () => new Response('', { status: 200 }),
    'DELETE /message/4': () => new Response('', { status: 200 }),
    'DELETE /application/2/message': () => new Response('', { status: 200 }),
  });
  const c = new GotifyClient('https://example.com', { fetch, clientToken: 'C' });
  const page = await c.getMessages({ limit: 10, since: 0 });
  assert.deepEqual(page.messages, []);
  assert.deepEqual(calls[0].query, { limit: '10' });
  await c.deleteAllMessages();
  await c.deleteMessage(4);
  await c.deleteApplicationMessages(2);
  assert.deepEqual(calls.slice(1).map((x) => `${x.init.method} ${x.path}`), ['DELETE /message', 'DELETE /message/4', 'DELETE /application/2/message']);
});

test('getMessages checks limit and since before sending', async () => {
  const { fetch, calls } = fake({ 'GET /message': () => ({ paging: { size: 0, since: 0, limit: 10 }, messages: [] }) });
  const c = new GotifyClient('https://example.com', { fetch, clientToken: 'C' });
  for (const opts of [{ limit: 0 }, { limit: 201 }, { limit: 1.5 }, { since: -1 }, { since: 1.5 }]) {
    await assert.rejects(c.getMessages(opts), (e) => e instanceof RangeError && /must be/.test(e.message));
  }
  assert.equal(calls.length, 0);
  await c.getMessages({ limit: 1 });
  await c.getMessages({ limit: 200 });
  await c.getMessages({ since: 0 });
  assert.deepEqual(calls.map((x) => x.query), [{ limit: '1' }, { limit: '200' }, {}]);
});

test('extra headers go along; the abort signal is passed to fetch', async () => {
  const { fetch, calls } = fake({ 'GET /current/user': () => ({ id: 1, name: 'a', admin: false }) });
  const c = new GotifyClient('https://example.com', { fetch, clientToken: 'C', headers: { 'CF-Access-Client-Id': 'id' } });
  const ac = new AbortController();
  await c.currentUser({ signal: ac.signal });
  assert.equal(calls[0].headers['cf-access-client-id'], 'id');
  assert.equal(calls[0].init.signal, ac.signal);
});

test('requestJSON reaches unwrapped endpoints with the client token', async () => {
  const { fetch, calls } = fake({ 'GET /sub/x/y': () => ({ ok: true }) });
  const c = new GotifyClient('https://example.com/sub', { fetch, clientToken: 'C' });
  assert.deepEqual(await c.requestJSON('GET', '/x/y', { query: { a: 1, b: undefined } }), { ok: true });
  assert.equal(calls[0].url, 'https://example.com/sub/x/y?a=1');
  await assert.rejects(c.requestJSON('GET', 'x'), TypeError);
});

test('requestJSON: empty bodies give undefined, and auth can be elevated or none', async () => {
  const { fetch, calls } = fake({
    'POST /client/1/elevate': () => new Response(null, { status: 204 }),
    'DELETE /message/9': () => new Response('', { status: 200 }),
    'GET /version': () => ({ version: '3.2.0' }),
  });
  const c = new GotifyClient('https://example.com', { fetch, clientToken: 'C', basicAuth: { username: 'u', password: 'p' } });
  assert.equal(await c.requestJSON('POST', '/client/1/elevate', { json: { durationSeconds: 60 }, auth: 'elevated' }), undefined);
  assert.match(calls[0].headers.authorization, /^Basic /);
  assert.equal(calls[0].headers['x-gotify-key'], undefined);
  assert.equal(await c.requestJSON('DELETE', '/message/9'), undefined);
  assert.equal(calls[1].headers['x-gotify-key'], 'C');
  assert.deepEqual(await c.requestJSON('GET', '/version', { auth: 'none' }), { version: '3.2.0' });
  assert.equal(calls[2].headers['x-gotify-key'], undefined);
  assert.equal(calls[2].headers.authorization, undefined);
  await assert.rejects(c.requestJSON('GET', '/version', { auth: 'app' }), TypeError);
});

test('createUser without credentials is a public sign-up with no auth header', async () => {
  const { fetch, calls } = fake({ 'POST /user': (_u, init) => ({ id: 5, name: JSON.parse(init.body).name, admin: false }) });
  const c = new GotifyClient('https://example.com', { fetch });
  assert.equal((await c.createUser({ name: 'new', pass: 'pw' })).id, 5);
  assert.equal(calls[0].headers.authorization, undefined);
  assert.equal(calls[0].headers['x-gotify-key'], undefined);
});

test('a custom content-type header is not sent on requests without a body', async () => {
  const { fetch, calls } = fake({ 'GET /current/user': () => ({ id: 1, name: 'a', admin: false }), 'POST /message': () => msg(1) });
  const c = new GotifyClient('https://example.com', { fetch, appToken: 'A', clientToken: 'C', headers: { 'Content-Type': 'text/plain', 'X-Other': undefined } });
  await c.currentUser();
  assert.equal(calls[0].headers['content-type'], undefined);
  assert.equal('x-other' in calls[0].headers, false);
  await c.sendMessage({ message: 'hi' });
  assert.equal(calls[1].headers['content-type'], 'application/json');
});

test('isNotFound also recognizes errors from another copy of the package', () => {
  const foreign = Object.assign(new Error('x'), { status: 404, [Symbol.for('gotify-sdk.error')]: true });
  assert.equal(isNotFound(foreign), true);
  assert.equal(isNotFound(Object.assign(new Error('x'), { status: 404 })), false);
  assert.equal(isNotFound(null), false);
  assert.equal(isNotFound(new GotifyError(404, 'gone')), true);
});
