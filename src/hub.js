import { cleanFacts } from './facts.js';
import { digest, matches, newSecret } from './secrets.js';
import { createMemoryStore } from './store.js';

/** Agent protocol versions this hub speaks. See PROTOCOL.md. */
export const PROTOCOLS = [1];
export const NAME = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const HEX = /^[0-9a-f]{64}$/;
const EVENTS_KEPT = 200;
const BEATS_KEPT = 1000;
const FAILURE_LIMIT = 20;
const FAILURE_WINDOW_MS = 10 * 60_000;

export class HubError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/**
 * The registry of hosts and the judge of their status.
 *
 * A host is added by name and receives a single-use join token. Its agent
 * trades the token for a host key in the handshake, then sends a heartbeat
 * every `heartbeatMs`. From the time of the last heartbeat the hub says
 * whether the host is online, late (`lateAfterMs` without one) or lost
 * (`lostAfterMs` without one). A host whose agent said goodbye has left.
 *
 * Statuses: waiting (added, not joined yet), expired (its join token ran
 * out), online, late, lost, left.
 */
export async function openHub({
  store = createMemoryStore(),
  heartbeatMs = 5000,
  lateAfterMs = heartbeatMs * 3,
  lostAfterMs = heartbeatMs * 12,
  joinTtlMs = 60 * 60_000,
  historyMs = 5 * 60_000,
  saveEveryMs = 30_000,
  agentUrl = null,
  onEvent = () => {},
  now = Date.now,
} = {}) {
  if (!(heartbeatMs > 0 && lateAfterMs > heartbeatMs && lostAfterMs > lateAfterMs)) {
    throw new Error('Need 0 < heartbeatMs < lateAfterMs < lostAfterMs');
  }
  const document = await store.load();
  const records = new Map();
  const byKeyDigest = new Map();
  for (const entry of document.hosts) {
    if (!entry || typeof entry.name !== 'string' || !NAME.test(entry.name) || records.has(entry.name)) continue;
    const record = {
      name: entry.name,
      addedAt: entry.addedAt ?? null,
      joinDigest: HEX.test(entry.joinDigest ?? '') ? entry.joinDigest : null,
      joinExpiresAt: entry.joinExpiresAt ?? null,
      keyDigest: HEX.test(entry.keyDigest ?? '') ? entry.keyDigest : null,
      joinedAt: entry.joinedAt ?? null,
      lastSeenAt: entry.lastSeenAt ?? null,
      leftAt: entry.leftAt ?? null,
      address: typeof entry.address === 'string' ? entry.address : null,
      facts: entry.facts ? cleanFacts(entry.facts) : null,
      clockOffsetMs: Number.isFinite(entry.clockOffsetMs) ? entry.clockOffsetMs : null,
      rttMs: Number.isFinite(entry.rttMs) ? entry.rttMs : null,
      beats: [],
    };
    records.set(record.name, record);
    if (record.keyDigest) byKeyDigest.set(record.keyDigest, record);
  }

  const startedAt = now();
  const events = [];
  const failures = new Map();
  const lastStatus = new Map();
  const refusedAt = new Map();
  let dirty = false;
  let checkTimer = null;
  let saveTimer = null;

  function statusOf(record, at) {
    if (!record.keyDigest) return record.joinDigest && at > record.joinExpiresAt ? 'expired' : 'waiting';
    if (record.leftAt !== null && record.leftAt >= (record.lastSeenAt ?? 0)) return 'left';
    // A hub that has just started gives every host a full allowance before
    // calling it late, instead of judging it by the time the hub was down.
    const quiet = at - Math.max(record.lastSeenAt ?? 0, startedAt);
    if (quiet > lostAfterMs) return 'lost';
    if (quiet > lateAfterMs) return 'late';
    return 'online';
  }
  for (const record of records.values()) lastStatus.set(record.name, statusOf(record, startedAt));

  function emit(type, host, detail = null, at = now()) {
    const event = { at, host, type, detail };
    events.push(event);
    if (events.length > EVENTS_KEPT) events.shift();
    try { Promise.resolve(onEvent(event)).catch(() => {}); } catch { /* a listener must not break the hub */ }
    return event;
  }

  function toDocument() {
    return {
      version: 1,
      hosts: [...records.values()].map(({ beats, ...record }) => record),
    };
  }

  async function save() {
    dirty = false;
    await store.save(toDocument());
  }

  function view(record, at, { beats = false } = {}) {
    const status = statusOf(record, at);
    const result = {
      name: record.name,
      status,
      addedAt: record.addedAt,
      joinedAt: record.joinedAt,
      lastSeenAt: record.lastSeenAt,
      leftAt: record.leftAt,
      joinExpiresAt: record.keyDigest ? null : record.joinExpiresAt,
      address: record.address,
      clockOffsetMs: record.clockOffsetMs,
      rttMs: record.rttMs,
      facts: record.facts,
    };
    if (beats) result.beats = record.beats.filter((t) => at - t <= historyMs);
    return result;
  }

  function guard(address, at) {
    const entry = failures.get(address);
    if (entry && at - entry.since < FAILURE_WINDOW_MS && entry.count >= FAILURE_LIMIT) {
      throw new HubError(429, 'Too many refused attempts from this address; try again later');
    }
  }

  function refuse(address, name, at) {
    let entry = failures.get(address);
    if (!entry || at - entry.since >= FAILURE_WINDOW_MS) entry = { since: at, count: 0 };
    entry.count += 1;
    failures.set(address, entry);
    if (failures.size > 5000) {
      for (const [key, value] of failures) if (at - value.since >= FAILURE_WINDOW_MS) failures.delete(key);
    }
    // One event per address per minute is enough to see that it is happening.
    if (!(at - (refusedAt.get(address) ?? -Infinity) < 60_000)) {
      refusedAt.set(address, at);
      if (refusedAt.size > 5000) refusedAt.clear();
      emit('refused', NAME.test(name ?? '') ? name : null, `from ${address}`, at);
    }
    throw new HubError(401, 'The hub does not accept these credentials');
  }

  function byKey(key) {
    if (typeof key !== 'string' || key.length > 200) return null;
    return byKeyDigest.get(digest(key)) ?? null;
  }

  function seen(record, { facts, sentAt, rttMs, address }, at) {
    record.lastSeenAt = at;
    if (facts !== undefined) record.facts = cleanFacts(facts);
    record.address = typeof address === 'string' ? address.slice(0, 64) : null;
    if (Number.isFinite(rttMs) && rttMs >= 0 && rttMs <= 60_000) record.rttMs = Math.round(rttMs);
    if (Number.isFinite(sentAt)) {
      // Hub time minus agent time, allowing for half of the last round trip.
      record.clockOffsetMs = Math.round(at - sentAt - (record.rttMs ?? 0) / 2);
    }
    record.beats.push(at);
    while (record.beats.length > BEATS_KEPT || (record.beats.length && at - record.beats[0] > historyMs)) record.beats.shift();
    dirty = true;
  }

  function issue(record, at) {
    const token = newSecret('hj');
    record.joinDigest = digest(token);
    record.joinExpiresAt = at + joinTtlMs;
    return { name: record.name, token, expiresAt: record.joinExpiresAt };
  }

  function known(name) {
    const record = records.get(name);
    if (!record) throw new HubError(404, 'Unknown host');
    return record;
  }

  /** Statuses move by time alone: compare each host with its last status. */
  function check(at = now()) {
    for (const record of records.values()) {
      const status = statusOf(record, at);
      const before = lastStatus.get(record.name);
      if (status === before) continue;
      lastStatus.set(record.name, status);
      if (status === 'late' || status === 'lost' || status === 'expired') {
        const quiet = record.lastSeenAt ? `last heard ${Math.round((at - record.lastSeenAt) / 1000)} s ago` : null;
        emit(status, record.name, status === 'expired' ? 'its join token was not used in time' : quiet, at);
      }
    }
  }

  return {
    PROTOCOLS,
    heartbeatMs,
    lateAfterMs,
    lostAfterMs,
    historyMs,
    agentUrl,

    add(name) {
      if (typeof name !== 'string' || !NAME.test(name)) throw new HubError(400, 'A host name has 1 to 64 letters, digits, - or _, and starts with a letter or digit');
      if (records.has(name)) throw new HubError(409, 'A host with that name exists');
      const at = now();
      const record = {
        name, addedAt: at, joinDigest: null, joinExpiresAt: null, keyDigest: null, joinedAt: null,
        lastSeenAt: null, leftAt: null, address: null, facts: null, clockOffsetMs: null, rttMs: null, beats: [],
      };
      records.set(name, record);
      const issued = issue(record, at);
      lastStatus.set(name, 'waiting');
      emit('added', name, null, at);
      save().catch(() => {});
      return issued;
    },

    /** A new join token. The host's current key stops working at once. */
    issueToken(name) {
      const record = known(name);
      const at = now();
      if (record.keyDigest) byKeyDigest.delete(record.keyDigest);
      record.keyDigest = null;
      record.leftAt = null;
      const issued = issue(record, at);
      lastStatus.set(name, 'waiting');
      emit('token', name, 'new join token issued; the old key no longer works', at);
      save().catch(() => {});
      return issued;
    },

    remove(name) {
      const record = known(name);
      records.delete(name);
      lastStatus.delete(name);
      if (record.keyDigest) byKeyDigest.delete(record.keyDigest);
      emit('removed', name);
      save().catch(() => {});
      return { removed: name };
    },

    /**
     * The handshake. An agent with a host key proves it with the key; an
     * agent without one presents the join token it was given, once.
     */
    hello({ protocol, name, token, key, facts, sentAt, address = 'unknown' }) {
      const at = now();
      guard(address, at);
      if (!PROTOCOLS.includes(protocol)) throw new HubError(426, `This hub speaks protocol ${PROTOCOLS.join(', ')}`);
      if (typeof name !== 'string' || !NAME.test(name)) throw new HubError(400, 'hello needs a valid host name');
      const reply = { protocol, name, heartbeatMs, hubTime: at };
      const keyed = byKey(key);
      if (keyed && keyed.name === name) {
        const before = lastStatus.get(name);
        const quietMs = at - (keyed.lastSeenAt ?? at);
        seen(keyed, { facts, sentAt, address }, at);
        lastStatus.set(name, 'online');
        if (before === 'late' || before === 'lost' || before === 'left') emit('back', name, `agent restarted after ${Math.round(quietMs / 1000)} s`, at);
        else emit('connected', name, `from ${address}`, at);
        return { status: 200, body: reply };
      }
      const record = records.get(name);
      if (typeof token === 'string' && record?.joinDigest && at <= record.joinExpiresAt && matches(token, record.joinDigest)) {
        const hostKey = newSecret('hk');
        record.keyDigest = digest(hostKey);
        byKeyDigest.set(record.keyDigest, record);
        record.joinDigest = null;
        record.joinExpiresAt = null;
        record.joinedAt = at;
        record.leftAt = null;
        seen(record, { facts, sentAt, address }, at);
        lastStatus.set(name, 'online');
        emit('joined', name, `from ${address}`, at);
        save().catch(() => {});
        return { status: 201, body: { ...reply, key: hostKey } };
      }
      return refuse(address, name, at);
    },

    heartbeat({ key, facts, sentAt, rttMs, address = 'unknown' }) {
      const at = now();
      guard(address, at);
      const record = byKey(key);
      if (!record) return refuse(address, null, at);
      const before = lastStatus.get(record.name);
      const quietMs = at - (record.lastSeenAt ?? at);
      seen(record, { facts, sentAt, rttMs, address }, at);
      lastStatus.set(record.name, 'online');
      if (before === 'late' || before === 'lost' || before === 'left') emit('back', record.name, `after ${Math.round(quietMs / 1000)} s`, at);
      return { status: 200, body: { heartbeatMs, hubTime: at } };
    },

    bye({ key, address = 'unknown' }) {
      const at = now();
      guard(address, at);
      const record = byKey(key);
      if (!record) return refuse(address, null, at);
      record.leftAt = at;
      if (record.lastSeenAt === null || record.lastSeenAt > at) record.lastSeenAt = at;
      lastStatus.set(record.name, 'left');
      emit('left', record.name, null, at);
      save().catch(() => {});
      return { status: 200, body: {} };
    },

    list: () => [...records.values()].sort((a, b) => a.name.localeCompare(b.name)).map((record) => view(record, now())),
    get: (name) => view(known(name), now()),
    events: () => [...events],
    snapshot() {
      const at = now();
      return {
        at,
        heartbeatMs,
        lateAfterMs,
        lostAfterMs,
        historyMs,
        agentUrl,
        hosts: [...records.values()].sort((a, b) => a.name.localeCompare(b.name)).map((record) => view(record, at, { beats: true })),
        events: [...events],
      };
    },

    check,
    save,
    start() {
      if (checkTimer) return;
      checkTimer = setInterval(() => check(), Math.max(250, Math.min(1000, heartbeatMs / 2)));
      saveTimer = setInterval(() => { if (dirty) save().catch(() => {}); }, saveEveryMs);
    },
    async stop() {
      clearInterval(checkTimer);
      clearInterval(saveTimer);
      checkTimer = null;
      saveTimer = null;
      await save();
    },
  };
}
