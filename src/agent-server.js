import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { HubError } from './hub.js';

const LIMIT = 16 * 1024;

function json(response, status, value) {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(body);
}

/** Reads a JSON object body of at most `limit` bytes. */
export function readJson(request, limit = LIMIT) {
  return new Promise((resolve, reject) => {
    const type = request.headers['content-type'] ?? '';
    if (!/^application\/json(;|$)/i.test(type)) return reject(new HubError(415, 'Send JSON'));
    if (Number(request.headers['content-length'] ?? 0) > limit) return reject(new HubError(413, 'Body too large'));
    const chunks = [];
    let size = 0;
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new HubError(413, 'Body too large'));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('error', reject);
    request.on('end', () => {
      let value;
      try { value = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
      catch { return reject(new HubError(400, 'Body is not valid JSON')); }
      if (!value || typeof value !== 'object' || Array.isArray(value)) return reject(new HubError(400, 'Body must be a JSON object'));
      resolve(value);
    });
  });
}

function bearer(request) {
  const match = /^Bearer ([A-Za-z0-9_-]{1,200})$/.exec(request.headers.authorization ?? '');
  return match ? match[1] : undefined;
}

/**
 * The listener agents connect to. It speaks only the agent protocol
 * (PROTOCOL.md): three POST endpoints, JSON in and out, small bodies, short
 * timeouts. Unlike the dashboard it may face the network, so give it a
 * certificate (`tls: { cert, key }`) unless every agent is on a private
 * network or tunnel you trust.
 */
export function createAgentServer(hub, { tls = null } = {}) {
  async function handle(request, response) {
    const address = request.socket.remoteAddress ?? 'unknown';
    const route = /^\/agent\/v1\/(hello|heartbeat|bye)$/.exec((request.url ?? '').split('?')[0]);
    if (!route) return json(response, 404, { error: 'Not found' });
    if (request.method !== 'POST') return json(response, 405, { error: 'Use POST' });
    try {
      const body = await readJson(request);
      const key = bearer(request);
      let result;
      if (route[1] === 'hello') {
        result = hub.hello({ protocol: body.protocol, name: body.name, token: body.token, key, facts: body.facts, sentAt: body.sentAt, address });
      } else if (route[1] === 'heartbeat') {
        result = hub.heartbeat({ key, facts: body.facts, sentAt: body.sentAt, rttMs: body.rttMs, address });
      } else {
        result = hub.bye({ key, address });
      }
      return json(response, result.status, result.body);
    } catch (error) {
      if (error instanceof HubError) {
        const body = { error: error.message };
        if (error.status === 426) body.protocols = hub.PROTOCOLS;
        if (error.status === 401) response.setHeader('WWW-Authenticate', 'Bearer');
        if (error.status === 429) response.setHeader('Retry-After', '600');
        return json(response, error.status, body);
      }
      return json(response, 500, { error: 'Hub error' });
    }
  }
  const server = tls ? createHttpsServer({ cert: tls.cert, key: tls.key }, handle) : createHttpServer(handle);
  server.headersTimeout = 5000;
  server.requestTimeout = 10_000;
  server.keepAliveTimeout = 5000;
  server.maxHeadersCount = 30;
  return server;
}
