# Writing a Kulis adapter

An adapter teaches Kulis how to read one agent harness (Claude Code, omp, Codex, ...). Adapters
are **pure parsers**: they list files and turn records into normalised events. They own no
timers, watchers, file handles or notification logic. The core does all reading, tailing,
watching, liveness, pricing and notifying.

Contract version: `apiVersion: 1` (exported by every adapter). Source of truth for the contract
is the code in `src/adapters/`; the shipped adapters are the best examples.

## Adapter shape

```js
export default {
  id: 'myagent',            // lowercase, unique
  label: 'My Agent',
  color: '#ff8800',
  apiVersion: 1,
  confidence: 'from docs',  // 'verified' | 'from docs' (shown in health; see "Confidence" below)
  roots(env) { return [path.join(env.home, '.myagent')]; },   // directories to watch
  detect(env) { return { state: 'ok' | 'absent' | 'unknown-format', reason: 'why' }; },
  discover(env, { sinceMs, maxDepth, maxFiles }) { return [/* SourceRef */]; },
  parse(ref, records, ctx) { return [/* NormalizedEvent */]; },
};
```

* `env` is `{home, platform, now, vars?}`. Never call `os.homedir()` or read `process.env` yourself: tests and demo
  mode inject a fake home, and `env.vars` is the app's snapshot of the path-related variables (`XDG_*_HOME`, `APPDATA`,
  `PI_CODING_AGENT_DIR`, `GEMINI_CLI_HOME`, ...). Without `vars` everything resolves under `env.home`.
* `detect` must be cheap and never throw. Return `absent` when the directory does not exist and
  `unknown-format` when files exist that you cannot understand.
* `discover` only lists directories and stats files. It **never reads file contents**. Return
  `SourceRef = {adapterId, path, kind: 'jsonl' | 'json' | 'sqlite' | 'mtime', sessionHint?, parentHint?}`.
  Respect `maxDepth` and `maxFiles`, and skip files whose mtime is older than `sinceMs` ago.
* `parse(ref, records, ctx)` receives already-decoded JSON records `[{obj, offset}]` (the core's
  tailer reads only appended bytes and buffers partial lines). For `kind: 'mtime'` it is called with
  `records = []` and `ctx.stat`. Count records you do not recognise in `ctx.fileState.unknown`
  instead of throwing.

## NormalizedEvent

```js
{
  key,                 // deterministic string, e.g. 'myagent:<session>:msg:<message id>'
  harness, sessionId,  // harness = your adapter id
  parentSessionId?, inferredParent?,   // set inferredParent:true when the link is a guess
  agentId?,
  ts,                  // epoch milliseconds
  type,                // 'session'|'usage'|'tool'|'message'|'title'|'model'|'end'
                       // |'progress'|'exit'|'spawn'|'limits'|'tool_error' (optional, see below)
  cwd?, model?, provider?, title?,
  tokens?: {in, out, cacheRead, cacheWrite},
  reportedCost?,       // USD the harness itself recorded (counts as billed for paid providers only)
  stopReason?, tool?: {name, summary, files?, sig?}, text?,  // text is at most 160 chars; see "Insight fields"
  sig?, branch?,       // tool_error: fingerprint of the failed call's error; session events: git branch hint
  durationMs?, ttftMs?, speedBasis?,   // usage only: call timing, see "Speed and error fields"
  reasoningTokens?, errorStatus?, errorText?,  // usage only
  role?,               // 'user'|'assistant' on message events
  toolStarted?, heartbeat?, callId?, spawn?: {harness}, limits?
}
```

Optional event types that sharpen the live view (emit them only when the format really records them):

* `progress`: a tool result or progress line. It clears the "quiet on a tool call" state. Set
  `toolStarted: true` only when the record proves the tool began executing (not hook progress that runs
  before an approval prompt); a harness that emits these can show "waiting for approval" (the store only
  derives `permission` for harnesses whose start markers it trusts: omp). `heartbeat: true` is life only: it
  keeps the pending call. Put the call id in `callId` on `tool` and on `progress` events so parallel calls are
  tracked one by one; without it the store falls back to one slot holding the newest call.
* `exit`: the harness wrote its own process-exit marker. The session finishes after the 20 s grace
  window instead of after `--finish-ms`.
* `spawn: {harness}`: a shell tool call started another agent CLI (`safe.spawnedHarnesses(command)`).
  The store links the next parentless session of that harness (within 2 minutes, preferring one in the
  spawner's cwd) as an inferred child. Only run-style invocations count (`omp -p`, `codex exec`, a prompt
  argument); lookups, quoted text and heredoc bodies do not.
* `limits`: an official plan-usage reading (Codex `rate_limits`), consumed by `core/limits.js`.

### Insight fields (optional): `tool.files`, `tool.sig`, `tool_error`, `branch`

They feed same-file conflict detection, stuck-loop detection, the replay ring, search and the Projects view. Implemented for
`claude`, `codex` and `omp` (via the helpers in `adapters/kit.js`); other adapters simply omit them. All are optional and a malformed
input yields nothing (never throws); the store and stats ignore what they do not know.

* `tool.files: string[]`: absolute paths a file-editing tool call touches, resolved against the session cwd. Claude `Edit`, `Write`,
  `MultiEdit`, `NotebookEdit`; Codex `apply_patch` (from the `*** Update|Add|Delete File:` lines); omp `edit`, `write`, `str_replace*`.
  Only edits belong here, not reads.
* `tool.sig: string`: an 8-hex fingerprint of the tool name plus its normalised arguments (sorted keys, collapsed whitespace, ids and
  timestamps stripped, input clipped to 2 KB), so the same call has the same `sig` whatever the key order. `kit.toolSig(name, args)`.
* `tool_error` event: `{type: 'tool_error', sig}` (top-level `sig`) for a tool result that reports an error (Claude `tool_result` with
  `is_error`, a failing Codex `function_call_output`, an omp `toolResult` with `isError`); `sig` is `kit.errorSig(name, errText)` (a hash of
  the tool name and the first 200 characters of the normalised error). It changes no session status.
* `branch: string` on `session` events: the git branch hint the transcript carries (Claude `gitBranch`, Codex `session_meta` git info).
  Without it the Projects view reads the repository's `HEAD`.

### Speed and error fields (optional, `usage` events only)

All of these are optional; emit one only when the format really records it, never invent a number. Event keys do not change.

* `durationMs` / `ttftMs` (ms): wall time of the call and time to first token. `speedBasis: 'measured'` means the
  harness itself recorded both (omp: assistant `duration` and `ttft`; the `model_usage` DB path only when those
  columns exist). Decode speed is then `out / ((durationMs - ttftMs)/1000)`.
* `speedBasis: 'estimated'` (Claude Code, Codex, which record no durations): `durationMs` is the gap between the
  timestamp of the single input record before the response (a real user prompt or ONE tool result) and the assistant
  record. It is a lower bound (the gap includes prefill) and never carries `ttftMs`. It is attached only when the
  input was seen in the same parse state (never across a tailer restart or offset resume), exactly one input
  preceded the response (parallel tool results make the gap meaningless, so none is attached), the gap is above
  300 ms and at most 10 minutes, and output is at least 20 tokens. Otherwise the fields are omitted, not faked.
  Claude streaming snapshots of one message id reuse the same base timestamp, so the last snapshot wins with the full duration.
* `reasoningTokens`: reasoning/thinking tokens when the harness reports them separately.
* `errorStatus` (integer HTTP-style status) and `errorText` (already sanitised through `core/perf.js sanitizeError`:
  HTML bodies collapse to `HTML error page (status N)`, everything else is redacted, tag-stripped and clipped to 120
  characters). A failed omp call with `stopReason: 'error'` still emits a usage event, with zero tokens if the record
  has no usage object, so it counts as a call.

### Plan fields (optional): pipeline progress

An event may carry `plan: {source: 'workflow'|'tasks', op: 'replace'|'upsert'|'advance'|'finish'|'phase', steps?, done?, start?, phases?, runId?, journal?}`.
The store turns plan events, plus `Agent`/`Task` tool calls paired with their results by `callId`, into the optional
`progress` field of a session (see PROTOCOL.md). Only the Claude adapter emits plans today, from these sources:

* `mcp__ccd_turn__update_plan` (Claude desktop app): `{items: [{content, status}]}` replaces the whole list
  (`replace`); `{advance: true}` completes the step in progress and starts the next pending one (`advance`);
  `{done: [n, ...], start: n}` uses 1-based indexes. `mcp__ccd_turn__wrap_up` marks the turn finished (`finish`:
  every step done).
* `TodoWrite` (`input.todos[].{content, status}`, replaces the list) and `TaskCreate`/`TaskUpdate` (by id, `upsert`).
* Workflow runs: `<session>/subagents/workflows/<runId>/journal.jsonl` lines `{type: launched|started|result, agentId,
  label, phase}` (only those four fields are kept; `result` payloads never are) and the run's script
  `<session>/workflows/scripts/*-<runId>.js`, read as text only (256 KB cap, regex over `meta.phases[].title`, never imported
  or evaluated). `current` is the phase of the latest `started` line, `done` its index in the declared order, `total` the
  declared phase count; without parseable phases only the current phase and the subagent counts are kept.

Step and phase text is clamped (50 steps, 120 characters, control characters removed) and redacted at ingest.
**Codex and oh-my-pi emit no plans**: their transcripts were not verified to carry a task-list shape, and a guessed
bar is worse than none. A new adapter should emit `plan` only when its format records counted steps.

### The key invariant

The store applies events **idempotently by key**: a repeated `usage` key *replaces* the old value.
This is what makes rescans, file truncation and streaming duplicates safe. Rules of thumb:

* A streaming assistant message that is written several times with growing usage must reuse the
  same key (for example the message id), so the last line wins instead of being summed.
* A key must be stable across restarts: derive it from ids in the file, or from the byte offset when the format has no ids.
* Never put `Date.now()` or random values into a key.

## Safety rules (enforced by the core, not optional)

* The core's tailer is the only code that reads transcript content, and every read passes
  `assertReadable(adapterId, path, env)` from `src/adapters/safe.js`. A path outside your adapter's allowlist,
  or matching the global denylist (`*.key`, `auth*`, `*credential*`, `*oauth*`, `*cache.json`,
  `whoami*`, `config*.toml/json`, `.env*`), throws `KULIS_DENIED`.
* SQLite is opened read-only by the core, and only through `guardTable(name, adapterId)` plus `safeSelect` /
  `safeSelectSince(db, table, columns, ...)` with an explicit column list (never `SELECT *`). Only the global tables
  (`model_usage`, `usage_history`) and the per-adapter `ADAPTER_TABLES` entries in `safe.js` are reachable; any table
  whose name matches `/auth|cred|token|key|secret/i` throws. Use `safeSelectSince` (a `time_updated >= cursor` read)
  for tables that are updated in place; a rowid cursor would miss those updates.
* An adapter that reads sqlite exports `sqlite: {path(env) | paths(env, {cutoff}), read(db, cursor, {path})}`. `paths`
  may list many databases (Antigravity has one per conversation); each has its own signature, cursor and backoff.
* New file-based adapters declare their roots and an `accept(relParts)` filter in `ADAPTER_SPECS` (`safe.js`), and
  build `roots()`/`discover()` from the same table via `kit.js` (`adapterRoots`, `discoverRoots`), so the reader
  allowlist and discovery cannot drift apart.
* Adapters never throw from `detect`, `discover` or `parse`. The registry additionally wraps every call: a throwing
  adapter becomes `degraded {reason, since}` and backs off, while the other adapters keep running.

## Health states

| State | Meaning |
| --- | --- |
| `ok` | Directory found and format understood. |
| `absent` | Directory not found. The adapter is silent and costs nothing. |
| `unknown-format` | Files found but not understood. Sessions can still appear from file mtimes (no tokens). |
| `degraded` | The adapter threw. The registry records the reason and the time, then retries with backoff. |

## Confidence: verified vs from docs

Each adapter exports `confidence`, the health panel / `/api/health` repeat it, and `detect()` reasons end with it.

* **verified**: the format was inspected on real files on a developer machine (structure only: keys, types, schema).
* **from docs**: written from the project's public source code or documentation (named below) and unit-tested
  with synthetic fixtures only. Nobody has run it against real data yet. Event names, field names and paths may
  differ per tool version. If a "from docs" adapter shows `ok` but no sessions, that is the signal to check it.

| Adapter | Confidence | Data it yields | Format source |
| --- | --- | --- | --- |
| `claude` | verified | tokens, model, cwd, subagent tree, liveness | real `~/.claude` files |
| `omp` | verified | tokens, cost, model, nested-file parents (inferred), agent.db models | real `~/.omp` files |
| `codex` | verified | tokens (per call), model, cwd, tools, turn end, explicit parent (`parent_thread_id`) | real rollout jsonl (Codex Desktop) |
| `agy` | verified structure; field meaning inferred | tokens (in/out/cache), model, per-step timestamps, inferred parent (`root_cascade_id`) | real `conversations/*.db` protobuf blobs |
| `gemini` | partly verified | envelope verified on real files (metadata line, `$set.messages`); assistant tokens/model/tool calls from docs | gemini-cli `chatRecordingService.ts` / `chatRecordingTypes.ts` |
| `vibe` | from docs | titles, cwd, model, parent (short id), tool calls; tokens only when `meta.json` carries `stats` | mistral-vibe `session_loader.py`, `session_index.py`, `types.py` |
| `pi` | from docs | tokens, cost, model, fork parent | pi-mono `session-format.md` (omp is a fork: shared parser) |
| `qwen` | from docs | tokens, model, cwd, tools, title, parent | qwen-code `chatRecordingService.ts`, `storage.ts` |
| `copilot` | from docs | output tokens live, exact tokens at shutdown, model, cwd, tools | GitHub SDK streaming-events docs + community parsers |
| `droid` | from docs | per-session token totals, latest model, cwd, tools, parent | community parsers (codeburn, tokscale, entireio) |
| `amp` | from docs | tokens, model, cwd, tools | third-party adapters (sidecar, lore-cli); closed source |
| `opencode` | from docs | tokens, cost, model, cwd, tools, parent | opencode `session.sql.ts`, `sql.ts`, `session-message.ts` |
| `kilo` | from docs | as opencode (v7 `kilo.db`); legacy Cline-style tasks | kilocode `packages/core/src/session/sql.ts` |
| `goose` | from docs | tokens (ledger or aggregates), model, cwd, sub-agent parent | goose `session_manager.rs` |
| `cline` | from docs | tokens, cost, tools, model (task_metadata), SDK sessions | cline `disk.ts`, `HistoryItem.ts`, SDK store; third-party parser |
| `roo` | from docs | tokens, cost, tools, cwd, parent task; **no model** | Roo-Code `storage.ts`, `history.ts`, `consolidateTokenUsage.ts` |

Harnesses investigated and deliberately **not** implemented, with the reason:

* **Aider**: `.aider.chat.history.md` lives in each project directory; there is no central location to watch and
  token counts exist only as free text.
* **Cursor CLI / cursor-agent**: per-chat `store.db` holds content-addressed protobuf-like blobs without token or
  model usage; any numbers would be estimates.
* **Continue**: `sessions/<id>.json` has no timestamps or per-call tokens, and `dev_data/*.jsonl` `tokensGenerated`
  events carry no session id.
* **Kiro**: no token data (credits only) and four incompatible storage generations, none verifiable.
* **Crush**: one sqlite database per project at `<project>/.crush/crush.db`, discoverable only through a registry
  that points at arbitrary paths outside any allowlisted root (the allowlist model forbids following it).
* **OpenCode legacy JSON storage** (pre-sqlite `storage/message/**.json`): thousands of tiny files; an install in
  this state is reported as `unknown-format`.

TODO (needs a real machine): run every "from docs" adapter against real data and flip its confidence;
Antigravity step types other than 15 (tool calls) and its sub-cascade layout; Codex titles from
`state_*.sqlite`; Vibe `meta.json` stats on current builds; Copilot `assistant.usage` persistence; Cline/Roo model
ids for Roo; Goose `toolRequest` shapes. Contributions that document real schemas are very welcome.

Antigravity detail: `agy` keeps one mtime ref per conversation (liveness, `brain/` activity) and decodes
`steps`/`gen_metadata` through `ADAPTER_TABLES.agy` (never `step_payload`, the content). A model-response step
(`step_type` 15) carries a usage message; `gen_metadata` row k belongs to the k-th such step. Which protobuf field
means what is inferred from the values (input = field 2, output = 3, cache write = 4, cache read = 5) because
Google publishes no schema.

## Testing an adapter

Build a synthetic home with `makeFakeHome` from `test/fixtures/make.js`, never real transcripts:

1. Missing directory: `detect` returns `absent`, `discover` returns `[]`, nothing throws.
2. Garbage (random bytes, invalid JSON, wrong shapes): `parse` never throws and the unknown counter grows.
3. Idempotence: apply the same events to a store twice and the totals stay identical.
4. Streaming duplicates: two records with the same message id yield one usage key and the last usage wins.
5. Allowlist: a credential file next to the data (for example `oauth_creds.json`) is refused by `assertReadable`.

`test/adapters-more.test.js` shows the pattern for every harness, including sqlite (synthetic `node:sqlite`
databases) and protobuf blobs (encoded in the test).

Register the adapter by adding it to the array exported from `src/adapters/index.js`.
