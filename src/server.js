import { createServer as createHttpServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { HubError } from './hub.js';
import { readJson } from './agent-server.js';

const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
const STATIC = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/thermals.js', ['thermals.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/fonts.css', ['fonts.css', 'text/css; charset=utf-8']],
  ['/fonts/PixelifySans.ttf', ['fonts/PixelifySans.ttf', 'font/ttf']],
  ['/fonts/SpaceMono-Regular.ttf', ['fonts/SpaceMono-Regular.ttf', 'font/ttf']],
  ['/favicon.png', ['favicon.png', 'image/png']],
]);

function json(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(value));
}

/**
 * The dashboard and the management API. Listen on loopback only: it adds
 * hosts and hands out join tokens, and it has no user authentication.
 */
export function createHostsServer(hub) {
  return createHttpServer(async (request, response) => {
    response.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; connect-src 'self'; script-src 'self'; style-src 'self'; object-src 'none'; frame-ancestors 'none'");
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('X-Frame-Options', 'DENY');
    const host = request.headers.host ?? '';
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) return json(response, 403, { error: 'Local host only' });
    let url;
    try { url = new URL(request.url, `http://${host}`); }
    catch { return json(response, 400, { error: 'Invalid URL' }); }
    const read = request.method === 'GET' || request.method === 'HEAD';

    try {
      if (read && url.pathname === '/health') return json(response, 200, { status: 'ok' });
      if (read && url.pathname === '/api/snapshot') return json(response, 200, hub.snapshot());
      if (read && url.pathname === '/api/events') return json(response, 200, { events: hub.events() });
      if (url.pathname === '/api/hosts' || url.pathname.startsWith('/api/hosts/')) {
        const match = /^\/api\/hosts(?:\/([a-zA-Z0-9_-]{1,64})(?:\/(token))?)?$/.exec(url.pathname);
        if (!match) return json(response, 404, { error: 'Not found' });
        const [, name, action] = match;
        if (read && !name) return json(response, 200, { hosts: hub.list() });
        if (read && name && !action) return json(response, 200, hub.get(name));
        if (read) return json(response, 405, { error: 'Use POST' });
        // Changes need the same browser guard as Core's controls.
        if (request.headers['x-aero-control'] !== '1' || (request.headers.origin && request.headers.origin !== `http://${host}`)) {
          return json(response, 403, { error: 'Control request denied' });
        }
        if (request.method === 'POST' && !name) {
          const body = await readJson(request, 1024);
          return json(response, 201, hub.add(body.name));
        }
        if (request.method === 'POST' && name && action === 'token') return json(response, 200, hub.issueToken(name));
        if (request.method === 'DELETE' && name && !action) return json(response, 200, hub.remove(name));
        return json(response, 405, { error: 'Method not allowed' });
      }
    } catch (error) {
      if (error instanceof HubError) return json(response, error.status, { error: error.message });
      return json(response, 500, { error: 'Hub error' });
    }

    if (read && STATIC.has(url.pathname)) {
      const [filename, contentType] = STATIC.get(url.pathname);
      try {
        const body = await readFile(join(PUBLIC_DIR, filename));
        response.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-store' });
        return response.end(body);
      } catch {
        return json(response, 500, { error: 'Static asset unavailable' });
      }
    }
    return json(response, 404, { error: 'Not found' });
  });
}
