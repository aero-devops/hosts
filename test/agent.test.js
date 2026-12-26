import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAgent, hubUrl } from '../src/agent.js';
import { createAgentServer } from '../src/agent-server.js';
import { openHub } from '../src/hub.js';

async function setup(t) {
  const folder = await mkdtemp(join(tmpdir(), 'aero-hosts-agent-'));
  const hub = await openHub({ heartbeatMs: 1000, lateAfterMs: 3000, lostAfterMs: 10_000 });
  const server = createAgentServer(hub);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await hub.stop();
    await rm(folder, { recursive: true, force: true });
  });
  return { hub, url, folder };
}

async function post(url, path, body, headers = {}) {
  const response = await fetch(new URL(path, url), { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}

const until = async (check, ms = 4000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await check()) return; await new Promise((r) => setTimeout(r, 25)); }
  throw new Error('Timed out');
};

test('the agent joins, keeps its key, beats, and says goodbye', async (t) => {
  const { hub, url, folder } = await setup(t);
  const keyFile = join(folder, 'agent', 'key.json');
  const seen = [];
  const agent = createAgent({ hub: url, name: 'web-1', token: hub.add('web-1').token, keyFile, onEvent: (e) => seen.push(e.type) });
  t.after(() => agent.stop({ goodbye: false }));
  const done = agent.start();
  await until(() => hub.snapshot().hosts[0].beats.length >= 3);
  const saved = JSON.parse(await readFile(keyFile, 'utf8'));
  assert.equal(saved.name, 'web-1');
  assert.equal(saved.hub, url);
  assert.match(saved.key, /^hk_/);
  if (process.platform !== 'win32') assert.equal((await stat(keyFile)).mode & 0o777, 0o600);
  const host = hub.get('web-1');
  assert.equal(host.status, 'online');
  assert.ok(host.facts.hostname);
  assert.ok(host.rttMs !== null);
  await agent.stop();
  await done;
  assert.equal(hub.get('web-1').status, 'left');
  assert.deepEqual(seen, ['joined', 'stopped']);

  // Started again without a token, it uses the saved key.
  const again = createAgent({ hub: url, name: 'web-1', keyFile });
  t.after(() => again.stop({ goodbye: false }));
  again.start();
  await until(() => hub.get('web-1').status === 'online');
  await again.stop({ goodbye: false });
});

test('the agent stops when the hub refuses it', async (t) => {
  const { hub, url, folder } = await setup(t);
  const keyFile = join(folder, 'key.json');
  const agent = createAgent({ hub: url, name: 'gone', token: hub.add('gone').token, keyFile });
  t.after(() => agent.stop({ goodbye: false }));
  const done = agent.start();
  await until(() => hub.get('gone').status === 'online');
  hub.remove('gone');
  await assert.rejects(done, /refused this host/);
  await agent.stop();
  const fresh = createAgent({ hub: url, name: 'never', keyFile: join(folder, 'none.json') });
  await assert.rejects(fresh.start(), /no join token/);
});

test('a revoked key falls back to the new join token', async (t) => {
  const { hub, url, folder } = await setup(t);
  const keyFile = join(folder, 'key.json');
  const first = createAgent({ hub: url, name: 'app', token: hub.add('app').token, keyFile });
  t.after(() => first.stop({ goodbye: false }));
  first.start();
  await until(() => hub.get('app').status === 'online');
  await first.stop({ goodbye: false });
  const { token } = hub.issueToken('app');
  const second = createAgent({ hub: url, name: 'app', token, keyFile });
  t.after(() => second.stop({ goodbye: false }));
  second.start();
  await until(() => hub.get('app').status === 'online');
  assert.notEqual(second.key, first.key);
  await second.stop();
});

test('the agent keeps trying while the hub is down', async (t) => {
  const { folder } = await setup(t);
  const events = [];
  const agent = createAgent({ hub: 'http://127.0.0.1:9', name: 'patient', token: 'hj_x', keyFile: join(folder, 'k.json'), onEvent: (e) => events.push(e.type) });
  t.after(() => agent.stop({ goodbye: false }));
  agent.start();
  await until(() => events.includes('unreachable'));
  await agent.stop();
});

test('the agent refuses plain http to another machine unless allowed', () => {
  assert.throws(() => hubUrl('http://hub.example.net:4176'), /in the clear/);
  assert.equal(hubUrl('http://hub.example.net:4176', { allowHttp: true }).origin, 'http://hub.example.net:4176');
  assert.equal(hubUrl('https://hub.example.net:4176/ignored/path').origin, 'https://hub.example.net:4176');
  assert.equal(hubUrl('http://127.0.0.1:4176').origin, 'http://127.0.0.1:4176');
  assert.throws(() => hubUrl('ftp://hub'), /http or https/);
});

test('the agent listener speaks only the protocol', async (t) => {
  const { hub, url } = await setup(t);
  const { token } = hub.add('p');
  assert.equal((await fetch(new URL('/agent/v1/hello', url))).status, 405);
  assert.equal((await post(url, '/api/hosts', {})).status, 404);
  assert.equal((await post(url, '/agent/v1/hello', 'not json')).status, 400);
  const plain = await fetch(new URL('/agent/v1/hello', url), { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' });
  assert.equal(plain.status, 415);
  assert.equal((await post(url, '/agent/v1/hello', { protocol: 1, name: 'p', pad: 'x'.repeat(20_000) })).status, 413);
  const old = await post(url, '/agent/v1/hello', { protocol: 9, name: 'p', token });
  assert.equal(old.status, 426);
  assert.deepEqual(old.body.protocols, [1]);
  const joined = await post(url, '/agent/v1/hello', { protocol: 1, name: 'p', token });
  assert.equal(joined.status, 201);
  const beat = await post(url, '/agent/v1/heartbeat', { sentAt: Date.now() }, { Authorization: `Bearer ${joined.body.key}` });
  assert.equal(beat.status, 200);
  assert.equal(beat.body.heartbeatMs, 1000);
  const wrong = await post(url, '/agent/v1/heartbeat', {}, { Authorization: 'Bearer hk_nope' });
  assert.equal(wrong.status, 401);
  assert.equal((await post(url, '/agent/v1/bye', {}, { Authorization: `Bearer ${joined.body.key}` })).status, 200);
  assert.equal(hub.get('p').status, 'left');
});
