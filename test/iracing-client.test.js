import assert from 'node:assert/strict';
import test from 'node:test';
import { IRacingClient } from '../src/iracing-client.js';

console.log = () => {};
console.error = () => {};

const MINUTE = 60_000;
const token = (n) => Response.json({ access_token: `a${n}`, refresh_token: `r${n}`, expires_in: 600 });
const refused = (description, headers = {}) => Response.json({ error_description: description }, { status: 401, headers });

/** A client whose token endpoint gives these replies in turn; `data` answers API calls. */
function setup(t, replies, { data = () => Response.json({ ok: true }), ...config } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-22T15:00:00Z') });
  const grants = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (!url.includes('/oauth2/token')) return data(options.headers.authorization);
    grants.push(options.body.get('refresh_token') || options.body.get('grant_type'));
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    return reply;
  });
  const client = new IRacingClient({
    authMode: 'password_limited', clientId: 'id', clientSecret: 's', username: 'me@example.com', password: 'p', ...config
  });
  return { client, grants };
}

test('renews with each new refresh token, by one request at a time', async (t) => {
  const { client, grants } = setup(t, [token(1), token(2), token(3)]);
  assert.deepEqual(await Promise.all([client.getAccessToken(), client.getAccessToken()]), ['a1', 'a1']);
  t.mock.timers.tick(10 * MINUTE);
  assert.deepEqual(await Promise.all([client.getAccessToken(), client.getAccessToken()]), ['a2', 'a2']);
  t.mock.timers.tick(10 * MINUTE);
  assert.equal(await client.getAccessToken(), 'a3');
  assert.deepEqual(grants, ['password_limited', 'r1', 'r2']);
});

test('logs in once when the session has ended and drops the dead refresh token', async (t) => {
  const { client, grants } = setup(t, [token(1), refused('expired'), refused('rate limit exceeded; retry after 60 seconds'), token(2)]);
  await client.getAccessToken();
  t.mock.timers.tick(10 * MINUTE);
  await assert.rejects(client.getAccessToken(), /rate limit/);
  t.mock.timers.tick(62_000);
  assert.equal(await client.getAccessToken(), 'a2');
  assert.deepEqual(grants, ['password_limited', 'r1', 'password_limited', 'password_limited']);
});

test('a rejected login polled every minute is sent once an hour', async (t) => {
  const { client, grants } = setup(t, [refused('invalid client', { 'x-request-id': 'abc' }), token(1)]);
  for (let minute = 0; minute < 60; minute += 1) {
    await assert.rejects(client.getMemberProfile(), /invalid client \[request abc\]/);
    t.mock.timers.tick(MINUTE);
  }
  assert.equal(grants.length, 1);
  assert.deepEqual(await client.getMemberProfile(), { ok: true });
});

test('sends nothing while iRacing says to wait', async (t) => {
  const { client, grants } = setup(t, [refused('slow down', { 'retry-after': '92' }), token(1)]);
  await assert.rejects(client.getAccessToken());
  t.mock.timers.tick(90_000);
  await assert.rejects(client.getAccessToken(), /not trying again until/);
  assert.equal(grants.length, 1);
  t.mock.timers.tick(5_000);
  assert.equal(await client.getAccessToken(), 'a1');
});

test('a network problem keeps the session', async (t) => {
  const { client, grants } = setup(t, [token(1), new Error('ECONNRESET'), token(2)]);
  await client.getAccessToken();
  t.mock.timers.tick(10 * MINUTE);
  await assert.rejects(client.getAccessToken(), /ECONNRESET/);
  assert.equal(await client.getAccessToken(), 'a2');
  assert.deepEqual(grants, ['password_limited', 'r1', 'r1']);
});

test('renews once when the API refuses the token early', async (t) => {
  const { client, grants } = setup(t, [token(1), token(2)], {
    data: (authorization) => (authorization === 'Bearer a2' ? Response.json({ ok: true }) : new Response('', { status: 401 }))
  });
  assert.deepEqual(await client.getMemberProfile(), { ok: true });
  assert.deepEqual(grants, ['password_limited', 'r1']);
});

test('token mode uses a supplied token as it is, and never logs in with a password', async (t) => {
  const plain = setup(t, [], { authMode: 'token', accessToken: 'given', data: () => new Response('', { status: 401 }) });
  assert.equal(await plain.client.getAccessToken(), 'given');
  await assert.rejects(plain.client.getMemberProfile(), /failed with 401/);
  assert.deepEqual(plain.grants, []);
  t.mock.reset();

  const refreshing = setup(t, [refused('expired')], { authMode: 'token', accessToken: 'given', refreshToken: 'r0' });
  await assert.rejects(refreshing.client.getAccessToken(), /expired/);
  await assert.rejects(refreshing.client.getAccessToken(), /not trying again until/);
  assert.deepEqual(refreshing.grants, ['r0']);
});
