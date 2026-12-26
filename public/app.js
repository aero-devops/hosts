import { paint, thermalField } from './thermals.js';

const hostsElement = document.querySelector('#hosts');
const message = document.querySelector('#message');
const eventsElement = document.querySelector('#events');
const hostCount = document.querySelector('#host-count');
const onlineCount = document.querySelector('#online-count');
const serverTime = document.querySelector('#server-time');
const agentsAt = document.querySelector('#agents-at');
const form = document.querySelector('#add-form');
const nameInput = document.querySelector('#host-name');
const join = document.querySelector('#join');

const CELL = 4;
const bands = new Map();
let snapshot = null;
let receivedAt = 0;

function ago(ms) {
  if (ms < 90_000) return `${Math.max(0, Math.round(ms / 1000))} s ago`;
  if (ms < 90 * 60_000) return `${Math.round(ms / 60_000)} min ago`;
  if (ms < 36 * 3_600_000) return `${Math.round(ms / 3_600_000)} h ago`;
  return `${Math.round(ms / 86_400_000)} days ago`;
}

function span(ms) {
  if (ms < 120_000) return `${Math.round(ms / 1000)} s`;
  if (ms < 2 * 3_600_000) return `${Math.round(ms / 60_000)} min`;
  if (ms < 72 * 3_600_000) return `${Math.round(ms / 3_600_000)} h`;
  return `${Math.round(ms / 86_400_000)} days`;
}

function bytes(value) {
  if (value === null || value === undefined) return null;
  const gb = value / 1024 ** 3;
  return gb >= 1 ? `${gb.toFixed(gb < 10 ? 1 : 0)} GB` : `${Math.round(value / 1024 ** 2)} MB`;
}

const now = () => (snapshot ? snapshot.at + (performance.now() - receivedAt) : Date.now());

function band(name) {
  if (!bands.has(name)) {
    const canvas = document.createElement('canvas');
    canvas.className = 'thermal';
    canvas.setAttribute('aria-hidden', 'true');
    bands.set(name, { canvas, seed: [...name].reduce((sum, c) => sum + c.charCodeAt(0), 0) % 17 });
  }
  return bands.get(name);
}

function draw(entry) {
  const { canvas, host } = entry;
  if (!host || !snapshot) return;
  const cols = Math.max(40, Math.floor(canvas.clientWidth / CELL));
  const rows = Math.max(12, Math.floor(canvas.clientHeight / CELL));
  if (canvas.width !== cols || canvas.height !== rows) { canvas.width = cols; canvas.height = rows; }
  const at = now();
  const ages = host.beats.map((t) => at - t);
  const ctx = canvas.getContext('2d');
  ctx.putImageData(paint(thermalField(cols, rows, ages, snapshot.historyMs, entry.seed), cols, rows, ctx.createImageData(cols, rows)), 0, 0);
}

// About eight frames a second: the plume drifts with the clock, and
// error-diffused grain shimmers if it is recomputed every frame.
let frame = 0;
function animate() {
  if (frame++ % 7 === 0) for (const entry of bands.values()) if (entry.canvas.isConnected) draw(entry);
  requestAnimationFrame(animate);
}
requestAnimationFrame(animate);

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function statusLine(host, at) {
  switch (host.status) {
    case 'online': return `Online. Last heartbeat ${ago(at - host.lastSeenAt)}.`;
    case 'late': return `Late. No heartbeat for ${span(at - host.lastSeenAt)}.`;
    case 'lost': return `Lost. Last heard ${ago(at - host.lastSeenAt)}.`;
    case 'left': return `Left ${ago(at - host.leftAt)}: its agent stopped and said goodbye.`;
    case 'expired': return 'Its join token expired before an agent used it. Issue a new one.';
    default: return `Waiting for its agent. The join token is valid until ${new Date(host.joinExpiresAt).toLocaleTimeString()}.`;
  }
}

function factsLines(host) {
  const f = host.facts;
  const machine = [];
  if (f) {
    machine.push(f.hostname, [f.platform, f.arch].filter(Boolean).join(' '));
    if (f.cpus) machine.push(`${f.cpus} cpu${f.cpus === 1 ? '' : 's'}`);
    if (f.memoryBytes) machine.push(`${bytes(f.memoryBytes)} memory${f.freeMemoryBytes !== null ? `, ${Math.round((1 - f.freeMemoryBytes / f.memoryBytes) * 100)} % in use` : ''}`);
    if (f.uptimeSeconds !== null) machine.push(`up ${span(f.uptimeSeconds * 1000)}`);
    if (f.load) machine.push(`load ${f.load.join(' ')}`);
  }
  const link = [];
  if (host.address) link.push(`from ${host.address}`);
  if (host.rttMs !== null) link.push(`round trip ${host.rttMs} ms`);
  if (host.clockOffsetMs !== null) {
    link.push(Math.abs(host.clockOffsetMs) < 500 ? 'clock in step' : `clock ${Math.abs(host.clockOffsetMs) >= 2000 ? span(Math.abs(host.clockOffsetMs)) : `${Math.abs(host.clockOffsetMs)} ms`} ${host.clockOffsetMs > 0 ? 'behind' : 'ahead of'} the hub`);
  }
  if (f?.agent) link.push(`agent ${f.agent}${f.runtime ? ` on ${f.runtime}` : ''}`);
  if (f?.release) link.push(`${f.platform ?? 'system'} ${f.release}`);
  const block = element('div', 'facts');
  for (const line of [machine, link]) if (line.filter(Boolean).length) block.append(element('p', '', line.filter(Boolean).join('  ·  ')));
  return block;
}

async function control(method, path, body) {
  const response = await fetch(path, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Aero-Control': '1' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const answer = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(answer.error ?? `Request failed: ${response.status}`);
  return answer;
}

function showJoin(issued) {
  document.querySelector('#join-title').textContent = `Join token for ${issued.name}, valid until ${new Date(issued.expiresAt).toLocaleTimeString()}. On that machine, from a copy of this repository, run:`;
  document.querySelector('#join-command').textContent = `node src/cli.js agent --hub ${snapshot?.agentUrl ?? 'http://127.0.0.1:4176'} --name ${issued.name} --token ${issued.token}`;
  join.hidden = false;
}

function button(label, className, run) {
  const node = element('button', `action ${className}`, label);
  node.type = 'button';
  node.addEventListener('click', async () => {
    node.disabled = true;
    try { await run(); await refresh({ once: true }); }
    catch (error) { message.textContent = error.message; }
    finally { node.disabled = false; }
  });
  return node;
}

function hostSection(host) {
  const at = now();
  const entry = band(host.name);
  entry.host = host;
  const section = element('article', 'host');
  section.dataset.status = host.status;
  const head = element('div', 'host-head');
  const left = element('div');
  left.append(element('h3', '', host.name), element('div', 'meta', statusLine(host, at)));
  const right = element('div', 'actions');
  right.append(element('span', `tag ${host.status === 'online' ? 'on' : 'off'}`, host.status));
  head.append(left, right);
  const axis = element('div', 'axis');
  axis.append(element('span', '', 'now'), element('span', '', span(snapshot.historyMs) + ' ago'));
  const actions = right;
  actions.append(
    button('New join token', 'quiet', async () => {
      if (host.status !== 'waiting' && host.status !== 'expired' && !confirm(`Give ${host.name} a new join token? Its agent's key stops working at once.`)) return;
      showJoin(await control('POST', `/api/hosts/${encodeURIComponent(host.name)}/token`));
    }),
    button('Remove', 'quiet', async () => {
      if (!confirm(`Remove ${host.name}? Its agent will be refused.`)) return;
      await control('DELETE', `/api/hosts/${encodeURIComponent(host.name)}`);
      bands.delete(host.name);
    }),
  );
  section.append(head, entry.canvas, axis, factsLines(host));
  return section;
}

const WORDS = { added: 'added', token: 'new join token', joined: 'joined', connected: 'connected', late: 'late', lost: 'lost', back: 'back', left: 'left', expired: 'token expired', removed: 'removed', refused: 'refused' };

function render() {
  const sections = snapshot.hosts.map(hostSection);
  if (!sections.length) {
    sections.push(element('div', 'empty', 'No hosts yet. Add one above, then run the agent on that machine with the command shown.'));
  }
  hostsElement.replaceChildren(...sections);
  for (const name of bands.keys()) if (!snapshot.hosts.some((host) => host.name === name)) bands.delete(name);

  eventsElement.textContent = snapshot.events.length
    ? [...snapshot.events].reverse().map((event) => `${new Date(event.at).toLocaleTimeString()}  ${(WORDS[event.type] ?? event.type).padEnd(14)} ${event.host ?? ''}${event.detail ? `  (${event.detail})` : ''}`).join('\n')
    : 'Hosts joining, going quiet and coming back will be listed here.';
  const online = snapshot.hosts.filter((host) => host.status === 'online').length;
  const attention = snapshot.hosts.filter((host) => host.status === 'late' || host.status === 'lost').length;
  hostCount.textContent = `${snapshot.hosts.length} host${snapshot.hosts.length === 1 ? '' : 's'}`;
  onlineCount.textContent = attention ? `${online} online · ${attention} quiet` : `${online} online`;
  serverTime.textContent = `Updated ${new Date(snapshot.at).toLocaleTimeString()}`;
  agentsAt.textContent = `Agents connect to ${snapshot.agentUrl}`;
}

let timer = null;
async function refresh({ once = false } = {}) {
  try {
    const response = await fetch('/api/snapshot');
    if (!response.ok) throw new Error(`Request failed: ${response.status}`);
    snapshot = await response.json();
    receivedAt = performance.now();
    message.textContent = '';
    render();
  } catch (error) {
    message.textContent = error.message;
  }
  if (once) return;
  clearTimeout(timer);
  timer = setTimeout(refresh, Math.min(2000, Math.max(1000, snapshot?.heartbeatMs ?? 2000)));
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    showJoin(await control('POST', '/api/hosts', { name: nameInput.value.trim() }));
    nameInput.value = '';
    await refresh({ once: true });
  } catch (error) {
    message.textContent = error.message;
  }
});

refresh();
