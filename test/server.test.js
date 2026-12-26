import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { openHub } from '../src/hub.js';
import { createHostsServer } from '../src/server.js';

async function setup(t) {
  const hub = await openHub({ agentUrl: 'https://hub.example.net:4176' });
  const server = createHostsServer(hub);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { server.closeAllConnections(); await new Promise((r) => server.close(r)); await hub.stop(); });
  return { hub, base };
}

const control = { 'Content-Type': 'application/json', 'X-Aero-Control': '1' };

test('hosts are added, given tokens and removed through the API', async (t) => {
  const { hub, base } = await setup(t);
  const added = await fetch(`${base}/api/hosts`, { method: 'POST', headers: control, body: JSON.stringify({ name: 'web-1' }) });
  assert.equal(added.status, 201);
  const body = await added.json();
  assert.equal(body.name, 'web-1');
  assert.match(body.token, /^hj_/);
  assert.equal((await fetch(`${base}/api/hosts`, { method: 'POST', headers: control, body: JSON.stringify({ name: 'web-1' }) })).status, 409);
  assert.equal((await fetch(`${base}/api/hosts`, { method: 'POST', headers: control, body: JSON.stringify({ name: 'no spaces' }) })).status, 400);
  const list = await (await fetch(`${base}/api/hosts`)).json();
  assert.deepEqual(list.hosts.map((h) => [h.name, h.status]), [['web-1', 'waiting']]);
  assert.equal(JSON.stringify(list).includes(body.token), false);
  const one = await (await fetch(`${base}/api/hosts/web-1`)).json();
  assert.equal(one.name, 'web-1');
  const token = await fetch(`${base}/api/hosts/web-1/token`, { method: 'POST', headers: control });
  assert.equal(token.status, 200);
  assert.notEqual((await token.json()).token, body.token);
  assert.equal((await fetch(`${base}/api/hosts/web-1`, { method: 'DELETE', headers: control })).status, 200);
  assert.equal((await fetch(`${base}/api/hosts/web-1`)).status, 404);
  assert.deepEqual(hub.list(), []);
});

test('changes need the control header and a same-origin request', async (t) => {
  const { base } = await setup(t);
  const plain = await fetch(`${base}/api/hosts`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"name":"x"}' });
  assert.equal(plain.status, 403);
  const foreign = await fetch(`${base}/api/hosts`, { method: 'POST', headers: { ...control, Origin: 'http://evil.example' }, body: '{"name":"x"}' });
  assert.equal(foreign.status, 403);
});

test('requests for another host name are refused', async (t) => {
  const { base } = await setup(t);
  const { port } = new URL(base);
  const status = await new Promise((resolve, reject) => {
    request({ host: '127.0.0.1', port, path: '/api/hosts', headers: { Host: 'attacker.example' } }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject).end();
  });
  assert.equal(status, 403);
});

test('the snapshot and the dashboard are served', async (t) => {
  const { hub, base } = await setup(t);
  hub.add('a');
  const snapshot = await (await fetch(`${base}/api/snapshot`)).json();
  assert.equal(snapshot.agentUrl, 'https://hub.example.net:4176');
  assert.deepEqual(snapshot.hosts[0].beats, []);
  assert.equal(snapshot.events[0].type, 'added');
  const page = await fetch(`${base}/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /default-src 'self'/);
  assert.match(await page.text(), /Aero Hosts/);
  for (const path of ['/app.js', '/thermals.js', '/style.css', '/favicon.png']) assert.equal((await fetch(`${base}${path}`)).status, 200, path);
  assert.equal((await fetch(`${base}/health`)).status, 200);
});
