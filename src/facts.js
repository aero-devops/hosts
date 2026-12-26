import os from 'node:os';

export const AGENT_VERSION = '0.1.0';

/** What an agent reports about the machine it runs on. */
export function readFacts() {
  const cpus = os.cpus();
  return {
    hostname: os.hostname(),
    platform: process.platform,
    release: os.release(),
    arch: process.arch,
    cpus: cpus.length,
    cpuModel: cpus[0]?.model?.trim() || null,
    memoryBytes: os.totalmem(),
    freeMemoryBytes: os.freemem(),
    uptimeSeconds: Math.round(os.uptime()),
    load: process.platform === 'win32' ? null : os.loadavg().map((value) => Number(value.toFixed(2))),
    agent: AGENT_VERSION,
    runtime: `node ${process.version}`,
  };
}

const TEXT = ['hostname', 'platform', 'release', 'arch', 'cpuModel', 'agent', 'runtime'];
const COUNTS = ['cpus', 'memoryBytes', 'freeMemoryBytes', 'uptimeSeconds'];

function text(value) {
  if (typeof value !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const clean = value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 128);
  return clean || null;
}

function count(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.min(value, Number.MAX_SAFE_INTEGER) : null;
}

/**
 * Facts arrive from the network, so the hub keeps only the fields it knows,
 * of the type it expects, and of bounded size. Anything else is dropped.
 */
export function cleanFacts(input) {
  const facts = {};
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  for (const key of TEXT) facts[key] = text(source[key]);
  for (const key of COUNTS) facts[key] = count(source[key]);
  facts.load = Array.isArray(source.load) && source.load.length === 3 && source.load.every((v) => count(v) !== null)
    ? source.load.map((v) => Number(v.toFixed(2)))
    : null;
  return facts;
}
