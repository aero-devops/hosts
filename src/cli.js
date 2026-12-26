#!/usr/bin/env node
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { readFile } from 'node:fs/promises';
import { createAgent } from './agent.js';
import { checkConfig } from './config.js';
import { startHub } from './start.js';

const USAGE = `Aero Hosts

  aero-hosts hub [--config file] [--port 4175] [--listen 127.0.0.1:4176] [--data file]
      Run the hub: the dashboard on 127.0.0.1:4175 and the agent listener.

  aero-hosts add <name>          Register a host and print its join command
  aero-hosts token <name>        Give a host a new join token (its key stops working)
  aero-hosts remove <name>       Forget a host
  aero-hosts list                Show every host and its status
      These talk to a running hub; --api http://127.0.0.1:4175 to point elsewhere.

  aero-hosts agent --hub <url> --name <name> [--token <token>] [--key-file file] [--ca file] [--allow-http]
      Run the agent on the machine to register. The join token can also be
      given in the AERO_HOSTS_TOKEN environment variable.`;

const [command = 'hub', ...rest] = process.argv.slice(2);
const flags = new Set(['--allow-http']);

function argument(flag) {
  const index = rest.indexOf(flag);
  return index >= 0 ? rest[index + 1] : undefined;
}

function positional() {
  for (let i = 0; i < rest.length; i++) {
    if (rest[i].startsWith('--')) { if (!flags.has(rest[i])) i++; continue; }
    return rest[i];
  }
  return undefined;
}

async function api(method, path, body) {
  const base = argument('--api') ?? 'http://127.0.0.1:4175';
  let response;
  try {
    response = await fetch(new URL(path, base), {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Aero-Control': '1' },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Error(`No hub answered at ${base}. Start one with: aero-hosts hub`);
  }
  const answer = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(answer.error ?? `Hub answered ${response.status}`);
  return answer;
}

function printJoin(issued, agentUrl) {
  console.log(`Join token for ${issued.name}, valid until ${new Date(issued.expiresAt).toLocaleString()} and usable once:\n`);
  console.log(`  ${issued.token}\n`);
  console.log('On that machine, from a copy of this repository, run:\n');
  console.log(`  node src/cli.js agent --hub ${agentUrl} --name ${issued.name} --token ${issued.token}\n`);
}

const ago = (ms) => (ms < 90_000 ? `${Math.round(ms / 1000)} s ago` : ms < 5_400_000 ? `${Math.round(ms / 60_000)} min ago` : `${Math.round(ms / 3_600_000)} h ago`);

async function hub() {
  const configPath = argument('--config');
  let document = {};
  let base = process.cwd();
  if (configPath) {
    const absolutePath = resolve(configPath);
    try { document = JSON.parse(await readFile(absolutePath, 'utf8')); }
    catch (error) { throw new Error(`Could not read ${absolutePath}: ${error.message}`); }
    base = dirname(absolutePath);
  }
  if (argument('--port')) document.port = Number(argument('--port'));
  if (argument('--listen')) document.listen = argument('--listen');
  if (argument('--data')) document.data = resolve(argument('--data'));
  const final = checkConfig(document, { base });
  const running = await startHub(final);
  const listen = running.agents.address();
  console.log(`Aero Hosts dashboard at ${running.dashboardUrl}`);
  console.log(`Agents connect to ${final.url} (listening on ${listen.address}:${listen.port}). Heartbeat every ${final.heartbeatMs / 1000} s; late after ${final.lateAfterMs / 1000} s, lost after ${final.lostAfterMs / 1000} s.`);
  console.log(`Hosts are kept in ${final.data}`);
  if (running.warning) console.warn(`Warning: ${running.warning}`);
  let closing = false;
  async function shutdown() {
    if (closing) return;
    closing = true;
    await running.close();
    process.exit(0);
  }
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

async function agent() {
  const name = argument('--name');
  const hubUrl = argument('--hub');
  if (!hubUrl || !name) throw new Error('agent needs --hub <url> and --name <name>');
  const caPath = argument('--ca');
  const instance = createAgent({
    hub: hubUrl,
    name,
    token: argument('--token') ?? process.env.AERO_HOSTS_TOKEN,
    keyFile: resolve(argument('--key-file') ?? join(homedir(), '.aero', `hosts-agent-${name}.json`)),
    ca: caPath ? await readFile(resolve(caPath)) : undefined,
    allowHttp: rest.includes('--allow-http'),
    onEvent: (event) => console.log(`${new Date(event.at).toISOString()} ${event.message}`),
  });
  let closing = false;
  async function shutdown() {
    if (closing) return;
    closing = true;
    await instance.stop();
    process.exit(0);
  }
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  // A parent process (such as the demo) can ask for a clean stop over IPC.
  process.on('message', (message) => { if (message === 'stop') shutdown(); });
  await instance.start();
}

try {
  if (command === 'hub') await hub();
  else if (command === 'agent') await agent();
  else if (command === 'add' || command === 'token') {
    const name = positional();
    if (!name) throw new Error(`${command} needs a host name`);
    const issued = command === 'add'
      ? await api('POST', '/api/hosts', { name })
      : await api('POST', `/api/hosts/${encodeURIComponent(name)}/token`);
    const { agentUrl } = await api('GET', '/api/snapshot');
    printJoin(issued, agentUrl);
  } else if (command === 'remove') {
    const name = positional();
    if (!name) throw new Error('remove needs a host name');
    await api('DELETE', `/api/hosts/${encodeURIComponent(name)}`);
    console.log(`Removed ${name}. Its agent will be refused from now on.`);
  } else if (command === 'list') {
    const { hosts } = await api('GET', '/api/hosts');
    if (!hosts.length) console.log('No hosts yet. Add one with: aero-hosts add <name>');
    for (const host of hosts) {
      const seen = host.lastSeenAt ? `last heard ${ago(Date.now() - host.lastSeenAt)}` : 'never heard from';
      const what = host.facts ? `${host.facts.hostname ?? '?'} · ${host.facts.platform ?? '?'} ${host.facts.arch ?? ''}`.trim() : '';
      console.log(`${host.name.padEnd(20)} ${host.status.padEnd(8)} ${seen.padEnd(22)} ${what}`);
    }
  } else if (command === 'help' || command === '--help' || command === '-h') {
    console.log(USAGE);
  } else {
    throw new Error(`Unknown command ${command}\n\n${USAGE}`);
  }
} catch (error) {
  console.error(`Aero Hosts: ${error.message}`);
  process.exitCode = 1;
}
