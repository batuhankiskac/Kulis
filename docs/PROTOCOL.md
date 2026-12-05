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
| `GET /api/stats` | `StatsPayload` (windows today/d7/d30, breakdowns, heatmap, streak, records, history) plus `generatedAt` |
| `GET /api/limits` | `LimitsPayload`, below |
| `GET /api/summary` | Small digest for menu-bar clients, below |
| `GET /api/session?id=<id>` | `SessionDetail` for one session; **404** for an unknown or missing id |
| `GET /api/health` | `{adapters: AdapterHealth[], progress, ready, demo, version, history, uptimeMs, showPaths, serverTime}`; `providerHealth` (7 days, `ProviderHealth[]`) is an additive field; `history` is `{state: "ok"|"off"}` or `{state: "unusable", reason, movedTo?, savingDisabled?}` when `~/.config/kulis/history.json` could not be read (it is moved aside to `history.json.bad-<ms>` before the first save, never overwritten) |
| `GET /api/models?window=today\|7d\|30d` | `{window, rows: ModelRow[], providers: ProviderHealth[]}`; an unknown or missing window means `7d`, and `window` echoes the one used (see Token speed, models and errors) |
| `GET /api/context` | `{entries: [{match, provider?, window, source: "bundled"\|"user"}], warnings: string[]}`: the context-window table, user entries (`~/.config/kulis/context.json`, hand-edited, read-only) first |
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
  "attention": {"kind": "permission", "since": 0, "tool": "bash"},
  "cost": {"apiEquivalentUsd": 0, "billedUsd": null, "basis": "billed|notional|unpriced|none", "partial": false}
}
```

`attention` is `null` unless the session needs the human:

| `kind` | Meaning | Notifies |
| --- | --- | --- |
| `input` | A root session ended its turn and waits for you. | yes (after 20 s, so a quick reply cancels it) |
| `permission` | A tool call has not started for 45 s. Only for harnesses that record tool starts (omp). | yes |
| `stalled` | A live session has been silent for 10 minutes while it should be working. | yes |
| `tool-quiet` | Quiet on a tool call for 45 s where approval cannot be told apart from a slow tool. | no |

`since` is when the condition began (from the transcript, epoch ms); `tool` names the pending tool for
the non-`input` kinds. Long-running tools (`Task`, `Agent`, `wait`, `sleep`, ...) are never `stalled`
or `tool-quiet`. `inferredParent: true` also covers a session started from another agent's shell
tool (`omp -p ...`): it is linked to the agent that ran the command. A parent with a running child is
reported as `running`.

### SessionDetail (`/api/session?id=`)

```json
{
  "id": "string",
  "timeline": [{"ts": 0, "type": "tool|message|user", "text": "string"}],
  "pendingTool": {"name": "Bash", "since": 0, "started": false},
  "exited": false,
  "errors": {"count": 0, "recent": [{"ts": 0, "kind": "tunnel", "status": 530, "text": "HTML error page (status 530)"}]}
}
```

`errors.recent` holds at most 5 failed calls, oldest first.

`timeline` holds up to 160 entries, oldest first. `pendingTool` is the last tool call without a
result yet (`started` is true once the harness recorded that it began), else `null`. `exited` is true
when the harness wrote its own exit marker after the last activity.

### Token speed, models and errors (additive, all optional)

`Session` (snapshot and patch frames) may carry, each only when there is something honest to show:

```json
{
  "speed": {"tps": 84.2, "basis": "measured|estimated", "ttftMs": 640, "prefillTps": 2100, "spark": [80, 91], "ts": 0, "live": true},
  "cache": {"ratio": 0.82, "savedUsd": 1.23, "basis": "billed|notional|unpriced|none"},
  "ctx": {"tokens": 66000, "window": 131072, "pct": 50.4, "level": "ok|warn|crit|unknown"},
  "errors": {"count": 3, "recent": [{"ts": 0, "kind": "rate_limit", "status": 429, "text": "string"}]}
}
```

- `speed` comes from the newest valid call (`spark`: up to 24 recent calls, oldest first). `live` is true when that call is younger than
  60 s. `basis: "estimated"` is a lower bound derived from record timestamps (no `ttftMs`/`prefillTps`); `"measured"` comes from
  harness-recorded duration/ttft. Absent when no call has a derivable speed.
- `cache.savedUsd` is a notional API-equivalent figure, `null` when the model's input or cache-read price is unknown (never 0).
- `ctx`: last call's prompt tokens (`in + cacheRead + cacheWrite`) against the model's window. `window`/`pct` are `null` and `level` is
  `unknown` for a model missing from the context table; `warn` from 80 %, `crit` from 95 %.
- `errors.recent`: at most 5, oldest first. `kind`: `rate_limit|tunnel|server|auth|client|timeout|overloaded|other`. `text` is sanitised and
  at most 120 chars (HTML bodies collapse to `HTML error page (status N)`).

`ModelRow` (per provider+model, harnesses merged): `{provider, model, harnesses[], calls, errors, errorRate|null, tpsP50|null, tpsP90|null,
speedBasis: "measured|estimated|mixed"|null, ttftP50|null, cacheRatio|null, cacheSavedUsd|null, tokens:{in,out,cacheRead,cacheWrite,total},
apiEquivalentUsd, billedUsd, lastErrorAt|null}`. `ProviderHealth`: `{provider, calls, errors, errorRate|null, lastErrorAt|null,
byStatus:{"429": n}, byKind:{kind: n}, lastErrorText|null}`. Percentiles come from fixed log-bucket histograms (accurate to one bin).
These also survive harness retention: `~/.config/kulis/history.json` stores them under the optional `stats.models`.

### StatsPayload.history

`history: {firstDay: "YYYY-MM-DD" | null, days: number}`: the first local day with any data and the
number of distinct days with data, including days kept only in the local history file
(`~/.config/kulis/history.json`) after the harness deleted the transcripts.

### LimitsPayload (`/api/limits` and the `limits` frame)

```json
{
  "generatedAt": 0,
  "providers": [{
    "id": "claude|codex|agy|nvidia-nim|...",
    "label": "Claude",
    "plan": {"name": "Max 5x", "monthlyUsd": 100},
    "source": "official|estimate|transcript|local|none",
    "asOf": 0,
    "note": "string|null",
    "windows": [{
      "id": "five_hour|seven_day|primary|secondary", "label": "5-hour",
      "usedPct": 0, "estimated": true, "resetsAt": 0, "windowMs": 18000000,
      "projection": {"pctPerHour": 0, "fullAt": 0},
      "localUsd": 0
    }],
    "rates": [{"id": "rpm", "label": "Requests / min", "used": 0, "cap": 40, "windowMs": 60000}],
    "value": {"apiEquivalentUsd30d": 0, "planUsd": 100}
  }]
}
```

* `source`: `official` = a fresh (< 5 min) official reading; `estimate` = calibrated from local usage
  (see `note` for the age of the last official reading); `transcript` = the official numbers a harness
  wrote into its transcript at its last call (Codex); `local` = local counts only (request rates, or
  local USD while no calibration exists); `none` = installed but no local limit data (Antigravity).
* `plan` is `null` when the plan id is unknown or has no price in `pricing/limits.json`.
  `value` compares the API-equivalent USD of the last 30 days with `plan.monthlyUsd`, or is `null`.
* `usedPct` is `null` when no honest number exists (no calibration yet, or the estimate is
  implausible). `estimated` marks anything that is not a fresh official reading. `resetsAt` is `null`
  when no window is running.
* `projection.fullAt` is when 100% would be reached at the pace of the last hour, `null` when not
  before the reset; `projection` itself is `null` without a calibration or pace.
* `localUsd` is the API-equivalent USD of local usage counted toward this window.

### Summary (`/api/summary`)

```json
{
  "running": 0, "waiting": 0,
  "attention": [{"id": "session id", "label": "Claude Code · title", "kind": "input|permission|stalled|tool-quiet"}],
  "today": {"apiEquivalentUsd": 0, "billedUsd": 0, "tokens": 0},
  "limits": [{"id": "claude", "label": "Claude · 5-hour", "window": "five_hour", "usedPct": 0, "resetsAt": 0, "estimated": true}]
}
```

`waiting` counts sessions whose attention kind is not `tool-quiet`. `attention` is ordered by
`since`, oldest first. `limits` has one entry per window that has a `usedPct`; `id` is the provider id
and `window` the window id from `LimitsPayload`.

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
| `type` | `hello`, `patch`, `stats`, `notify`, `health` or `limits`. |
| `seq` | Per-connection counter, strictly increasing, starting at 1 with `hello`. |
| `data` | Type-specific payload. |

### Event types

| `type` | `data` | When |
| --- | --- | --- |
| `hello` | `{apiVersion: 1, snapshot}` where `snapshot` has the same shape as `/api/snapshot` | Always first, immediately after connecting. |
| `patch` | `{sessions: Session[]}` : full replacement objects for changed sessions, keyed by `id` | Whenever sessions change. Bursts are coalesced (about 250 ms) and de-duplicated per session id. |
| `stats` | `StatsPayload` | About every 5 s, only when the numbers changed. |
| `notify` | `{id, kind, title, body, level: "info"|"success"|"warn", native}` with `kind` = `finished`, `input`, `permission`, `stalled` or `batch` | When a root agent finishes or needs you (see `attention`). Subagent finishes are merged into one toast per burst (at most one per 5 s) and never go native; subagent attention is not notified. Over 3 native notifications per 10 s are folded into one `batch` item ("N agents finished" or "N agents need you"). A finish whose last stop reason was not a turn end is a `warn` "stopped mid-turn". Never sent before the first full scan completes. |
| `health` | `AdapterHealth` payload as in `/api/health` | When adapter state or indexing progress changes. |
| `limits` | `LimitsPayload` as in `/api/limits` | Right after `hello`, then when the payload changes (checked every 5 s). |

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
