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
  roots(env) { return [path.join(env.home, '.myagent')]; },   // directories to watch
  detect(env) { return { state: 'ok' | 'absent' | 'unknown-format', reason: 'why' }; },
  discover(env, { sinceMs, maxDepth, maxFiles }) { return [/* SourceRef */]; },
  parse(ref, records, ctx) { return [/* NormalizedEvent */]; },
};
```

* `env` is `{home, platform, now}`. Never call `os.homedir()` yourself: tests and demo mode inject a fake home.
* `detect` must be cheap and never throw. Return `absent` when the directory does not exist and
  `unknown-format` when files exist that you cannot understand.
* `discover` only lists directories and stats files. It **never reads file contents**. Return
  `SourceRef = {adapterId, path, kind: 'jsonl' | 'sqlite' | 'mtime', sessionHint?, parentHint?}`.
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
  cwd?, model?, provider?, title?,
  tokens?: {in, out, cacheRead, cacheWrite},
  reportedCost?,       // USD the harness itself recorded (counts as billed for paid providers only)
  stopReason?, tool?: {name, summary}, text?   // text is at most 160 chars
}
```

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
* SQLite is opened read-only by the core, and only through `guardTable(name)` plus `safeSelect(db, table, columns)` with
  an explicit column list (never `SELECT *`). Only the tables allowlisted in `safe.js`
  (`model_usage`, `usage_history`) are reachable; any table whose name matches
  `/auth|cred|token|key|secret/i` throws.
* Adapters never throw from `detect`, `discover` or `parse`. The registry additionally wraps every call: a throwing
  adapter becomes `degraded {reason, since}` and backs off, while the other adapters keep running.

## Health states

| State | Meaning |
| --- | --- |
| `ok` | Directory found and format understood. |
| `absent` | Directory not found. The adapter is silent and costs nothing. |
| `unknown-format` | Files found but not understood. Sessions can still appear from file mtimes (no tokens). |
| `degraded` | The adapter threw. The registry records the reason and the time, then retries with backoff. |

## Antigravity (agy) status

The `agy` adapter is mtime-only in v1: it reports sessions and liveness from
`~/.gemini/antigravity/conversations/*.db` and `brain/<uuid>/` timestamps and marks tokens as
unavailable (`unknown-format`).

TODO: parse the conversation databases read-only through the guarded table allowlist to extract model, tokens and tool
calls. The schema has not been inspected yet, so contributions that document it are very welcome.

## Testing an adapter

Build a synthetic home with `makeFakeHome` from `test/fixtures/make.js`, never real transcripts:

1. Missing directory: `detect` returns `absent`, `discover` returns `[]`, nothing throws.
2. Garbage (random bytes, invalid JSON, wrong shapes): `parse` never throws and the unknown counter grows.
3. Idempotence: apply the same events to a store twice and the totals stay identical.
4. Streaming duplicates: two records with the same message id yield one usage key and the last usage wins.

Register the adapter by adding it to the array exported from `src/adapters/index.js`.
