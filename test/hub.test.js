import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HubError, openHub } from '../src/hub.js';
import { createFileStore, createMemoryStore } from '../src/store.js';

function clock(start = 1_000_000) {
  let t = start;
  const now = () => t;
  now.advance = (ms) => { t += ms; };
  return now;
}

async function hub(options = {}) {
  const now = clock();
  const events = [];
  const instance = await openHub({ heartbeatMs: 1000, lateAfterMs: 3000, lostAfterMs: 10_000, now, onEvent: (e) => events.push(e), ...options });
  return { hub: instance, now, events, types: () => events.map((e) => `${e.type}:${e.host}`) };
}

const refused = (fn, status) => assert.throws(fn, (error) => error instanceof HubError && error.status === status);

test('a join token is traded once for a host key', async () => {
  const { hub: h } = await hub();
  const { token, expiresAt } = h.add('web-1');
  assert.match(token, /^hj_/);
  assert.ok(expiresAt > 0);
  assert.equal(h.get('web-1').status, 'waiting');
  const joined = h.hello({ protocol: 1, name: 'web-1', token, facts: { hostname: 'w1' }, address: 'a' });
  assert.equal(joined.status, 201);
  assert.match(joined.body.key, /^hk_/);
  assert.equal(joined.body.heartbeatMs, 1000);
  assert.equal(h.get('web-1').status, 'online');
  assert.equal(h.get('web-1').facts.hostname, 'w1');
  refused(() => h.hello({ protocol: 1, name: 'web-1', token, address: 'a' }), 401);
  assert.equal(h.hello({ protocol: 1, name: 'web-1', key: joined.body.key, address: 'a' }).status, 200);
});

test('a token for one host does not join another, and wrong tokens are refused', async () => {
  const { hub: h, types } = await hub();
  const { token } = h.add('a');
  h.add('b');
  refused(() => h.hello({ protocol: 1, name: 'b', token, address: 'x' }), 401);
  refused(() => h.hello({ protocol: 1, name: 'a', token: `${token}x`, address: 'x' }), 401);
  refused(() => h.hello({ protocol: 1, name: 'a', address: 'x' }), 401);
  assert.ok(types().includes('refused:b'));
  assert.equal(h.get('a').status, 'waiting');
});

test('an unused join token expires', async () => {
  const { hub: h, now, types } = await hub({ joinTtlMs: 60_000 });
  const { token } = h.add('late-joiner');
  now.advance(60_001);
  h.check();
  assert.equal(h.get('late-joiner').status, 'expired');
  assert.ok(types().includes('expired:late-joiner'));
  refused(() => h.hello({ protocol: 1, name: 'late-joiner', token, address: 'x' }), 401);
});

test('status follows the heartbeats: online, late, lost, back', async () => {
  const { hub: h, now, types } = await hub();
  const { token } = h.add('db');
  const { key } = h.hello({ protocol: 1, name: 'db', token, address: 'x' }).body;
  now.advance(900);
  assert.equal(h.heartbeat({ key, sentAt: now() - 40, rttMs: 10, address: 'x' }).status, 200);
  assert.equal(h.get('db').rttMs, 10);
  assert.equal(h.get('db').clockOffsetMs, 35);
  now.advance(3001); h.check();
  assert.equal(h.get('db').status, 'late');
  now.advance(7000); h.check();
  assert.equal(h.get('db').status, 'lost');
  h.heartbeat({ key, address: 'x' });
  assert.equal(h.get('db').status, 'online');
  assert.deepEqual(types().slice(-3), ['late:db', 'lost:db', 'back:db']);
  assert.match(h.events().at(-1).detail, /after 10 s/);
});

test('a goodbye leaves the host as left, and a reconnect brings it back', async () => {
  const { hub: h, now, types } = await hub();
  const { token } = h.add('cache');
  const { key } = h.hello({ protocol: 1, name: 'cache', token, address: 'x' }).body;
  now.advance(500);
  h.bye({ key, address: 'x' });
  now.advance(60_000); h.check();
  assert.equal(h.get('cache').status, 'left');
  assert.equal(h.hello({ protocol: 1, name: 'cache', key, address: 'x' }).status, 200);
  assert.equal(h.get('cache').status, 'online');
  assert.deepEqual(types().slice(-2), ['left:cache', 'back:cache']);
});

test('a key works only for its own host name', async () => {
  const { hub: h } = await hub();
  const { key } = h.hello({ protocol: 1, name: 'one', token: h.add('one').token, address: 'x' }).body;
  h.add('two');
  refused(() => h.hello({ protocol: 1, name: 'two', key, address: 'x' }), 401);
});

test('a new join token revokes the key, and removal refuses the agent', async () => {
  const { hub: h } = await hub();
  const { key } = h.hello({ protocol: 1, name: 'app', token: h.add('app').token, address: 'x' }).body;
  const issued = h.issueToken('app');
  assert.equal(h.get('app').status, 'waiting');
  refused(() => h.heartbeat({ key, address: 'x' }), 401);
  const { key: second } = h.hello({ protocol: 1, name: 'app', token: issued.token, address: 'x' }).body;
  assert.notEqual(second, key);
  h.remove('app');
  refused(() => h.heartbeat({ key: second, address: 'x' }), 401);
  refused(() => h.get('app'), 404);
});

test('names, duplicates and protocol versions are checked', async () => {
  const { hub: h } = await hub();
  refused(() => h.add('../etc'), 400);
  refused(() => h.add(''), 400);
  h.add('ok');
  refused(() => h.add('ok'), 409);
  refused(() => h.hello({ protocol: 2, name: 'ok', token: 'x', address: 'x' }), 426);
  refused(() => h.hello({ protocol: 1, name: 'bad name', address: 'x' }), 400);
});

test('an address that keeps failing is turned away for a while', async () => {
  const { hub: h, now, events } = await hub();
  const { token } = h.add('web');
  for (let i = 0; i < 20; i++) refused(() => h.heartbeat({ key: 'hk_wrong', address: '203.0.113.9' }), 401);
  refused(() => h.hello({ protocol: 1, name: 'web', token, address: '203.0.113.9' }), 429);
  assert.equal(h.hello({ protocol: 1, name: 'web', token, address: '198.51.100.2' }).status, 201);
  assert.equal(events.filter((e) => e.type === 'refused').length, 1, 'refusals from one address are coalesced');
  now.advance(10 * 60_000);
  refused(() => h.heartbeat({ key: 'hk_wrong', address: '203.0.113.9' }), 401);
});

test('reported facts are reduced to known, bounded fields', async () => {
  const { hub: h } = await hub();
  h.hello({
    protocol: 1, name: 'f', token: h.add('f').token, address: 'x',
    facts: { hostname: `bad\u0000name${'x'.repeat(500)}`, cpus: -3, memoryBytes: 1024, load: [1, 2], extra: 'dropped', platform: 42 },
  });
  const { facts } = h.get('f');
  assert.equal(facts.hostname.length, 128);
  assert.ok(!facts.hostname.includes('\u0000'));
  assert.equal(facts.cpus, null);
  assert.equal(facts.memoryBytes, 1024);
  assert.equal(facts.load, null);
  assert.equal(facts.platform, null);
  assert.equal('extra' in facts, false);
});

test('the data file survives a restart and holds no usable secret', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'aero-hosts-test-'));
  try {
    const store = createFileStore(join(folder, 'hosts.json'));
    const now = clock();
    const first = await openHub({ store, now });
    const { token } = first.add('kept');
    const { key } = first.hello({ protocol: 1, name: 'kept', token, address: 'x' }).body;
    const pending = first.add('pending').token;
    await first.stop();
    const text = await readFile(join(folder, 'hosts.json'), 'utf8');
    assert.ok(!text.includes(key) && !text.includes(token) && !text.includes(pending));
    now.advance(60 * 60_000);
    const second = await openHub({ store, now, heartbeatMs: 1000, lateAfterMs: 3000, lostAfterMs: 10_000 });
    assert.equal(second.get('kept').status, 'online', 'a restarted hub gives hosts a full allowance');
    assert.equal(second.heartbeat({ key, address: 'x' }).status, 200);
    assert.equal(second.hello({ protocol: 1, name: 'pending', token: pending, address: 'x' }).status, 201);
    await second.stop();
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('heartbeat history is kept for historyMs only', async () => {
  const { hub: h, now } = await hub({ historyMs: 5000 });
  const { key } = h.hello({ protocol: 1, name: 'h', token: h.add('h').token, address: 'x' }).body;
  for (let i = 0; i < 10; i++) { now.advance(1000); h.heartbeat({ key, address: 'x' }); }
  const beats = h.snapshot().hosts[0].beats;
  assert.equal(beats.length, 6);
  assert.ok(beats.every((t) => now() - t <= 5000));
});

test('a memory store round-trips', async () => {
  const store = createMemoryStore();
  const h = await openHub({ store });
  h.add('m');
  await h.stop();
  assert.equal(store.read().hosts[0].name, 'm');
});
