const WORDS = {
  added: 'added, waiting for its agent',
  token: 'given a new join token',
  joined: 'joined',
  connected: 'connected',
  late: 'is late',
  lost: 'is lost',
  back: 'is back',
  left: 'left',
  expired: 'join token expired',
  removed: 'removed',
  refused: 'refused credentials',
};

/** One line per hub event, for the terminal. */
export function describe(event) {
  const time = new Date(event.at).toISOString();
  const who = event.host ?? 'unknown host';
  return `${time} ${event.type.padEnd(9)} ${who} ${WORDS[event.type] ?? event.type}${event.detail ? ` (${event.detail})` : ''}`;
}

/** Events worth telling someone about: a host arrived, went quiet, or came back. */
export const NOTIFY = new Set(['joined', 'lost', 'back', 'left', 'removed']);

/**
 * Posts an event as JSON to a webhook:
 * { "at", "host", "type", "detail" }.
 */
export function webhook(url, { timeoutMs = 5000, fetchImpl = globalThis.fetch } = {}) {
  return async function post(event) {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'aero-hosts' },
      body: JSON.stringify(event),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error(`Webhook answered ${response.status}`);
  };
}
