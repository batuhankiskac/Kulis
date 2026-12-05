# Kulis

*Kulis* is Turkish for **backstage**: the space behind the curtain where you can watch the whole
orchestra warm up, play and take its bow.

Kulis is a local, read-only dashboard for every AI coding agent running on your machine.
Claude Code with its subagents, Codex, OpenCode, Gemini CLI, Goose, Cline and a dozen more harnesses
(see [Supported harnesses](#supported-harnesses)) all show up on one live stage: who is playing right now, what they are doing, how many tokens they burn
and what that would cost at API prices. It is not a control plane. You cannot start, stop or message an agent from it.
You just watch, which is half the fun.

![The Kulis stage](docs/screenshots/stage.jpg)

## What you get

* **The stage.** A canvas orchestra pit. Each root session is a conductor, its subagents are
  musicians on an arc, colour-coded by harness. Every tool call flies as a note whose glyph and
  colour say what it was (read/search, edit, shell, web, delegate), and edges light up while
  something travels on them. Each working agent has a music stand with its current action
  (`✎ store.js`, `$ npm test`) and live tok/s; a new subagent receives a score sheet with its
  short task title, and sends a ✓ note back when it is done. A caption ticker tells the last few
  events in plain words, and hovering an agent lists what it did last. Token throughput drives
  glow and tempo, waiting agents sway, idle ones dim, and finished ones bow and walk off to the
  backstage shelf.
* **Sessions.** A collapsible tree of orchestrators and subagents with model, current activity,
  duration, tokens and cost, plus a detail drawer.
* **Cost, honestly labelled.** Costs are computed from a bundled, editable pricing table. A solid
  green **Billed** chip is real spend. A dashed amber **API-equiv.** chip is notional: free
  providers such as NVIDIA NIM (and flat-rate subscriptions) still show tokens and what they would
  have cost at API prices. A dotted grey **unpriced** chip means the model is not in the table; it is never shown as $0.
* **Needs you.** Each session carries an attention state: *your turn* (a root agent ended its
  turn), *waiting for approval* (a tool call that never started, for harnesses that record tool
  starts), *went quiet* (a live agent silent for 10 minutes while it should be working) and the
  softer *quiet on a tool call*. A per-session timeline (`/api/session?id=`) shows recent tool calls
  and messages.
* **Agents that start agents.** When an agent runs another agent CLI from its shell tool
  (`omp -p ...`, `codex exec ...`, `claude -p ...`), the new session is linked as its inferred
  child, and a parent stays "running" while its children work. Harness exit markers (omp) end a
  session at once instead of after the idle timeout.
* **Notifications.** A native macOS notification plus an in-dashboard toast (and an optional
  chime) when an agent finishes or needs you. No startup flood, no duplicates, bursts are batched
  and subagent finishes are merged into one toast.
* **Plan limits.** Claude 5-hour and weekly usage, estimated locally and calibrated against the
  official reading Claude Code caches in `~/.claude.json` (marked as an estimate with the age of
  that reading, plus a projection of when the window would fill at the recent pace); Codex plan
  windows as of its last call; requests per minute for capped free providers such as NVIDIA NIM;
  and what 30 days of subscription use would have cost at API prices against the plan price.
* **Stats and records.** Today, 7 and 30 day totals, breakdowns by model, provider, project and
  harness, a weekday-by-hour heatmap, streaks and a trophy cabinet of fun records. Kept beyond the
  harnesses' own retention in a small local history file.
* **Token speed.** Decode tokens per second, time to first token and approximate prefill speed per
  call, live per running session (with a small sparkline) and per model. Harnesses that record
  durations (oh-my-pi) give **measured** numbers. Claude Code and Codex record none, so their speed
  is an **estimated** lower bound from timestamps, tagged `est.`; when it cannot be derived, nothing
  is shown. The stage glow and the throughput KPI use the measured decode speed when available.
* **Model comparison.** The Models tab puts models side by side over today, 7 or 30 days: median and
  p90 tok/s, median TTFT, calls, error rate, cache hit rate, tokens, cost (API-equiv. or billed) and
  cache savings. The aggregates are kept in the local history file, so they outlive harness retention.
* **Error tracking.** Failed calls are classified (429 rate limit, 5xx, Cloudflare tunnel 52x, auth,
  timeout, ...) per provider and model: error rate, last error time, status code breakdown and a short
  redacted summary. Raw error bodies (HTML pages) are never stored or shown. Recent failures appear in
  the session drawer and a provider table in Health.
* **Cache efficiency.** Cache read ratio per session and per model, and the money it saved against
  fresh input prices (notional, labelled API-equiv.; no saving is shown for models without a cache-read price).
* **Context fill.** How full each session's context window is (last prompt tokens against the model's
  window), with a bar that turns amber at 80% and red at 95%. Windows come from `pricing/context.json`;
  override or extend them by hand in `~/.config/kulis/context.json` (user entries win, same
  `match`/`provider`/`window` shape as the pricing table). Unknown models show tokens without a percentage.

## Quickstart

Requirements: Node 24 or newer (developed on Node 26). No dependencies, no build step.

```sh
npm start          # opens Kulis in its own window
```

On macOS the first run builds `~/Applications/Kulis.app` (about 20 seconds, needs the Xcode command line
tools) and opens it. After that Kulis is a normal app: open it from Spotlight, Launchpad or the Dock, no
terminal needed. The app starts the local server when it opens and stops it when you quit.

On Linux and Windows, or on a Mac without `swiftc`, `npm start` runs the server and opens a chromeless
Chrome, Edge or Brave window on it. Without one of those it prints the address to open.

```sh
npm run serve        # server only, prints http://127.0.0.1:4317 (for a browser tab or a remote shell)
npm run install-app  # rebuild the macOS app, for example after moving this folder
npm run demo         # the window with synthetic data: safe for screenshots and showing people
npm test             # node --test
```

Demo mode loads no adapters and never touches your home directory. All demo projects
(`acme-api`, `moon-cafe`, ...) are fictional.

## Configuration

| Flag | Default | Meaning |
| --- | --- | --- |
| `--port <n>` | `4317` | Port to listen on. The server always binds `127.0.0.1`. |
| `--idle-ms <n>` | `90000` | Quiet time before a session is shown as idle. |
| `--finish-ms <n>` | `300000` | Quiet time before a session counts as finished (and notifies). |
| `--no-notify` | off | Disable native macOS notifications. In-dashboard toasts remain. |
| `--demo` | off | Serve a seeded synthetic scenario instead of reading agent directories. |
| `--show-paths` | off | Show full project paths instead of folder names only. |

What gets read is listed per harness below. Everything is opened read-only, credential-like files are never touched,
and paths honour `XDG_DATA_HOME` / `XDG_CONFIG_HOME` and each tool's own home override (for example
`GEMINI_CLI_HOME`, `COPILOT_HOME`, `PI_CODING_AGENT_DIR`).
Only files modified in the last 30 days are indexed at startup. Missing directories are fine: that adapter simply reports `absent`.

The sound toggle in the header is stored in your browser (`localStorage`, key `kulis.sound`) and is off by default.

## Pricing

The table lives in `pricing/pricing.json`: USD per million tokens for input, output, cache read and cache write, matched by model name with a
glob (`claude-sonnet-*`) or a `/regex/`. The first match wins, and each provider is marked
`paid`, `free` or `subscription`. The file carries an `updated` date: prices are list-price
estimates, so check them before trusting a total.

To change or add prices without touching the repo, create `~/.config/kulis/pricing.json`. Your
entries are checked before the bundled ones:

```json
{
  "models": [
    { "match": "my-local-model*", "provider": "ollama", "inputPerM": 0.2, "outputPerM": 0.6 }
  ]
}
```

A broken override file is ignored (a warning appears on the Health page). Models that match
nothing are listed under **Needs pricing** on the Health page.

### Plan limits and plan prices

`pricing/limits.json` holds plan prices (USD per month) keyed by the plan id the harness records
(`default_claude_max_5x`, Codex `plus`, ...), request caps (`"perMinute": 40` for NVIDIA NIM) and
which local usage counts toward a plan (`"usage": [{"harness": "claude"}]`). Override or extend it in
`~/.config/kulis/limits.json`. How the numbers are made:

* **Claude** has no live local counter. Claude Code caches one official reading in `~/.claude.json`
  and refreshes it rarely. Kulis reads only that reading and the plan tier from the file. Each new
  reading calibrates "API-equivalent USD per 1%" from the local usage inside its window; the current
  5-hour and weekly windows are then estimated from local usage and labelled as estimates with the
  age of the reading. A reading whose window holds usage that is not on this disk (another machine,
  cloud sessions, deleted transcripts) is rejected instead of producing a wild number; the view
  then shows local USD only until a reading that this machine's transcripts cover arrives.
* **Codex** writes the official plan windows into every rollout; they are shown as of the last call.
* **Antigravity** keeps no local quota data, so it is listed as "no local limit data".

## Privacy and guarantees

* **Read-only.** Kulis never writes to, locks or modifies anything inside an agent directory.
  SQLite databases are opened read-only and only the usage tables are queried, through an explicit allowlist.
  From `~/.claude.json` only the cached plan-usage reading and the plan tier are kept; the rest of
  the file is discarded on read.
* **One file of its own.** The only file Kulis writes is `~/.config/kulis/history.json` (mode
  0600, atomic rename): daily usage aggregates, record summaries and the limits calibration, so stats
  survive harnesses pruning old transcripts. Per day and harness either the history or the live scan
  is used, never both, so nothing is counted twice. Demo mode never reads or writes it; delete the
  file to forget the history.
* **Credentials are off limits.** Files such as `*.key`, `auth*`, `*oauth*`, `*credential*`,
  `*cache.json`, `whoami*`, `config*` and `.env*`, and any database table that looks like
  auth, credentials, tokens or keys, are refused by a central denylist, and covered by tests.
* **No outbound network and no telemetry.** The server makes no network calls, ever, and a test greps the sources to keep it that way.
  The only child process is `osascript` for macOS notifications.
* **Loopback only.** The server binds `127.0.0.1`, rejects foreign `Host` and `Origin` headers
  (DNS-rebinding protection), allows only `GET` and `HEAD`, and sends a strict CSP.
* **Redaction at the boundary.** Every string leaving the server has your home directory
  replaced by `~`, your username scrubbed and secret-looking tokens replaced with `[redacted]`.
  Projects show as folder names unless you pass `--show-paths`.
* **Synthetic tests.** The repository contains no real transcripts, usernames or keys; a test scans tracked files to keep it so.

Notifications use `osascript` and therefore only work on macOS. On other platforms the dashboard toast still appears.
If banners do not show up, allow notifications for your terminal (or Script Editor) in System Settings.

## Architecture

```
adapters (pure parsers)  ->  core (tailer, watcher, registry, store, pricing, notifier, stats, redact)
                         ->  server (HTTP + SSE)  ->  web (no framework, ES modules, canvas)
```

* `src/adapters/`: one file per harness. They list and parse; they own no I/O handles or timers.
* `src/core/`: the tailer is the only transcript reader (byte-offset tailing, partial-line carry,
  truncation handling); the watcher uses `fs.watch` as a hint and a stat-only rescan as the correctness path.
* `src/server.js`, `src/app.js`: wiring, redaction, SSE protocol v1. See [docs/PROTOCOL.md](docs/PROTOCOL.md).
* `web/`: the UI. `stage.js` is the canvas orchestra; `views/` are the data pages.

## Writing an adapter

Adding a harness means writing one small pure module and listing it in `src/adapters/index.js`.
The full contract, event shape and safety rules are in [docs/ADAPTERS.md](docs/ADAPTERS.md). A minimal adapter:

```js
import fs from 'node:fs';
import path from 'node:path';

const root = (env) => path.join(env.home, '.myagent', 'sessions');

export default {
  id: 'myagent', label: 'My Agent', color: '#ff8800', apiVersion: 1,
  roots: (env) => [root(env)],
  detect(env) {
    return fs.existsSync(root(env))
      ? { state: 'ok', reason: 'found sessions dir' }
      : { state: 'absent', reason: 'no ~/.myagent' };
  },
  discover(env, { sinceMs, maxFiles }) {
    try {
      return fs.readdirSync(root(env)).filter((f) => f.endsWith('.jsonl')).slice(0, maxFiles)
        .map((f) => ({ adapterId: 'myagent', path: path.join(root(env), f), kind: 'jsonl', sessionHint: f.replace('.jsonl', '') }))
        .filter((r) => fs.statSync(r.path).mtimeMs >= Date.now() - sinceMs);
    } catch { return []; }
  },
  parse(ref, records, ctx) {
    const events = [];
    for (const { obj, offset } of records) {
      if (obj?.type !== 'usage') { ctx.fileState.unknown = (ctx.fileState.unknown ?? 0) + 1; continue; }
      events.push({ key: `myagent:${ref.sessionHint}:usage:${offset}`, harness: 'myagent', sessionId: ref.sessionHint,
        ts: Date.parse(obj.at) || ctx.now, type: 'usage', model: obj.model, tokens: { in: obj.in, out: obj.out, cacheRead: 0, cacheWrite: 0 } });
    }
    return events;
  },
};
```

Then add it to `src/adapters/index.js`, add its roots and file filter to `ADAPTER_SPECS` in `src/adapters/safe.js`, and write a test with a synthetic fixture.

## Supported harnesses

Every adapter states how sure we are. **verified** means the format was checked against real files on a real
machine. **from docs** means it was written from the project's public source or documentation and has not been run
against real data: it should work, but treat it as unproven and please report mismatches (the health panel and
`/api/health` show the same label). The full details are in [docs/ADAPTERS.md](docs/ADAPTERS.md).

| Harness | Confidence | Reads | Tokens | Model | Parent tree |
| --- | --- | --- | --- | --- | --- |
| Claude Code | verified | `~/.claude/projects`, `~/.claude/sessions` | yes | yes | subagents |
| omp (oh-my-pi) | verified | `~/.omp/agent/sessions`, `agent.db` usage tables | yes | yes | inferred from nesting |
| Codex | verified | `~/.codex/sessions` | yes | yes | yes (`parent_thread_id`) |
| Antigravity (agy) | verified structure, inferred field meaning | `~/.gemini/antigravity/conversations/*.db` | yes (inferred) | yes | inferred |
| Gemini CLI | partly verified | `~/.gemini/tmp/*/chats` | yes (docs) | yes (docs) | subagent files |
| Mistral Vibe | from docs | `~/.vibe/logs/session` | only if `meta.json` has stats | yes | yes |
| pi | from docs | `~/.pi/agent/sessions` | yes | yes | forks |
| Qwen Code | from docs | `~/.qwen/projects/*/chats` | yes | yes | yes |
| GitHub Copilot CLI | from docs | `~/.copilot/session-state` | output live, full at exit | yes | no |
| Factory Droid | from docs | `~/.factory/sessions` | per-session totals | latest only | yes |
| Amp | from docs | `~/.local/share/amp/threads` | yes | yes | no |
| OpenCode | from docs | `~/.local/share/opencode/opencode.db` | yes | yes | yes |
| Kilo Code | from docs | `~/.local/share/kilo/kilo.db`, legacy task files | yes | yes (v7) | yes (v7) |
| Goose | from docs | `~/.local/share/goose/sessions/sessions.db` | yes | yes | sub-agents |
| Cline | from docs | VS Code `globalStorage/saoudrizwan.claude-dev`, `~/.cline/data/sessions` | yes | partly | SDK only |
| Roo Code | from docs | VS Code `globalStorage/rooveterinaryinc.roo-cline` | yes | no | yes |

Not supported, because there is nothing honest to read: **Aider** (history lives in each project folder, no central
location), **Cursor CLI/agent** (opaque per-chat sqlite blobs, no token or model data), **Continue** (sessions carry
no tokens; `dev_data` events have no session id), **Kiro** (no token data, several incompatible storage generations),
**Crush** (one database per project at an arbitrary path outside any allowlisted root).

## Status and non-goals

Kulis v0.1. Several adapters are "from docs" and wait for a real machine to confirm them (see the table above and the TODO in
[docs/ADAPTERS.md](docs/ADAPTERS.md)). Out of scope: controlling agents, remote or multi-machine access, authentication,
a database of its own (the history file holds daily aggregates only), and fetching live prices or
plan usage from the network.

## License

[MIT](LICENSE)
