# Agent protocol, version 1

This is the contract between the Hosts hub and its agents. An agent built from this page, in any language, can join a hub. Changes that would break an existing agent get a new version number; the hub lists the versions it speaks.

## Transport

The agent sends `POST` requests with a JSON object body (`Content-Type: application/json`, at most 16 KiB) to the hub's agent listener and receives JSON. Use HTTPS unless the agent and hub share a private network or tunnel. Every request after joining carries the host key:

```
Authorization: Bearer hk_...
```

Times are milliseconds since the Unix epoch.

## Credentials

- A **join token** (`hj_...`) is issued when a host is added on the hub. It names one host, works once, and expires (one hour by default).
- A **host key** (`hk_...`) is issued in exchange for the join token. The agent keeps it and uses it from then on. Issuing a new join token for the host revokes its key; removing the host revokes it too.

The hub stores only SHA-256 digests of both.

## `POST /agent/v1/hello`

The handshake. Sent when the agent starts, and again whenever the hub stops accepting heartbeats.

```json
{ "protocol": 1, "name": "web-1", "token": "hj_...", "sentAt": 1798259874606, "facts": { } }
```

Send `token` only to join; once the agent has a key, send the key in the `Authorization` header instead. If both are present the hub tries the key first.

| Status | Body | Meaning |
| --- | --- | --- |
| 201 | `{ "protocol", "name", "key", "heartbeatMs", "hubTime" }` | Joined. Keep `key`; the join token is spent. |
| 200 | `{ "protocol", "name", "heartbeatMs", "hubTime" }` | The key was accepted. |
| 400 | `{ "error" }` | The body or the name is not valid. |
| 401 | `{ "error" }` | Refused: unknown host, wrong, used or expired token, or revoked key. Do not retry with the same credentials. |
| 426 | `{ "error", "protocols": [1] }` | The hub does not speak this version. |
| 429 | `{ "error" }` | Too many refused attempts from this address. Wait (see `Retry-After`). |

## `POST /agent/v1/heartbeat`

Sent every `heartbeatMs`, as the hub's last answer said.

```json
{ "sentAt": 1798259879615, "rttMs": 3, "facts": { } }
```

`rttMs` is the round trip of the previous heartbeat, or `null`. The hub uses it with `sentAt` to estimate how far the agent's clock is from its own.

| Status | Body | Meaning |
| --- | --- | --- |
| 200 | `{ "heartbeatMs", "hubTime" }` | Recorded. Use the new `heartbeatMs` from now on. |
| 401 | `{ "error" }` | The key is no longer accepted. Go back to `hello`. |

## `POST /agent/v1/bye`

Sent when the agent stops on purpose, with an empty body `{}`. The hub then shows the host as **left** rather than waiting for it to become **lost**. Answers `200 {}` or `401`.

## Facts

Every field is optional. The hub keeps these and drops anything else: text fields are cut to 128 characters, numbers must be finite and not negative.

| Field | Type | Example |
| --- | --- | --- |
| `hostname` | text | `"build-02"` |
| `platform` | text | `"linux"`, `"win32"`, `"darwin"` |
| `release` | text | `"6.8.0-49-generic"` |
| `arch` | text | `"x64"`, `"arm64"` |
| `cpus` | number | `8` |
| `cpuModel` | text | `"AMD EPYC 7763"` |
| `memoryBytes`, `freeMemoryBytes` | number | `16868503552` |
| `uptimeSeconds` | number | `455` |
| `load` | three numbers, or `null` | `[0.02, 0.05, 0]` |
| `agent` | text | `"0.1.0"` |
| `runtime` | text | `"node v22.24.0"` |

## Status

The hub judges each host by the time of its last heartbeat:

| Status | When |
| --- | --- |
| waiting | Added; no agent has joined yet |
| expired | Its join token ran out unused |
| online | Heard from within `lateAfterMs` (default three heartbeats) |
| late | Silent for longer than `lateAfterMs` |
| lost | Silent for longer than `lostAfterMs` (default twelve heartbeats) |
| left | Its agent said goodbye |

When the hub itself restarts, every host gets a full allowance from the moment the hub started before it can be called late.

## What the hub never does

The protocol only flows from agent to hub. The hub sends no commands, and an agent runs nothing it receives.
