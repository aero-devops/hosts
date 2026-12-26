import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { readFacts } from './facts.js';
import { NAME } from './hub.js';

const PROTOCOL = 1;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

class AgentError extends Error {
  constructor(message, { fatal = false } = {}) {
    super(message);
    this.fatal = fatal;
  }
}

/** Checks a hub URL. Plain http is accepted only on this machine unless allowed. */
export function hubUrl(value, { allowHttp = false } = {}) {
  let url;
  try { url = new URL(value); } catch { throw new Error('The hub must be an http or https URL'); }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('The hub must be an http or https URL');
  if (url.protocol === 'http:' && !LOOPBACK.has(url.hostname) && !allowHttp) {
    throw new Error('Plain http would send the host key in the clear. Use an https hub, or pass --allow-http on a private network or tunnel you trust');
  }
  return new URL(url.origin);
}

function post(base, path, body, { key, ca, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, base);
    const payload = JSON.stringify(body);
    const headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), 'User-Agent': 'aero-hosts-agent' };
    if (key) headers.Authorization = `Bearer ${key}`;
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const request = send(url, { method: 'POST', headers, ca, timeout: timeoutMs }, (response) => {
      const chunks = [];
      let size = 0;
      response.on('data', (chunk) => { size += chunk.length; if (size <= 64 * 1024) chunks.push(chunk); });
      response.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { parsed = null; }
        resolve({ status: response.statusCode, body: parsed ?? {} });
      });
      response.on('error', reject);
    });
    request.on('timeout', () => request.destroy(new Error(`No answer from the hub within ${timeoutMs / 1000} s`)));
    request.on('error', reject);
    request.end(payload);
  });
}

/**
 * The agent: runs on the machine being registered. It joins once with its
 * join token, keeps the host key it receives in `keyFile`, and then sends a
 * heartbeat with the machine's facts at the interval the hub asks for.
 *
 * The agent never accepts commands from the hub. If the hub refuses its
 * credentials (the host was removed or given a new token) it stops.
 */
export function createAgent({
  hub,
  name,
  token,
  keyFile,
  ca,
  allowHttp = false,
  facts = readFacts,
  onEvent = () => {},
  timeoutMs = 5000,
  maxBackoffMs = 30_000,
  now = Date.now,
}) {
  const base = hubUrl(hub, { allowHttp });
  if (typeof name !== 'string' || !NAME.test(name)) throw new Error('The host name has 1 to 64 letters, digits, - or _');
  if (!keyFile) throw new Error('The agent needs a file to keep its host key in');
  let key = null;
  let stopped = false;
  let wake = null;
  let joined = false;
  let done = null;
  const emit = (type, message) => { try { onEvent({ at: now(), type, message }); } catch { /* listeners must not stop the agent */ } };

  function sleep(ms) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => { wake = null; resolve(); }, ms);
      wake = () => { clearTimeout(timer); wake = null; resolve(); };
    });
  }

  async function loadKey() {
    try {
      const saved = JSON.parse(await readFile(keyFile, 'utf8'));
      if (saved?.hub === base.origin && saved?.name === name && typeof saved.key === 'string') return saved.key;
    } catch { /* no saved key yet */ }
    return null;
  }

  async function saveKey(value) {
    await mkdir(dirname(keyFile), { recursive: true, mode: 0o700 });
    const temporary = `${keyFile}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify({ hub: base.origin, name, key: value, joinedAt: new Date(now()).toISOString() }, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, keyFile);
  }

  const options = () => ({ ca, timeoutMs });

  async function handshake() {
    const attempts = [];
    if (key) attempts.push({ key });
    if (token) attempts.push({ token });
    if (!attempts.length) throw new AgentError('No saved host key and no join token. Add the host on the hub and pass its join token with --token', { fatal: true });
    for (const attempt of attempts) {
      const answer = await post(base, '/agent/v1/hello', { protocol: PROTOCOL, name, token: attempt.token, sentAt: now(), facts: facts() }, { ...options(), key: attempt.key });
      if (answer.status === 201 && typeof answer.body.key === 'string') {
        key = answer.body.key;
        token = undefined;
        await saveKey(key);
        emit('joined', `Joined the hub at ${base.origin} as ${name}`);
        return answer.body;
      }
      if (answer.status === 200) {
        emit('connected', `Connected to the hub at ${base.origin} as ${name}`);
        return answer.body;
      }
      if (answer.status === 401) continue;
      if (answer.status === 426) throw new AgentError(`The hub speaks protocol ${answer.body.protocols?.join(', ') ?? 'unknown'}; this agent speaks ${PROTOCOL}`, { fatal: true });
      throw new AgentError(`The hub answered ${answer.status}${answer.body.error ? `: ${answer.body.error}` : ''}`);
    }
    throw new AgentError('The hub refused this host. It may have been removed, or its join token was used, expired or replaced. Ask for a new join token and pass it with --token', { fatal: true });
  }

  const clamp = (ms) => Math.min(300_000, Math.max(1000, Number.isFinite(ms) ? ms : 5000));

  async function run() {
    key = await loadKey();
    let backoff = 1000;
    while (!stopped) {
      let hello;
      try {
        hello = await handshake();
        joined = true;
        backoff = 1000;
      } catch (error) {
        if (error.fatal) throw error;
        emit('unreachable', `Could not reach the hub: ${error.message}. Trying again in ${Math.round(backoff / 1000)} s`);
        await sleep(backoff);
        backoff = Math.min(maxBackoffMs, backoff * 2);
        continue;
      }
      let interval = clamp(hello.heartbeatMs);
      let rttMs = null;
      let failing = false;
      while (!stopped) {
        await sleep(interval);
        if (stopped) break;
        const started = performance.now();
        let answer;
        try {
          answer = await post(base, '/agent/v1/heartbeat', { sentAt: now(), rttMs, facts: facts() }, { ...options(), key });
        } catch (error) {
          rttMs = null;
          if (!failing) emit('unreachable', `Heartbeat failed: ${error.message}. Still trying every ${Math.round(interval / 1000)} s`);
          failing = true;
          continue;
        }
        if (answer.status === 200) {
          rttMs = Math.round(performance.now() - started);
          if (answer.body.heartbeatMs) interval = clamp(answer.body.heartbeatMs);
          if (failing) emit('connected', 'Heartbeats are reaching the hub again');
          failing = false;
          continue;
        }
        if (answer.status === 401) {
          joined = false;
          emit('refused', 'The hub refused the host key');
          break;
        }
        if (!failing) emit('unreachable', `The hub answered ${answer.status} to a heartbeat. Still trying`);
        failing = true;
      }
    }
  }

  return {
    get key() { return key; },
    /** Starts the agent. The promise it returns settles when the agent ends: it rejects if the hub refuses the host. */
    start() {
      if (!done) done = run();
      return done;
    },
    /** Says goodbye to the hub, so it shows the host as left rather than lost, and stops. */
    async stop({ goodbye = true } = {}) {
      stopped = true;
      wake?.();
      // Let a heartbeat already on its way land first, so it cannot arrive after the goodbye.
      await done?.catch(() => {});
      if (goodbye && joined && key) {
        await post(base, '/agent/v1/bye', {}, { ca, timeoutMs: 2000, key }).catch(() => {});
        joined = false;
      }
      emit('stopped', 'Agent stopped');
    },
  };
}
