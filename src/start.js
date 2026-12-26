import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { createAgentServer } from './agent-server.js';
import { isLoopback } from './config.js';
import { openHub } from './hub.js';
import { NOTIFY, describe, webhook } from './notify.js';
import { createHostsServer } from './server.js';
import { createFileStore } from './store.js';

/**
 * Opens the hub from a checked configuration and starts both listeners: the
 * dashboard and API on 127.0.0.1:`port`, and the agent listener on `listen`.
 */
export async function startHub(config, { store = createFileStore(config.data), log = console.log, now } = {}) {
  const send = config.notify.webhook ? webhook(config.notify.webhook) : null;
  const hub = await openHub({
    store,
    heartbeatMs: config.heartbeatMs,
    lateAfterMs: config.lateAfterMs,
    lostAfterMs: config.lostAfterMs,
    joinTtlMs: config.joinTtlMs,
    historyMs: config.historyMs,
    agentUrl: config.url,
    now,
    async onEvent(event) {
      log(describe(event));
      if (send && NOTIFY.has(event.type)) await send(event).catch((error) => log(`Webhook failed: ${error.message}`));
    },
  });
  const tls = config.tls ? { cert: await readFile(config.tls.cert), key: await readFile(config.tls.key) } : null;
  const dashboard = createHostsServer(hub);
  const agents = createAgentServer(hub, { tls });
  dashboard.listen(config.port, '127.0.0.1');
  agents.listen(config.listen.port, config.listen.host);
  await Promise.all([once(dashboard, 'listening'), once(agents, 'listening')]);
  hub.start();
  const warning = !tls && !isLoopback(config.listen.host)
    ? 'The agent listener is open to the network over plain http. Host keys cross it in the clear: add tls to the config, or keep it on a private network or tunnel.'
    : null;
  return {
    hub,
    dashboard,
    agents,
    warning,
    dashboardUrl: `http://127.0.0.1:${dashboard.address().port}`,
    async close() {
      dashboard.closeAllConnections?.();
      agents.closeAllConnections?.();
      await Promise.all([new Promise((resolve) => dashboard.close(resolve)), new Promise((resolve) => agents.close(resolve))]);
      await hub.stop();
    },
  };
}
