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
| `GET /api/snapshot` | `{generatedAt, demo, ready, sessions: Session[], conflicts: Conflict[], totals, health}` |
| `GET /api/stats` | `StatsPayload` (windows today/d7/d30, breakdowns, heatmap, streak, records, history) plus `generatedAt` and `fallbackPriced: [{model, provider, source: "openrouter"}]` (models priced only by the OpenRouter fallback, never ones with a bundled price). In windows and breakdown rows `apiEquivalentUsd` is `null` when the row has calls but none was priced (never 0); `partial: true` means only some were |
| `GET /api/limits` | `LimitsPayload`, below |
| `GET /api/summary` | Small digest for menu-bar clients, below |
| `GET /api/session?id=<id>` | `SessionDetail` for one session; **404** for an unknown or missing id |
| `GET /api/budget` | `{configured, warnPct, critPct, anomalyFactor, windows: {today, d7, d30}, projects: ProjectBudget[], anomaly: {todayUsd, baselineUsd, factor, flagged}, projection: {generatedAt, dayFraction, daily, next7d, next30d}, configPath, warnings}` (see Budget) |
| `GET /api/waiting` | `{now, queue: WaitingRow[], totals, byHarness, recent}`: the waiting room and observed wait times (see Waiting room) |
| `GET /api/runs` | `{generatedAt, runs: WorkflowRun[]}`: workflow/team runs reconstructed from plan events (see Workflows); each run also carries additive `phaseEconomics: {phases: [{title, startedAt, endedAt, durationMs, apiEquivalentUsd, billedUsd, calls, tokensTotal, pricedCalls, unpricedCalls, agents}], totalDurationMs}` |
| `GET /api/tools` | `{generatedAt, tools: [{name, mcp, calls, errors, errorRate, p50Ms, p95Ms, latencySamples, lastTs, lastErrorAt}], mcp: [{server, calls, errors, errorRate, p50Ms, p95Ms, latencySamples, tools, lastTs, lastErrorAt}], totals: {calls, errors, latencySamples}}`: in-memory tool/MCP health from observed tool calls/results (no arguments, summaries or paths) |
| `GET /api/tests` | `{generatedAt, projects: [{project, lastTest, lastBuild, pass, fail, unknown, redSince, redMs, timeline: [{ts, kind, ok, command, durationMs}]}], totals}`: per-project test/build outcomes from tool summaries and call-id-matched results |
| `GET /api/waste` | `{generatedAt, windows: {today, d7, d30}, rows: {byHarness, byModel, byProject}, stuck: {active, reasons, sessions: [{id, reason, since, cost: number|null}]}}`: failed/retry/stuck usage aggregation; unpriced USD stays null |
| `GET /api/trends` | `{generatedAt, series: [30 daily rows], comparisons: {d7: {current, previous, deltas}, d30: {...}}, models: [{model, tokens, previousTokens, tokenSharePct, shareDeltaPts, apiEquivalentUsd}]}` |
| `GET /api/today` | `{generatedAt, day, events: [<=200 newest-first], summary, totals: {sessions, tokens, apiEquivalentUsd, billedUsd, partial}, top: {model, harness, project}}`: today's in-memory event feed plus today's stats |
| `GET /api/commits` | `{generatedAt, total, projects: [{key, name, branch, commits: [{sha, short, ts, message, kind, ref?, matched: {id, harness, distanceMs}|null}]}]}`: local `.git/logs/HEAD` timeline (no git exec; repo roots never returned), commits time-matched to sessions within ±30 min |
| `GET /api/archive?days=<n>` | `{days, sessions: ArchiveRow[]}`: compact archived session summaries (days clamped 1..400, default 30, at most 200 rows; see Session archive) |
| `GET /api/hotspots?key=<project key>` | `{key, files: HotFile[], totalFiles, truncated}`: per-file edit hotspots of one project from the current scan window; **404** without a key (see Hot files) |
| `GET /api/health` | `{adapters: AdapterHealth[], progress, ready, demo, version, history, uptimeMs, showPaths, serverTime}`; `providerHealth` (7 days, `ProviderHealth[]`) is an additive field; `live` is `{claude, codex, "opencode-go"}` with `{state: "ok"\|"off"\|"idle"\|"no-credentials"\|"backoff", lastOkAt: number\|null, failures: number, kind?: string}` per provider (the live plan-usage poll; never contains a token) and `network` is `{live, prices, status}` booleans, the resolved network switches (all `false` in demo); `claudeAuth` is `{enabled: boolean, source: "keychain"\|"file"\|null, tokenState: "valid"\|"expired"\|"refreshed"\|"refresh_failed"\|"write_failed"\|null, lastRefreshAt: number\|null, reason?: "disabled"\|"no_refresh_token"\|"refresh_token_expired"\|"invalid_grant"\|"backoff"\|"too_large"\|"write_retry", warning?: string}`, the state of the Claude Code login used for live limits and of its renewal (`enabled` is the resolved `network.claudeTokenRefresh` / `KULIS_CLAUDE_TOKEN_REFRESH` switch; `warning` is a fixed sentence present only while a renewed login could not be saved back; never contains a token; `{enabled: false, source: null, tokenState: null, lastRefreshAt: null}` in demo or when live limits are off); `history` is `{state: "ok"|"off"}` or `{state: "unusable", reason, movedTo?, savingDisabled?}` when `~/.config/kulis/history.json` could not be read (it is moved aside to `history.json.bad-<ms>` before the first save, never overwritten) |
| `GET /api/models?window=today\|7d\|30d` | `{window, rows: ModelRow[], providers: ProviderHealth[]}`; an unknown or missing window means `7d`, and `window` echoes the one used (see Token speed, models and errors) |
| `GET /api/activity?days=<n>` | `{days, from, tz, projects: string[], models: string[], rows: [dayIdx, hour, projectIdx, modelIdx, tokens, usd, calls][]}`: hour-of-day activity for the heat map (Activity view). `days` is clamped to 1..90 (default 28); `from` is the oldest local day `YYYY-MM-DD` (dayIdx 0), the last day is today; `hour` is the local hour 0-23, `tz` the server's UTC offset in minutes. `projects` and `models` hold at most 12 names plus an `"other"` bucket, so `rows` is sparse and bounded by days x 24 x 13 x 13. `usd` is API-equivalent. Names are the labels of `by.project` / `by.model`, never paths |
| `GET /api/context` | `{entries: [{match, provider?, window, source: "bundled"\|"user"}], warnings: string[]}`: the context-window table, user entries (`~/.config/kulis/context.json`, hand-edited, read-only) first |
| `GET /api/pricing` | `{updated, providers, models, unpriced: [{model, provider, tokens}], fallback: {source: "openrouter", state, fetchedAt}\|null, warnings, overridePath}`; `fallback` describes the OpenRouter public-price fallback (`null` when switched off) |
| `GET /api/projects?range=today\|7d\|30d\|all` | `{range, projects: ProjectRow[]}`: cost per git repository and branch (see Projects); an unknown or missing range means `7d` |
| `GET /api/search?q=<text>&limit=<n>` | `{results: SearchResult[], truncated}`: full-text search over indexed transcript text (see Search). `q` must be 2..200 characters, otherwise **400**; `limit` is clamped to 1..50 |
| `GET /api/replay?from=<ms>&to=<ms>&step=<ms>` | `{from, to, step, frames: ReplayFrame[]}`: reconstructed agent activity (see Replay). The span is clamped to 24 h, `step` to at least 5000 ms (and raised so a request never exceeds 720 frames); garbage parameters fall back to the last 24 h at 60 s |
| `GET /api/provider-status` | `{anthropic?, openai?}`: public status-page summaries, see Provider status. `{}` until a provider error spike triggered a fetch |
| `GET /api/setup` | `{rows: [{id: "skills"\|"team"\|"agy"\|"omp"\|"ffmpeg"\|"vault", label, state: "ok"\|"missing"\|"optional-missing", detail, hint}]}`: read-only setup status (see Setup status). Computed per request; goes through the redactor |
| `GET /api/vault` | `{connected: true, rootName, counts: {notes, images, folders, edges}, hidden, truncated, rev}`, or `{connected: false, reason}` when no vault is configured (see Vault) |
| `GET /api/vault/index` | `{tree, nodes: [{id, t, g, d, m, c}], groups, edges: [[i, j]], truncated, rev}`: folder tree and link graph of the vault (`m` last change, `c` first seen, both ms); **404** without a vault |
| `GET /api/vault/note?path=<rel>` | `{path, title, frontmatter, body, links, backlinks, resolved}` for one note; **400** for a bad path, **404** unknown or filtered, **413** over 1 MB |
| `GET /api/vault/file?path=<rel>` | Raw bytes of one vault image with a fixed image content type; same status codes |
| `GET /api/vault/search?q=<text>&limit=<n>` | `{q, results: [{id, t, snippet, ranges, n, inTitle}], total, truncated, partial, rev}`: content search over note titles, paths and body text (see Vault); **404** without a vault |
| `GET /api/vault/sessions?path=<rel>` | `{path, sessions: [{id, harness, title, project, ts, n}]}`: agent sessions that recently edited this note, newest first (see Vault); same path rules and status codes as `/api/vault/note` |
| `GET /api/events` | Server-Sent Events stream, described below |

`GET /api/session?id=` also carries the additive `usage` array described under Session film. `GET /api/limits` windows
carry an additive `samples: [[ts, usedPct], ...]` array from the in-memory limit history when at least one sample exists.
`GET /api/summary` carries the additive `active` list described under Summary. All new fields and endpoints are
redacted by `out()` like the rest of the JSON API (`GET /api/archive` and `/api/hotspots` included).
`GET /api/health` carries additive `hidden: {configured, warnings}` (no hidden project names). Adapters may emit an
additive normalized `tool_result` event `{type:'tool_result', callId, ok}` after tool completion; the store ignores
it and the in-memory tool/test health trackers consume it. `GET /api/budget` returns estimated projections as
additive fields; partial/unpriced windows stay null. `hidden.json` filters matching projects before store/stats/search
and scrubs archived aggregates; if a cwd is learned later, earlier in-memory records for that session are purged.
Archived aggregates carry no paths, so path entries also match archived names/keys by their final component.
Hidden projects are never included in any API payload.

### Session

```json
{
  "id": "string", "harness": "claude|omp|codex|vibe|agy", "parentId": "string|null",
  "inferredParent": false, "project": "folder name", "cwd": "string|null",
  "model": "string|null", "provider": "string|null", "title": "string|null",
  "startedAt": 0, "lastActivityAt": 0,
  "status": "running|waiting|idle|finished",
  "activity": [{"ts": 0, "type": "tool|message", "text": "string", "key": "opaque"}],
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

### Conflicts and stuck loops (additive, optional)

`Session` may also carry, only while true:

```json
{
  "conflicts": [{"peer": "session id", "path": "~/proj/src/a.js", "lastTs": 0}],
  "stuck": {"reason": "repeat|error|burn", "since": 0}
}
```

* `conflicts`: another session edited the same absolute file within 10 minutes (Edit/Write/MultiEdit/apply_patch
  style tool calls of the claude, codex and omp adapters, `tool.files`). A session never conflicts with itself;
  subagents and parallel lanes count as different sessions. `path` is shortened like every path (`~`, or the folder
  name unless `--show-paths`). Both sessions carry the entry. One notification (`kind: "alert"`) is sent per pair, file and 10 minute bucket.
* `stuck`: `repeat` = the same tool call (name + normalised arguments) 4 or more times in a row; `error` = the same
  error 3 or more times in a row; `burn` = at least 20 minutes of token-burning activity with no file edit, no new
  kind of tool call and at least 15 calls. It clears when the behaviour changes (a different call, an edit, a new kind of
  call) or the session ends. One notification per episode.
* `Conflict` (snapshot field `conflicts`): `{a, b, path, lastTs}` with `a` and `b` session ids, the pairs still inside the 10 minute window.

### Private notes in lists of edited files

With `"hidePrivate": true` in `vault.json`, no list of edited files names a private note: session `files` and
`/api/hotspots` only count it; `conflicts` (sessions, snapshot, replay) and the conflict notification leave it out. A
Markdown file inside the vault counts as private until the vault index shows it, and one outside the vault when it has
the name of a private note or when part of the vault could not be read. While there is no index yet, every Markdown file
counts as private. Conflicts use the last index without waiting for a newer one, so one on a new public note appears,
and one on a note that became private disappears, a few seconds after the change. Free text (activity, timeline,
messages, search results, commands) is not covered.

### Session film (`usage` on SessionDetail)

`usage` is an additive, optional array on `SessionDetail`, newest last, capped to the
last 240 usage calls of one session:
`[{ts, model, provider, tokens: {in, out, cacheRead, cacheWrite}, apiEquivalentUsd, billedUsd, basis, durationMs, ttftMs}]`.
`apiEquivalentUsd` is `null` when that call was unpriced (never 0). It comes from the in-memory usage ring built while
Kulis runs; nothing here is persisted.

### SessionDetail (`/api/session?id=`)

```json
{
  "id": "string",
  "timeline": [{"ts": 0, "type": "tool|message|user", "text": "string", "key": "opaque"}],
  "pendingTool": {"name": "Bash", "since": 0, "started": false},
  "exited": false,
  "errors": {"count": 0, "recent": [{"ts": 0, "kind": "tunnel", "status": 530, "text": "HTML error page (status 530)"}]},
  "files": [{"path": "app.js", "edits": 3, "sub": 1, "lastTs": 0}],
  "filesMore": 0,
  "stuckLast": {"reason": "repeat|error|burn", "since": 0, "until": 0, "tool": "Bash", "active": false, "episodes": 1},
  "vaultNotes": [{"path": "Ideas/plan.md", "edits": 1}]
}
```

Drawer summary fields (additive, optional; absent from servers that predate them):

* `files`: files the session **and its subagents** edited (`tool.files`, see Conflicts), most edits first, at most 40.
  A private note (see Private notes) and a note that is no longer in the vault are not named; they only count towards `filesMore`.
  `path` is shortened like every path (the file name unless `--show-paths`); `sub` is how many of the `edits` were made
  by subagents. An edit is counted once per file and timestamp. Insights keep at most 100 files per session;
  `filesMore` counts the ones not listed (beyond 40, or dropped by that bound).
* `stuckLast`: the newest stuck episode (see Conflicts and stuck loops), kept after it clears so a finished session
  still says where it got stuck; `null` when it never was. `until` is the last event seen while stuck, `tool` the tool
  name of the repeated or last call (`null` for `burn`), `active` whether it is still stuck, `episodes` how many there were.
* `vaultNotes`: edited files that are Markdown notes of the configured vault and present in its current index (so
  private notes hidden by `hidePrivate` and deleted notes never appear). `path` is vault-relative, the same value the
  Brain view takes as `#brain/<encodeURIComponent(path)>`. Empty without a vault.

`errors.recent` holds at most 5 failed calls, oldest first.

Each `activity` / `timeline` entry has a `key`: a 12-character opaque hash of the event identity (never the raw key, which can contain a file path), equal for the same event in both lists, so the page can tell two same-text events in one millisecond apart. `timeline` holds up to 600 entries, oldest first (kept for a day after the session went quiet). `pendingTool` is the last tool call without a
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
- `errors.recent`: at most 5, oldest first. `kind`: `rate_limit|tunnel|server|auth|client|timeout|overloaded|network|other`. `text` is sanitised and
  at most 120 chars (HTML bodies collapse to `HTML error page (status N)`).

`ModelRow` (per provider+model, harnesses merged): `{provider, model, harnesses[], calls, errors, errorRate|null, tpsP50|null, tpsP90|null,
speedBasis: "measured|estimated|mixed"|null, ttftP50|null, cacheRatio|null, cacheSavedUsd|null, tokens:{in,out,cacheRead,cacheWrite,total},
apiEquivalentUsd, billedUsd, partial, lastErrorAt|null}` (`partial`: only some of the calls have a price). `ProviderHealth`: `{provider, calls, errors, errorRate|null, lastErrorAt|null,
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
      "id": "five_hour|seven_day|primary|secondary|rolling|weekly|monthly", "label": "5-hour",
      "usedPct": 0, "estimated": true, "resetsAt": 0, "windowMs": 18000000,
      "projection": {"pctPerHour": 0, "fullAt": 0},
      "localUsd": 0,
      "source": "live|cached|estimated", "ageMs": 0,
      "planning": {"remainingPct": 0, "projectedFullAt": 0, "resetsAt": 0, "exhaustsBeforeReset": false, "remainingUsd": 0, "typicalSessions": 0}
    }],
    "rates": [{"id": "rpm", "label": "Requests / min", "used": 0, "cap": 40, "windowMs": 60000}],
    "value": {"apiEquivalentUsd30d": 0, "planUsd": 100}
  }]
}
```

* `source`: `official` = a fresh (< 5 min) official reading; `estimate` = calibrated from local usage
  (see `note` for the age of the last official reading); `transcript` = the official numbers a harness
  wrote into its transcript at its last call (Codex); for `opencode-go` (windows `rolling`, `weekly`, `monthly`)
  `official` means a live reading exists, and each window's own `source` says how fresh it is; `local` = local counts only (request rates, or
  local USD while no calibration exists); `none` = installed but no local limit data (Antigravity).
* `plan` is `null` when the plan id is unknown or has no price in `pricing/limits.json`.
  `value` compares the API-equivalent USD of the last 30 days with `plan.monthlyUsd`, or is `null`.
* `usedPct` is `null` when no honest number exists (no calibration yet, or the estimate is
  implausible). `estimated` marks anything that is not a fresh official reading. `resetsAt` is `null`
  when no window is running.
* `projection.fullAt` is when 100% would be reached at the pace of the last hour, `null` when not
  before the reset; `projection` itself is `null` without a calibration or pace.
* `localUsd` is the API-equivalent USD of local usage counted toward this window.
* `source` (per window): `live` = an official reading fetched with your own login less than 15 minutes ago; `cached` = an
  official reading read from `~/.claude.json`, a Codex rollout, or a live reading older than 15 minutes; `estimated` =
  calibrated from local usage (`estimated: true`). `ageMs` is the age of the reading the window is based on (`null` when
  there is none). Both are additive: `usedPct`, `estimated` and the other fields keep their meaning. A window whose reading
  is `live` still has `estimated: false`.
* `planning` (per window, all values may be `null`): `remainingPct` = 100 - `usedPct`; `projectedFullAt` = when 100% would
  be reached at the pace of the readings inside the current window instance (`null` with fewer than 2 points or a pace
  that is not positive); `resetsAt` as above; `exhaustsBeforeReset` = whether `projectedFullAt` falls before the reset;
  `remainingUsd` = `remainingPct` times the calibrated API-equivalent USD per percent (`null` while uncalibrated, never 0);
  `typicalSessions` = `floor(remainingUsd / median cost of the last 20 priced sessions of that provider)`.
* Limit notifications (`notify` frame, `kind: "alert"`): once per window instance at 80% and at 95%, and once when a window
  that reached 80% or more resets. Estimated windows alert only when calibrated and say "estimated".

### Projects (`/api/projects`)

```json
{
  "range": "7d",
  "projects": [{
    "key": "acme-api#a1b2c3", "name": "acme-api", "usd": 12.34, "partial": false, "tokens": 0, "sessions": 0, "activeMs": 0, "lastTs": 0,
    "branches": [{"branch": "main", "usd": 12.34, "partial": false, "tokens": 0, "sessions": 0, "activeMs": 0, "lastTs": 0}]
  }]
}
```

A project is the git top-level found by walking up from the session's working directory (a `.git` directory or a worktree
`gitdir:` file), else the working directory itself; `key` is the folder name plus a short hash of the root path so two
repositories with the same folder name stay apart (the absolute root is never sent). The branch comes from the transcript
(Claude `gitBranch`, Codex session git info), else from the repository's `HEAD` (a detached HEAD shows as `@` plus 7 characters
of the commit). `usd` is API-equivalent USD and `null` when no call in the row was priced (never 0); `partial: true` means some
calls were priced and some not. `activeMs` sums gaps of at most 5 minutes between consecutive usage events of one session.
Sorted by `usd` descending (`null` last). Persisted under the optional `stats.projects` of `history.json` (at most 64 cells per day).

### Search (`/api/search`)

`{results: [{sid, harness, project, ts, kind: "user"|"assistant"|"tool"|"file", snippet, ranges: [[start, end]]}], truncated}`.
A case-insensitive AND of the whitespace-separated words in `q`, newest first, over redacted text of at most 400 characters per
entry (user prompts, assistant text, tool names and summaries, edited file paths). `ranges` are character offsets of the matches inside
`snippet`. The index lives in memory only (500 entries per session, 50 000 in total, oldest evicted first) and is rebuilt by the
initial scan; a scan stops after a 150 ms budget and then reports `truncated: true`. Results link to a session by `sid`.

### Replay (`/api/replay`)

`frames` has one snapshot per `step` from `from` to `to`:

```json
{"t": 0, "agents": [{"sid": "session id", "harness": "claude", "active": true, "cat": "read|edit|shell|web|agent|other|think|user|idle|null"}],
 "edges": [{"from": "session id", "to": "session id", "kind": "spawn|handoff"}],
 "conflicts": [{"a": "session id", "b": "session id", "path": "~/proj/src/a.js"}]}
```

`active` is true while the agent was working at `t` (`cat` is the tool category of its latest activity, or `think`/`user`/`idle`). `edges` are spawn or handoff links seen around `t`; `conflicts` are same-file conflicts live at `t` (paths shortened).
Reconstructed from a bounded in-memory ring (the last 24 h, at most 20 000 compact frames, rebuilt by the initial scan on every
start and fed live afterwards; it is never persisted). Every response is built fresh, and reading it never changes live state.

### Provider status (`/api/provider-status`)

`{anthropic?: Status, openai?: Status}` with `Status = {indicator: "none"|"minor"|"major"|"critical", description, incidents: [{name, status, impact, updatedAt}], fetchedAt}`:
the public statuspage.io summary of `status.anthropic.com` / `status.openai.com`, fetched only while that provider has 3 or more
failed calls in the last 10 minutes (at most every 5 minutes, cached 15 minutes, hidden once older than an hour). Text is clipped to 200 characters and redacted.

### history.json additions (optional, v stays 1)

Older files load unchanged and an absent key loads as `null`. `net`: `{openrouter: {fetchedAt, prices: {modelId: {inPerM, outPerM, cacheReadPerM?}}}}`,
only for models seen locally without a bundled price (at most 200; prices and timestamps only). `alerts`: the limit alert tracker (`{instances, current}`:
window instance ids, the levels already notified, timestamps; at most 50 instances). `stats.projects`: the per-day project/branch cells above. `stats.tzAt`: the start of the
local day the archive was written on (its `tz` is the offset at that time). Replay and search are never written. New optional top-level keys (all absent in older files, `null` when absent):

* `budget`: the budget alert tracker state (`{v: 1, instances}` with fired thresholds per period instance, capped).
* `prices`: the last observed list prices of used models (`{models: {"<provider>|<model>": {m, p, i, o, c, ts}}}`).
* `limitSamples`: bounded limit-window samples (`{v: 1, keys: {"<provider>|<window>": {p, w, r, s: [[ts, usedPct], ...]}}}`).
* `sessions`: compact archived session summaries (`[{h, ts, end, harness, model, project, tokens, api, billed, basis, partial}]`)
  where `h` is a 12-hex prefix of a hash of the session id — never the raw session id, a title, prompt, path or credential.

### Budget (`/api/budget`)

`{configured, warnPct, critPct, anomalyFactor, windows: {today, d7, d30}, projects: [{name, spentUsd, partial, budgetUsd, remainingUsd, usedPct, level}], anomaly: {todayUsd, baselineUsd, factor, flagged}, configPath, warnings}`.
Each window is `{spentUsd, partial, budgetUsd, remainingUsd, usedPct, level}` with `level: "none"|"ok"|"warn"|"over"`.
`spentUsd` is API-equivalent and `null` when no call in that window could be priced; `budgetUsd` is `null` when no
budget is configured for the period. `projects` lists configured project budgets matched by folder name. The anomaly
compares today's API-equivalent spend with the average of the previous 29 days (`baselineUsd`); `flagged` is true when
it reaches `anomalyFactor` times that baseline. Config comes from the read-only `~/.config/kulis/budget.json` (never
written by Kulis); demo mode uses a synthetic config and reads no home file. Alerts fire once per period instance and
threshold through the normal `notify` channel.

### Waiting room (`/api/waiting`)

`{now, queue: [{id, harness, kind, since, waitedMs, status, tool, title, project, model}], totals: {waiting, longestMs, resolvedToday, totalWaitedTodayMs, medianWaitTodayMs, longestWaitTodayMs}, byHarness: [{harness, waiting, longestMs, resolvedToday, totalWaitedTodayMs}], recent: [{id, harness, kind, since, resolvedAt, waitedMs}]}`.
Only `input`, `permission` and `stalled` attention states enter the queue (`tool-quiet` is excluded). `waitedMs` is the
time from the attention's `since` to now; resolved waits are those attention episodes that cleared while Kulis was
observing them, kept in memory (bounded) and aggregated for the current local day. The `recent` list is capped. This
is an observation of the time agents wait on the human; Kulis cannot reply or approve.

### Workflows (`/api/runs`)

`{generatedAt, runs: [{key, sessionId, harness, runId, label, title, project, model, sessionStatus, done, current, phases: [{title, status, startedAt}], agents: [{label, phase, active, startedAt, resultAt}], agentsTotal, startedAt, lastTs, endedAt, durationMs, cost, stuck, conflictCount}]}`.
Built by observing `plan` events with `source: "workflow"` (and `source: "agents"` results) while Kulis runs; phases come
from the workflow script meta titles, journal `started`/`result` records drive the per-phase status and agent list.
`phases[].status` is `"completed"|"in_progress"|"pending"`; the view never invents a percentage. Runs are bounded in
memory and sorted by `lastTs`; a run of a finished session is reported `done`.

### Hot files (`/api/hotspots?key=<key>`)

`{key, files: [{path, edits, sessions, conflicts, firstTs, lastTs, harnesses}], totalFiles, truncated}`. Aggregates the
edited files (from edit-tool `tool.files`) of all sessions belonging to the project key in the current scan window;
`path` is shortened like every API path (file name unless `--show-paths`), `conflicts` counts the currently active
same-file conflict pairs involving those sessions. Sorted by edits descending, capped at 120 rows (`truncated` when
there are more). `totalFiles` also counts the private notes, which `files` never names (see Private notes); missing/too long
`key` returns 404. Raw paths never leave the server.

### Session archive (`/api/archive?days=<n>`)

`{days, sessions: [{h, ts, end, harness, model, project, tokens, api, billed, basis, partial}]}`. Compact summaries from
the local history archive (loaded from `history.json.sessions`), newest first, at most 200 rows. `days` is clamped
1..400 (default 30). `h` is a short hash, not the session id; no prompts, titles, message text or paths are stored.

### Summary (`/api/summary`)

```json
{
  "running": 0, "waiting": 0,
  "attention": [{"id": "session id", "label": "Claude Code · title", "kind": "input|permission|stalled|tool-quiet"}],
  "active": [{"id": "session id", "harness": "claude", "label": "Claude Code · title", "status": "running", "kind": null}],
  "today": {"apiEquivalentUsd": 0, "billedUsd": 0, "tokens": 0},
  "limits": [{"id": "claude", "label": "Claude · 5-hour", "window": "five_hour", "usedPct": 0, "resetsAt": 0, "estimated": true}]
}
```

`active` is additive and optional (max 12 running sessions, newest activity first); it feeds the HUD page and carries
only the redacted `label` and the harness id, never paths or message text.

`today.apiEquivalentUsd` is `null` when today's usage is all unpriced (unknown, never $0). `waiting` counts sessions whose attention kind is not `tool-quiet`. `attention` is ordered by
`since`, oldest first. `limits` has one entry per window that has a `usedPct`; `id` is the provider id
and `window` the window id from `LimitsPayload`; each entry may also carry `source` (`live|cached|estimated`).

`cost.basis` is the honesty field. `billed` means a paid provider reported real spend.
`notional` means the provider is free or flat-rate: `apiEquivalentUsd` is what the same tokens
would cost at API list prices, and `billedUsd` is `0`. `unpriced` means the model is missing from
`pricing.json`: the cost is unknown, never zero.

### Setup status (`/api/setup`)

`GET /api/health` also carries the same object as an additive `setup` field. Rows are built by reading files only:
the skills plugin entry in the plugin list (the newest version is reported, never an install path), whether the
team workflow link resolves (`detail: "broken link"` when it dangles), whether `agy`, `omp` and `ffmpeg` exist as
executable files on a `PATH` entry (found by `stat`, never executed), and whether a
vault is connected. `hint` names the installer script (`install.sh` or `doctor.sh`) to run in a terminal; the
server never runs it. Demo mode returns fixed synthetic rows.

### Vault (`/api/vault*`)

Read-only access to one configured Markdown notes vault (`--vault` or `vault.json`; see the README). Rules:

* **No `out()` redaction, on purpose.** The redactor shortens every string to 160 characters, which would cut note
  bodies, so vault responses skip it. Instead they carry only vault-relative paths and the folder's base name, errors are
  bare codes (`{"error": "bad_path"|"not_found"|"too_large"}` with status 400, 404 or 413) and nothing from a vault ever
  reaches history, notifications, logs, `/api/snapshot` or the event stream.
* Every response has `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`; image responses add
  `Content-Security-Policy: default-src 'none'` and a content type from a fixed list (png, jpeg, gif, webp; no SVG).
* `path` is a vault-relative path sent as one `encodeURIComponent` value. It is refused (400) when it contains NUL, a backslash,
  `..`, an empty or dot-leading segment, is absolute, has another extension, or resolves (after `realpath`) outside the vault.
  Notes allow `.md`/`.markdown`, images `png`, `jpg`, `jpeg`, `gif`, `webp`.
* `/api/vault/index`: `nodes[i].id` is the relative path, `t` the title, `g` an index into `groups` (top-level folder
  names), `d` the link degree; `edges` are index pairs from wikilinks and relative Markdown links (deduplicated);
  `tree` is `{name, path, dirs, notes, images}`. `truncated` is true when the 20,000-file or 12-level cap was hit.
* `/api/vault/note`: `frontmatter` holds clipped scalar values only; `body` is the note text without its
  frontmatter (clients do not strip it again); `links` and `backlinks` are relative paths.
  `resolved` is `{wiki: {target: path|null}, md: {target: path|null}}`: every link target of the body (wiki links and
  embeds under `wiki`, relative Markdown links to notes under `md`) with the note or image path the graph resolves it
  to. A key is the target as extracted: without alias, heading or block suffix, NFC (Markdown: without `#`/`?` part,
  percent-decoded). Clients look links up here and do not resolve them. A hidden note's link is `null`, the same as a
  link to nothing. With `"hidePrivate": true`, private notes are absent everywhere and answer 404;
  `hidden` in `/api/vault` is only a count.
* `/api/vault/search`: `q` is clipped to 200 characters and split on whitespace (at most 8 terms, case-insensitive,
  Unicode NFC; Turkish `İ` matches `i`); a note matches when every term occurs in its title, path or body (frontmatter
  is not searched). Fewer than 2 characters return no results. `limit` is 1 to 100 (default 50); `total` counts all
  matching notes and `truncated` says more exist. Ranking: more terms in the title or path, then more body
  occurrences (`n`, capped at 99), then the newest note. `snippet` is about 160 characters of plain text around the
  first body hit (whitespace collapsed, `…` marks cuts) and `ranges` are `[start, end)` indexes of the terms inside
  that snippet; clients must render it as text (the Brain view builds text nodes and `<mark>` elements). The server
  keeps note bodies in memory for this (256 K characters per note, 24 M in total); `partial` counts notes whose body
  is not searchable (too large or over that budget), which still match by title and path. Private notes are excluded
  under `hidePrivate`.
* `/api/vault/sessions`: joins the note to the per-path edit list the insights module keeps from `tool.files`
  (Edit/Write/apply_patch style tools; at most 8 edits per path, 5000 paths). The server compares absolute spellings
  of the note (configured root, its `realpath`, NFC and NFD) internally; no absolute path is ever returned. Rows are
  per session (`n` edits, `ts` the latest), at most 10, and go through the `out()` redactor like every session field
  (`project` is a base name). Files written by shell commands are not seen, so the list may be empty. The Brain view
  also asks this endpoint for a write of up to 3 notes announced by the `vault` event, to colour the flash with the
  writing agent's harness.
* `rev` increases whenever the vault changed, or a part that could not be read is tried again; the SSE `vault` event announces it.

### Pipeline progress (`progress`, additive and optional on `Session`)

```json
"progress": {"done": 2, "total": 5, "current": "Review", "source": "workflow|tasks|agents",
             "subagents": {"running": 1, "finished": 3}, "steps": [{"text": "Plan", "status": "completed"}]}
```

Present only when something was counted, otherwise absent. `source: "workflow"` is a saved multi-agent workflow
(`current` is its phase, `done`/`total` count its declared phases); `"tasks"` is the task list the agent maintains;
`"agents"` means only subagent calls were counted (`done` and `total` are `null`). When a session has a running
workflow and a task list, the workflow wins and the task list stays in `steps`. `steps` has at most 50 entries,
their text redacted and clipped. There is no percentage field and clients must not invent one.

## /api/events (Server-Sent Events)

`GET /api/events` returns `text/event-stream`. Every message is a single `data:` line holding an
envelope, followed by a blank line:

```
data: {"v":1,"type":"patch","seq":7,"data":{"sessions":[...]}}
```

| Field | Meaning |
| --- | --- |
| `v` | Protocol version, always `1`. |
| `type` | `hello`, `patch`, `stats`, `notify`, `health`, `limits` or `vault`. |
| `seq` | Per-connection counter, strictly increasing, starting at 1 with `hello`. |
| `data` | Type-specific payload. |

### Event types

| `type` | `data` | When |
| --- | --- | --- |
| `hello` | `{apiVersion: 1, snapshot}` where `snapshot` has the same shape as `/api/snapshot` | Always first, immediately after connecting. |
| `patch` | `{sessions: Session[]}` : full replacement objects for changed sessions, keyed by `id` | Whenever sessions change. Bursts are coalesced (about 250 ms) and de-duplicated per session id. |
| `stats` | `StatsPayload` | About every 5 s, only when the numbers changed. |
| `notify` | `{id, kind, title, body, level: "info"|"success"|"warn", native}` with `kind` = `finished`, `input`, `permission`, `stalled`, `batch` or `alert` (limit thresholds, same-file conflicts, stuck loops) | When a root agent finishes or needs you (see `attention`). Subagent finishes are merged into one toast per burst (at most one per 5 s) and never go native; subagent attention is not notified. Over 3 native notifications per 10 s are folded into one `batch` item ("N agents finished" or "N agents need you"). A finish whose last stop reason was not a turn end is a `warn` "stopped mid-turn". Never sent before the first full scan completes. |
| `health` | `AdapterHealth` payload as in `/api/health` | When adapter state or indexing progress changes. |
| `limits` | `LimitsPayload` as in `/api/limits` | Right after `hello`, then when the payload changes (checked every 5 s). |
| `vault` | `{rev}` only (a number; never a name or text) | Only when a vault is configured and its files changed (debounced about 500 ms). Clients refetch `/api/vault/index` and the open note. Never sent in demo mode. |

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
