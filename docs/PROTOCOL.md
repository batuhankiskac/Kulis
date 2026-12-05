# Kulis wire protocol (v1)

The Kulis server is a loopback-only, read-only HTTP server. The browser UI is a plain client of
this protocol, and so can be any script you write. Everything below is a public contract:
breaking changes bump `apiVersion`.

## Access rules

| Rule | Behaviour |
| --- | --- |
| Bind address | `127.0.0.1` only. There is no option to change it. |
| Methods | `GET` and `HEAD` only. Everything else returns **405** (`Allow: GET, HEAD`). |
| `Host` header | Must be exactly `127.0.0.1:<port>` or `localhost:<port>`. Anything else returns **403** (DNS-rebinding defence). |
| `Origin` header | If present it must equal `http://<Host>`. Anything else (including `null`) returns **403**. |
| Paths | Static files are served from `web/` only. Traversal attempts (`..`, encoded `%2e%2e`, `%2f`, backslashes, NUL) return **403**; unknown files **404**. |
| Headers | Every response carries a strict `Content-Security-Policy` (`default-src 'self'`), `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`. `/api/*` responses add `Cache-Control: no-store`. |

All strings in every payload are redacted at the API boundary: your home directory becomes `~`,
the OS username is replaced, secret-looking tokens become `[redacted]`, snippets are cut to 160
characters and projects are shown by folder name unless the server runs with `--show-paths`.

## JSON endpoints

| Endpoint | Returns |
| --- | --- |
| `GET /api/snapshot` | `{generatedAt, demo, ready, sessions: Session[], totals, health}` |
| `GET /api/stats` | `StatsPayload` (windows today/d7/d30, breakdowns, heatmap, streak, records) plus `generatedAt` |
| `GET /api/health` | `{adapters: AdapterHealth[], progress, ready, demo, version, uptimeMs, showPaths, serverTime}` |
| `GET /api/pricing` | `{updated, providers, models, unpriced: [{model, provider, tokens}], warnings, overridePath}` |
| `GET /api/events` | Server-Sent Events stream, described below |

### Session

```json
{
  "id": "string", "harness": "claude|omp|codex|vibe|agy", "parentId": "string|null",
  "inferredParent": false, "project": "folder name", "cwd": "string|null",
  "model": "string|null", "provider": "string|null", "title": "string|null",
  "startedAt": 0, "lastActivityAt": 0,
  "status": "running|waiting|idle|finished",
  "activity": [{"ts": 0, "type": "tool|message", "text": "string"}],
  "tokens": {"in": 0, "out": 0, "cacheRead": 0, "cacheWrite": 0},
  "children": ["session id"],
  "cost": {"apiEquivalentUsd": 0, "billedUsd": null, "basis": "billed|notional|unpriced|none", "partial": false}
}
```

`cost.basis` is the honesty field. `billed` means a paid provider reported real spend.
`notional` means the provider is free or flat-rate: `apiEquivalentUsd` is what the same tokens
would cost at API list prices, and `billedUsd` is `0`. `unpriced` means the model is missing from
`pricing.json`: the cost is unknown, never zero.

## /api/events (Server-Sent Events)

`GET /api/events` returns `text/event-stream`. Every message is a single `data:` line holding an
envelope, followed by a blank line:

```
data: {"v":1,"type":"patch","seq":7,"data":{"sessions":[...]}}
```

| Field | Meaning |
| --- | --- |
| `v` | Protocol version, always `1`. |
| `type` | `hello`, `patch`, `stats`, `notify` or `health`. |
| `seq` | Per-connection counter, strictly increasing, starting at 1 with `hello`. |
| `data` | Type-specific payload. |

### Event types

| `type` | `data` | When |
| --- | --- | --- |
| `hello` | `{apiVersion: 1, snapshot}` where `snapshot` has the same shape as `/api/snapshot` | Always first, immediately after connecting. |
| `patch` | `{sessions: Session[]}` : full replacement objects for changed sessions, keyed by `id` | Whenever sessions change. Bursts are coalesced (about 250 ms) and de-duplicated per session id. |
| `stats` | `StatsPayload` | About every 5 s, only when the numbers changed. |
| `notify` | `{id, title, body, level: "info"|"success"}` | When an agent or session finishes. Subagent finishes are toast-level; the server also raises a native macOS notification for root sessions unless `--no-notify`. Never sent before the first full scan completes. |
| `health` | `AdapterHealth` payload as in `/api/health` | When adapter state or indexing progress changes. |

### Heartbeat and reconnects

* A comment line `: heartbeat` is sent every 15 s to keep proxies and the browser connection alive.
  Comments carry no `seq`.
* There is **no** `Last-Event-ID` resume. After a reconnect the client simply receives a fresh
  `hello` snapshot and should replace its state wholesale.
* Slow clients are dropped: when a connection's write buffer exceeds the limit (1 MiB by default)
  the server closes it. `EventSource` reconnects by itself and resyncs through `hello`.

### Minimal client

```js
const es = new EventSource('/api/events');
es.onmessage = (ev) => {
  const { v, type, seq, data } = JSON.parse(ev.data);
  if (v !== 1) return;
  if (type === 'hello') console.log('sessions', data.snapshot.sessions.length);
  if (type === 'patch') console.log('changed', data.sessions.map((s) => s.id));
};
```
