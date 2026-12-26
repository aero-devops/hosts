# Aero Hosts

![Plate 5, Thermals: to the right of the word Hosts, warm plumes rise from separate sources and bend over in the wind; one has lifted off its source and drifts away, one is only just starting](docs/banner.png)

Aero Hosts registers the machines you run things on with one hub, and shows which of them still check in. You add a host on the hub and get a single-use join token. A small agent on that machine trades the token for a key of its own, then sends a heartbeat with a few facts about the machine. The hub's dashboard and local API show every host as online, late, lost or left.

![The Hosts dashboard: a form to add a host, then one band per host where its heartbeats rise as a warm plume, with the machine's facts below](docs/dashboard.png)

Each host in the dashboard is a band of warm air. Every heartbeat the hub received rises from the host's source at the left and is carried right as it ages, so a steady beat draws a plume. A late host has clear air at its source; a lost host's plume has lifted off and drifts away; a host whose agent has not joined is still air.

## Run the demo

Requires Node.js 20 or later. Hosts has no dependencies.

```sh
cd hosts
npm run demo
```

Open the URL printed in the terminal. The demo runs a hub and four agents on this machine that stand in for four remote ones. Three beat steadily. The fourth, quarry, keeps going away, sometimes with a goodbye and sometimes without a word, so you can watch it turn late, lost, left and back. A fifth host is added but never joined. Events are also printed in the terminal.

## Register a real machine

On the machine that will be the hub:

```sh
node src/cli.js hub --listen 0.0.0.0:4176
```

The dashboard opens on `http://127.0.0.1:4175` and agents connect on port 4176. Add a host from the dashboard, or in another terminal:

```sh
node src/cli.js add web-1
```

That prints the join command. On the machine you are registering, with a copy of this repository and Node.js 20:

```sh
node src/cli.js agent --hub https://hub.example.net:4176 --name web-1 --token hj_...
```

The token can also be passed in the `AERO_HOSTS_TOKEN` environment variable so it stays out of the shell history. The agent saves its key in `~/.aero/hosts-agent-web-1.json` (change it with `--key-file`) and needs no token after that. Run it under your service manager (systemd, launchd, a Windows service, or Aero Core) to keep it running; when it is stopped normally it says goodbye and the host shows as left.

The other commands talk to the running hub: `list`, `token <name>` (a new join token; the old key stops working at once) and `remove <name>`.

## Configuration

`node src/cli.js hub --config hosts.json` reads a file like this:

```json
{
  "port": 4175,
  "listen": "0.0.0.0:4176",
  "url": "https://hub.example.net:4176",
  "tls": { "cert": "hub-cert.pem", "key": "hub-key.pem" },
  "data": "aero-hosts.json",
  "heartbeatMs": 5000,
  "lateAfterMs": 15000,
  "lostAfterMs": 60000,
  "joinTtlMs": 3600000,
  "notify": { "webhook": "https://example.net/aero-hosts" }
}
```

| Key | Default | Meaning |
| --- | --- | --- |
| `port` | 4175 | Dashboard and API port, always on `127.0.0.1` |
| `listen` | `127.0.0.1:4176` | Address of the agent listener. Use `0.0.0.0:4176` to accept other machines. |
| `url` | from `listen` | The address agents should use, shown in join commands |
| `tls` | none | Certificate and key files for the agent listener |
| `data` | `aero-hosts.json` | Where the hub keeps its hosts |
| `heartbeatMs` | 5000 | How often agents send a heartbeat |
| `lateAfterMs`, `lostAfterMs` | 3 and 12 heartbeats | Silence before a host is late, then lost |
| `joinTtlMs` | 1 hour | How long a join token stays valid |
| `historyMs` | 5 minutes | How much heartbeat history the dashboard draws |
| `notify.webhook` | none | Receives `{ "at", "host", "type", "detail" }` when a host joins, is lost, comes back, leaves or is removed |

Paths are relative to the config file. `--port`, `--listen` and `--data` override the file.

## Security

- Two listeners, kept apart. The dashboard and API, which add hosts and hand out join tokens, listen on `127.0.0.1` only, refuse other host names, and have no user authentication. Do not expose them. The agent listener is the only part meant for the network, and it answers only the three protocol requests.
- Credentials are random 192-bit secrets. The hub stores only their SHA-256 digests, in a data file written with owner-only permissions. A join token works once and expires; a host key works only for its own host.
- Plain http sends the host key in the clear. Give the agent listener a certificate with `tls`, or keep it on a private network or tunnel (WireGuard, SSH). The agent refuses a plain-http hub on another machine unless you pass `--allow-http`, and accepts a private CA with `--ca ca.pem`.
- An address that sends twenty refused credentials in ten minutes is turned away until the window passes.
- Facts from agents are untrusted: the hub keeps only known fields of bounded size, and the dashboard shows them as text.
- The hub never sends commands. An agent only reports.

## Agent protocol

The agent and hub speak a small JSON protocol over HTTP, documented in [PROTOCOL.md](PROTOCOL.md): `hello` to join or reconnect, `heartbeat` on the interval the hub sets, and `bye` when the agent stops. An agent written in any language can join a hub.

## HTTP API

| Method | Path | Result |
| --- | --- | --- |
| GET | `/health` | Server health |
| GET | `/api/hosts` | Every host with its status, facts, last heartbeat, round trip and clock offset |
| GET | `/api/hosts/:name` | One host |
| GET | `/api/events` | Recent events: added, joined, connected, late, lost, back, left, expired, removed, refused |
| GET | `/api/snapshot` | Everything the dashboard draws, including recent heartbeat times |
| POST | `/api/hosts` | Add a host: `{ "name" }`. Returns its join token once. |
| POST | `/api/hosts/:name/token` | Issue a new join token and revoke the current key |
| DELETE | `/api/hosts/:name` | Remove a host |

Changes require the `X-Aero-Control: 1` header, as in Core. The header is a browser request guard, not user authentication.

## Use it from code

```js
import { openHub, createAgentServer, createAgent } from 'aero-hosts';

const hub = await openHub({ heartbeatMs: 5000 });
createAgentServer(hub).listen(4176, '127.0.0.1');
hub.start();
const { token } = hub.add('web-1');

const agent = createAgent({ hub: 'http://127.0.0.1:4176', name: 'web-1', token, keyFile: './web-1.key.json' });
agent.start();
```

## Limits

Hosts knows that a machine is there and what it is. It does not yet run anything on it, collect its metrics, or move files to it; those are for later components to build on the agent. The dashboard has no user accounts, so it stays on the hub machine. One hub keeps its hosts in one JSON file and is not replicated.

## Development

`npm test` runs the hub, protocol, agent, API and configuration checks, including real agents joining a hub over HTTP.
