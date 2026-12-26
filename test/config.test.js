import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hostname } from 'node:os';
import { resolve } from 'node:path';
import { checkConfig, parseListen } from '../src/config.js';
import { describe } from '../src/notify.js';
import { readFacts, cleanFacts } from '../src/facts.js';

test('defaults keep everything on this machine', () => {
  const config = checkConfig({}, { base: '/srv' });
  assert.equal(config.port, 4175);
  assert.deepEqual(config.listen, { host: '127.0.0.1', port: 4176 });
  assert.equal(config.url, 'http://127.0.0.1:4176');
  assert.equal(config.data, resolve('/srv', 'aero-hosts.json'));
  assert.equal(config.heartbeatMs, 5000);
  assert.equal(config.lateAfterMs, 15_000);
  assert.equal(config.lostAfterMs, 60_000);
  assert.equal(config.tls, null);
});

test('listening on every address advertises this machine by name', () => {
  const config = checkConfig({ listen: '0.0.0.0:9000', tls: { cert: 'c.pem', key: 'k.pem' } }, { base: '/etc/aero' });
  assert.equal(config.url, `https://${hostname()}:9000`);
  assert.equal(config.tls.cert, resolve('/etc/aero', 'c.pem'));
  assert.equal(checkConfig({ listen: '0.0.0.0:9000', url: 'https://hub.example.net:9000/x' }).url, 'https://hub.example.net:9000');
});

test('listen addresses are parsed', () => {
  assert.deepEqual(parseListen('4300'), { host: '127.0.0.1', port: 4300 });
  assert.deepEqual(parseListen('[::]:4176'), { host: '::', port: 4176 });
  assert.deepEqual(parseListen('10.0.0.2:4176'), { host: '10.0.0.2', port: 4176 });
  assert.throws(() => parseListen('nowhere'), /listen must/);
  assert.throws(() => parseListen('1.2.3.4:70000'), /port/);
});

test('bad values are refused', () => {
  assert.throws(() => checkConfig([]), /JSON object/);
  assert.throws(() => checkConfig({ heartbeatMs: 10 }), /heartbeatMs/);
  assert.throws(() => checkConfig({ heartbeatMs: 5000, lateAfterMs: 4000 }), /lateAfterMs/);
  assert.throws(() => checkConfig({ lateAfterMs: 20_000, lostAfterMs: 20_000 }), /lostAfterMs/);
  assert.throws(() => checkConfig({ tls: { cert: 'only' } }), /tls/);
  assert.throws(() => checkConfig({ notify: { webhook: 'file:///etc/passwd' } }), /webhook/);
  assert.throws(() => checkConfig({ url: 'ftp://x' }), /url/);
});

test('this machine reports facts the hub keeps whole', () => {
  const facts = readFacts();
  assert.deepEqual(cleanFacts(facts), facts);
  assert.ok(facts.cpus >= 1);
});

test('events read as one line', () => {
  const line = describe({ at: 0, host: 'db', type: 'lost', detail: 'last heard 61 s ago' });
  assert.equal(line, '1970-01-01T00:00:00.000Z lost      db is lost (last heard 61 s ago)');
});
