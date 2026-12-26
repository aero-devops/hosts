import { readFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { dirname, resolve } from 'node:path';

function httpUrl(value, label) {
  let url;
  try { url = new URL(value); } catch { throw new Error(`${label} must be an http URL`); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`${label} must be an http URL`);
  return url;
}

function port(value, label) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1 || number > 65535) throw new Error(`${label} must be a port between 1 and 65535`);
  return number;
}

/** "127.0.0.1:4176", "0.0.0.0:4176", "[::]:4176" or a bare port (loopback). */
export function parseListen(value) {
  const text = String(value);
  if (/^\d+$/.test(text)) return { host: '127.0.0.1', port: port(text, 'listen') };
  const match = /^(?:\[([0-9a-fA-F:.]+)\]|([a-zA-Z0-9.-]+)):(\d+)$/.exec(text);
  if (!match) throw new Error('listen must look like 127.0.0.1:4176 or 0.0.0.0:4176');
  return { host: match[1] ?? match[2], port: port(match[3], 'listen') };
}

function ms(value, fallback, min, max, label) {
  const number = value ?? fallback;
  if (!Number.isSafeInteger(number) || number < min || number > max) throw new Error(`${label} must be between ${min} and ${max}`);
  return number;
}

/** Validates the hub configuration; paths are resolved against `base`. */
export function checkConfig(document = {}, { base = process.cwd() } = {}) {
  if (!document || typeof document !== 'object' || Array.isArray(document)) throw new Error('Config must be a JSON object');
  const heartbeatMs = ms(document.heartbeatMs, 5000, 1000, 300_000, 'heartbeatMs');
  const lateAfterMs = ms(document.lateAfterMs, heartbeatMs * 3, heartbeatMs + 1, 3_600_000, 'lateAfterMs');
  const lostAfterMs = ms(document.lostAfterMs, Math.max(heartbeatMs * 12, lateAfterMs + heartbeatMs), lateAfterMs + 1, 24 * 3_600_000, 'lostAfterMs');
  const joinTtlMs = ms(document.joinTtlMs, 60 * 60_000, 60_000, 7 * 24 * 3_600_000, 'joinTtlMs');
  const historyMs = ms(document.historyMs, 5 * 60_000, 30_000, 60 * 60_000, 'historyMs');

  const listen = parseListen(document.listen ?? '127.0.0.1:4176');
  let tls = null;
  if (document.tls !== undefined && document.tls !== null) {
    if (typeof document.tls !== 'object' || typeof document.tls.cert !== 'string' || typeof document.tls.key !== 'string') throw new Error('tls must be { "cert": "path", "key": "path" }');
    tls = { cert: resolve(base, document.tls.cert), key: resolve(base, document.tls.key) };
  }
  let url;
  if (document.url !== undefined) url = httpUrl(document.url, 'url').origin;
  else {
    const name = listen.host === '0.0.0.0' || listen.host === '::' ? hostname() : listen.host;
    url = `${tls ? 'https' : 'http'}://${name.includes(':') ? `[${name}]` : name}:${listen.port}`;
  }

  if (document.data !== undefined && (typeof document.data !== 'string' || !document.data.trim())) throw new Error('data must be a file path');
  const data = resolve(base, document.data ?? 'aero-hosts.json');

  let notify = {};
  if (document.notify !== undefined) {
    if (!document.notify || typeof document.notify !== 'object') throw new Error('notify must be an object');
    if (document.notify.webhook !== undefined) notify = { webhook: httpUrl(document.notify.webhook, 'notify.webhook').href };
  }
  return { port: port(document.port ?? 4175, 'port'), listen, url, tls, data, heartbeatMs, lateAfterMs, lostAfterMs, joinTtlMs, historyMs, notify };
}

export async function readConfig(filePath) {
  const absolutePath = resolve(filePath);
  let document;
  try { document = JSON.parse(await readFile(absolutePath, 'utf8')); }
  catch (error) { throw new Error(`Could not read ${absolutePath}: ${error.message}`); }
  return { ...checkConfig(document, { base: dirname(absolutePath) }), filePath: absolutePath };
}

/** True when an address can only be reached from this machine. */
export function isLoopback(host) {
  return host === 'localhost' || host === '::1' || /^127\./.test(host);
}
