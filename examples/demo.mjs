// Hosts on its own: a hub, and four agents on this machine standing in for
// four remote ones. Three beat steadily. One keeps going away, sometimes
// cleanly and sometimes without a word, so the hub shows it late, lost,
// left and back again. A fifth host is added but no agent ever joins it.
import { fork } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkConfig } from '../src/config.js';
import { startHub } from '../src/start.js';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const folder = await mkdtemp(join(tmpdir(), 'aero-hosts-demo-'));
const port = Number(process.env.PORT ?? 4175);
const config = checkConfig({
  port,
  listen: `127.0.0.1:${Number(process.env.AGENT_PORT ?? port + 1)}`,
  data: join(folder, 'hosts.json'),
  heartbeatMs: 1000,
  lateAfterMs: 3500,
  lostAfterMs: 10_000,
  historyMs: 120_000,
});
const running = await startHub(config);
const { hub } = running;

const agents = new Map();
function launch(name, token) {
  const args = ['agent', '--hub', config.url, '--name', name, '--key-file', join(folder, `${name}.key.json`)];
  if (token) args.push('--token', token);
  const child = fork(cli, args, { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  agents.set(name, child);
  child.on('exit', () => { if (agents.get(name) === child) agents.delete(name); });
}
const halt = (name, how) => {
  const child = agents.get(name);
  if (!child) return;
  // 'stop' lets the agent say goodbye; a hard kill is a machine that just went away.
  if (how === 'goodbye') child.send('stop');
  else child.kill('SIGKILL');
};

for (const name of ['harbor', 'mill', 'north']) launch(name, hub.add(name).token);
launch('quarry', hub.add('quarry').token);
hub.add('cellar');

// quarry: 25 s up, vanishes for 20 s, back for 25 s, leaves cleanly for 15 s, and so on.
const cycle = [['kill', 25_000], ['start', 20_000], ['goodbye', 25_000], ['start', 15_000]];
let step = 0;
function next() {
  const [action, wait] = cycle[step % cycle.length];
  setTimeout(() => {
    if (action === 'start') launch('quarry');
    else halt('quarry', action);
    step++;
    next();
  }, wait);
}
next();

console.log(`Aero Hosts demo at ${running.dashboardUrl}`);
console.log('Four agents on this machine stand in for four remote hosts; quarry keeps going away. Press Ctrl+C to stop.');

let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  for (const child of agents.values()) child.kill();
  await running.close();
  await rm(folder, { recursive: true, force: true });
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
