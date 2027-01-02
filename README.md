# Kulis

*Kulis* is Turkish for **backstage**: the space behind the curtain where you can watch the whole
orchestra warm up, play and take its bow.

Kulis is a local, read-only dashboard for every AI coding agent running on your machine.
Claude Code with its subagents, Codex, OpenCode, Gemini CLI, Goose, Cline and a dozen more harnesses
(see [Supported harnesses](#supported-harnesses)) all show up on one live score: who is playing right now, what they are doing, how many tokens they burn
and what that would cost at API prices. It is not a control plane. You cannot start, stop or message an agent from it.
You just watch, which is half the fun.

## What you get

* **Sessions.** A collapsible tree of orchestrators and subagents with model, current activity,
  duration, tokens and cost, plus a detail drawer.
* **Session summary.** The drawer opens on a card that reads "so far" while a session runs and as totals once it
  finished: run time, cost including its subagents, the files it and its subagents edited (short names, edit counts),
  how many subagents it started and where it got stuck, if it did. A "Cost by subagent" tree shows each subagent's own
  cost, its subtree total and its share of the whole, and Markdown notes it edited in your Brain vault are listed as
  links that open the note in the Brain view.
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
* **Plan limits.** Claude 5-hour and weekly usage, the Codex plan windows and the OpenCode Go 5-hour, weekly and
  monthly usage, read **live** with your own existing login (see Privacy for exactly what is fetched), or, when the live reading is unavailable or switched
  off, from the cache Claude Code keeps in `~/.claude.json` / the rollout reading Codex wrote, or estimated locally
  and calibrated against the last official reading. Every window is labelled **live**, **cached** or **estimated**
  with the age of its reading. A planning panel shows the remaining percentage, when the window would fill at the
  recent pace against its reset, what is left in API-equivalent USD and about how many typical sessions that is. A
  compact indicator in the top bar turns amber at 80% and red at 95%, and a notification fires once per window when it
  crosses 80% and 95% and when a window that was at 80% or more resets. Requests per minute for capped free providers
  such as NVIDIA NIM, and what 30 days of subscription use would have cost at API prices against the plan price.
* **Same-file conflicts.** When two different sessions (including subagents and parallel lanes) edit the same file
  within 10 minutes, the sessions get a badge, a red dashed line joins the two agents on the score and one
  notification is sent per pair, file and window.
* **Stuck loops.** A session that repeats the same tool call 4 times in a row, hits the same error 3 times in a row,
  or burns tokens for 20 minutes without any edit or new kind of tool call is flagged with the reason and notified
  once. Long runs of many different reads are not flagged.
* **Projects.** The Projects tab breaks cost, tokens, sessions and active time down per git repository and per
  branch for today, 7 days, 30 days or all history. Unpriced usage stays `unpriced`, never $0. Kept in the local
  history file.
* **Search and replay.** The search box in the header does full-text search over the prompts, replies, tool names and
  file paths of the sessions Kulis has read (redacted, in memory only). The Score can be dragged back through the last
  24 hours of agent activity; the Live button returns to real time.
* **Stats and records.** History > Trends carries the Today, 7 and 30 day totals, breakdowns by model, provider, project and
  harness; History > Activity has the weekday-by-hour heatmap, streaks and a trophy cabinet of fun records. Kept beyond the
  harnesses' own retention in a small local history file.
* **Token speed.** Decode tokens per second, time to first token and approximate prefill speed per
  call, live per running session (with a small sparkline) and per model. Harnesses that record
  durations (oh-my-pi) give **measured** numbers. Claude Code and Codex record none, so their speed
  is an **estimated** lower bound from timestamps, tagged `est.`; when it cannot be derived, nothing
  is shown. The throughput KPI uses the measured decode speed when available.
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
* **Brain.** A read-only mini Obsidian for your Markdown notes vault: a collapsible folder tree with a
  filter, notes rendered safely (headings, lists, task lists, code, emphasis, tables, links; note text is never
  injected as HTML), `[[wikilinks]]` that navigate inside the view with backlinks, and a force-directed graph of
  the vault on a canvas (pan, zoom, hover to light up neighbours, click to open, a search box, colours by
  top-level folder) that stays smooth with thousands of notes. It updates live when files change. The vault is
  chosen by configuration only (`--vault <path>` or `vault.json`, see Configuration), never from the browser.
* **Brain search and note authors.** The Brain search box also searches inside note text: matches are listed with
  a short highlighted snippet and light up in the graph; clearing the box restores the view. An open note lists the
  agent sessions that recently edited it (harness, title, when; a click opens the session), and a live write shows
  the writing agent's harness colour and name on the graph flash. Only edits made through file-edit tools are known.
* **Setup status.** The Health tab has a Setup section: whether the skills plugin is installed (and its version),
  whether the team workflow link resolves, which optional helper CLIs (`agy`, `omp`, `ffmpeg`) are on `PATH`,
  and whether a notes vault is connected. Each row is ok, missing or
  optional-missing, with a hint naming the script to run in a terminal. It only reads files; it never runs anything.
* **Pipeline progress.** Where a session is in its multi-step work, at a glance: a compact bar of done/total
  steps with the current step name and `sub N done / M running` for subagents, on the session row, in the drawer
  and in the score tooltip. It is built only from counted data (a saved workflow's phases, a task list the agent keeps,
  subagent calls) and is absent when a harness exposes nothing. Kulis never shows a percentage it did not count.
* **Score.** The Live tab is a score: one line per agent, one dot per tool call (its colour says what
  kind), time running left to right. Hand-offs to subagents are curves between lines, a session that waits on
  you is a band. Pick 1 minute to 24 hours, drag to look back through the last day, click a line to open the
  session. Recent dots are exact; older stretches are filled from the replay ring (kind of work per time step).
  More agents than fit are reached with the mouse wheel. Save image / Record 8 s save the view with agent names,
  projects and file names hidden, as a local PNG or WebM. The Brain graph has the same Save image button (no note names).
* **Activity heat map.** History > Activity lays the last 7 to 90 days out as local days by hour of day, coloured by
  tokens or API-equivalent cost, with hover numbers, a project and a model filter and per-project / per-model
  breakdowns, to answer when and on what you burn the most (`GET /api/activity`).
* **Workflows.** Sessions > Workflows lists the saved workflow / team runs Kulis observed from plan events: one card per
  run with its phase strip (completed, current, pending), agent list and active count, project, model, run time,
  full session cost and stuck/conflict badges. A run that belongs to a finished session is shown completed. The view
  is built only from the plan events adapters already emit; it never starts or edits a workflow.
* **Budget guardrails.** Usage > Budget compares today, the last 7 days and the last 30 days of API-equivalent
  spend against your own budgets, with a per-project budget table and a "today vs 30-day average" anomaly flag.
  Crossing your warning or over-budget threshold sends one notification per period. It is notification only: Kulis
  never blocks, pauses or modifies an agent. The optional config is `~/.config/kulis/budget.json` (read-only,
  `{"dailyUsd": 10, "weeklyUsd": 50, "monthlyUsd": 150, "projects": {"my-repo": 40}, "warnPct": 80, "critPct": 100}`).
* **Waiting room.** The Waiting tab shows every session that needs the human (your turn, approval, gone quiet) sorted by
  how long it has been waiting, with wait-time totals, median/longest resolved waits today, per-harness breakdown and
  recent resolutions. It measures the time Kulis observed agents waiting on you; it never replies or approves.
  The "Waiting on you" KPI links straight to it.
* **Session film.** The session drawer adds a scrubber over one session's recorded calls and timeline events: a
  context-window curve, cumulative API-equivalent spend, per-call token/context numbers and the selected event or
  call. It is built from the same bounded in-memory usage ring and timeline the drawer already uses, so it needs no
  extra transcript read and is not persisted.
* **Hot files.** The Projects view adds a per-repo "Hot files" drilldown: file name, edit count, number of sessions
  touching it, active conflict count and last edit, aggregated from the files the adapters' edit tools reported.
  It covers the current scan window, keeps at most 120 files per project and never shows absolute paths.
* **Session compare.** In Sessions, Compare mode lets you pick two sessions and shows a side-by-side table of
  harness, model, project, status, run time, tokens, cost, speed, cache, context, subagents and conflict/stuck flags.
* **Curtain.** One button in the header masks project, session, file, branch and note names as stable aliases
  ("Project 1", "Agent 1", "File 1"), hides activity/timeline text and errors, disables transcript search and covers
  the Brain view (notes stay hidden while Curtain is on). The choice persists in `localStorage` (`kulis.curtain`) and
  reloads the page once, so no unmasked text from before the toggle remains in the DOM. It is a screen-sharing
  courtesy, not a security boundary.
* **Mini HUD.** `GET /hud.html` is a compact always-visible panel (running/waiting counts, today's cost, closest limit,
  sessions that need you, active agents). The macOS app can show it in a floating panel from the menu bar ("Mini HUD");
  in a browser the same page is available at `http://127.0.0.1:4317/hud.html`.
* **Session archive.** After harness transcripts age out, Trends keeps a compact archive table of session summaries
  (day, harness, model, project folder, tokens, cost) from the local history file — numbers and folder names only, no
  prompts, titles or paths. The Trends card now offers both a weekly and a monthly share card.
* **Price and limit history.** Kulis watches list prices for the models you use and notifies once when input/output
  rates change between runs. Each limit window keeps a bounded sample history so Limits can draw a sparkline next to
  the gauge. Both are stored in the local history file (numbers, model names and timestamps only).
* **Today.** A daily event feed (session started/finished, waiting started/resolved with wait time, alerts and new
  records) plus today's session/token/cost totals and top model/harness/project. In memory only, resets at local
  midnight; a day share card and Markdown/JSON export are local downloads.
* **Tools and test/build health.** Tools shows calls, errors, error rate, observed p50/p95 latency (only where the
  harness records call outcomes) and MCP server rollups from tool names such as `mcp__server__tool`. Tests recognises
  common test/build commands from the tool summary and draws per-project pass/fail timelines, last test/build and
  time spent red. Outcomes are linked by call id; harnesses without tool outcomes remain unknown, never guessed.
* **Waste report.** Aggregates failed calls, retries after an error, and calls made while a session was flagged stuck
  over today/7d/30d, broken down by category, model, harness and project. Unpriced calls keep tokens and a null USD
  amount; category totals may overlap by design.
* **Trends.** Daily series with 7-day and 30-day comparisons (previous period vs current), cache-hit and speed trends,
  plus the models gaining or losing token share. Built from the same archive-merged stats.
* **Budget projection.** The Budget view adds an estimated end-of-day total, next 7/30-day spend at the recent 7-day
  pace and days until the monthly budget; partial/unpriced windows stay unknown instead of understating spend.
* **Commits.** A local repo/commit timeline read from `.git/logs/HEAD` (no `git` child process, no network): short
  SHA, message, kind and time-matched nearest session within ±30 minutes. The path to the repo never leaves memory.
* **Workflow phase economics.** Workflows now shows phase durations, rework/retries, active agents and cost/calls per
  phase from the run's bounded memory usage ring.
* **Share and export, pins and command palette.** Session drawer and Today offer an anonymous PNG card plus
  Markdown/JSON summary downloads; Sessions can pin sessions and keep a private local note (`localStorage`
  `kulis.pins`); `⌘K`/`Ctrl+K` opens a command palette for views, actions, sessions, pins and vault notes.
* **Sections.** The top bar has seven sections: Live, Sessions (All sessions, Waiting, Workflows), Projects
  (Projects, Commits), Usage (Limits, Budget, Waste, Models), History (Today, Trends, Activity),
  Health (Adapters, Tools, Tests) and Brain. A strip under the bar switches views inside a section, and each section
  link remembers the view last opened in it. The totals strip shows on Live only; a badge on Sessions counts the
  sessions waiting on you. Retired deep links keep working: `#stats` opens Trends and `#records` opens Activity.

## Download

Ready-made apps are on the [Releases](../../releases) page. Nothing else needs to be
installed; the server inside is one Go binary (source in `go/`):

* **macOS (Apple Silicon, Intel):** unzip and drag `Kulis.app` to Applications. It is not notarized, so the first
  open needs System Settings > Privacy & Security > "Open Anyway".
* **Windows (x64):** run `Kulis-<version>-win-x64-setup.exe`. Kulis is installed for your user (no admin prompt) and
  appears in the Start menu; it opens in its own Edge or Chrome app window and stops when that window closes.
  The installer is not code-signed, so SmartScreen may ask for "More info" > "Run anyway".
* **Linux (x64, arm64):** download the `.AppImage`, mark it executable (`chmod +x`) and run it. Kulis opens in
  Chrome, Chromium, Edge or Brave app mode and stops when that window closes.

Releases are built by `.github/workflows/release.yml` when a `v*` tag matching `package.json` is pushed
(`setup/package.sh <target>` builds one locally into `dist/`).

## Quickstart

From source, Kulis needs Go (the version in `go/go.mod`) and nothing else: no Node, no other dependencies. Build the
binary and run it from the repository, so it finds the `web/` and `pricing/` folders next to it (a release build
carries them beside the program):

```sh
cd go && go build -o ../kulis ./cmd/kulis && cd ..
./kulis                       # opens Kulis in its own window
./kulis serve                 # server only, prints http://127.0.0.1:4317 (for a browser tab or a remote shell)
./kulis serve --demo          # synthetic data: safe for screenshots and showing people
./kulis status [--json]       # ask a running Kulis server for a one-screen summary
```

On macOS, `bash setup/install-app.sh` builds `~/Applications/Kulis.app` from this checkout (needs Go and the Xcode
command line tools). After that Kulis is a normal app: open it from Spotlight, Launchpad or the Dock, no terminal
needed. The app starts the local server when it opens and stops it when you quit. Run the script again to rebuild it.

On Linux and Windows, or on a Mac without `swiftc`, `./kulis` runs the server and opens a chromeless Chrome, Edge or
Brave window on it. Without one of those it prints the address to open. `./kulis window` does the same and stops the
server when that window closes (this is what the Windows and Linux downloads run).

Commands: `app` (the default), `serve`, `window`, `status` and `uninstall-app`. Options: `--port <n>`,
`--idle-ms <n>`, `--finish-ms <n>`, `--no-notify`, `--demo`, `--show-paths`, `--vault <path>` and `--json`. Run
`./kulis --help` for the exact text.

Tests: `cd go && go test ./...` runs the Go server tests. `npm test` runs the web UI, docs and setup-script tests; it
needs Node 24 and is for development only.

Demo mode loads no adapters and never touches your home directory. All demo projects
(`acme-api`, `moon-cafe`, ...) are fictional.

## Setup: the workflow around Kulis

Kulis watches agent sessions; the `setup/` folder installs the workflow those sessions run. It is a set
of shell scripts kept apart from the dashboard code, and nothing in it runs unless you start it.

```sh
setup/install.sh --dry-run                       # print every command, change nothing
setup/install.sh                                 # skills plugin + team workflow
setup/install.sh --with-memory "$HOME/Brain"     # also the Beyin memory system, into that vault folder
setup/doctor.sh                                  # report what is installed and what is missing
```

| Part | What it is | Installed |
|---|---|---|
| Skills | [batuhan-skills](https://github.com/batuhankiskac/batuhan-skills): orchestrator, team-mode, bug-hunt, model-routing and helpers that delegate to other agents | always |
| Team workflow | the saved workflow behind `team-mode`, linked into `~/.claude/workflows` | always |
| Memory | [Beyin](https://github.com/avenoxai/avenoxbeyin), a third-party Obsidian-based memory system (MIT). Not copied into this repository: the script fetches a pinned release and runs Beyin's own installer | only with `--with-memory` |

What the installer changes: it runs `claude plugin marketplace add` and `claude plugin install`, creates
`~/.claude/workflows/team.js` as a symlink, and with `--with-memory` clones Beyin into
`~/.local/share/kulis-setup` and runs its installer on the vault folder you name. It needs `git` and the
Claude Code CLI; memory also needs `python3`. macOS and Linux only. `npm test` runs the installer
scenarios against fake `claude` and `git` binaries in a throwaway home directory; an install on a clean
machine has not been tested yet.

## Configuration

| Flag | Default | Meaning |
| --- | --- | --- |
| `--port <n>` | `4317` | Port to listen on. The server always binds `127.0.0.1`. |
| `--idle-ms <n>` | `90000` | Quiet time before a session is shown as idle. |
| `--finish-ms <n>` | `300000` | Quiet time before a session counts as finished (and notifies). |
| `--no-notify` | off | Disable native macOS notifications. In-dashboard toasts remain. |
| `--demo` | off | Serve a seeded synthetic scenario instead of reading agent directories. |
| `--show-paths` | off | Show full project paths instead of folder names only. |
| `--vault <path>` | none | Notes vault folder for the Brain view (absolute path or one starting with `~`). Beats `vault.json`; never saved anywhere. Ignored with `--demo`. |
| `vault.json` | none | `~/.config/kulis/vault.json` with the keys `path` (the vault folder) and `hidePrivate` (default `false`); see Notes vault below. |
| `hidden.json` | none | `~/.config/kulis/hidden.json` with `projects` (folder names) and/or `paths` (absolute paths) to hide permanently; read-only. |

`hidden.json` is a manual read-only privacy filter (top-level array is accepted as project names):

```json
{ "projects": ["private-repo"], "paths": ["/absolute/path/to/private-repo"] }
```

Project names match case-insensitively by basename; paths must be absolute and match at a directory boundary.
Matching sessions are dropped before store, stats, search, notifications or archive (a cwd learned after an earlier
ingest purges those in-memory records too). Archived cells and records are scrubbed on load/save (model cells for
days with hidden activity are dropped because they cannot be un-aggregated). Archives hold no paths, so a `paths`
entry also scrubs archived rows/project cells whose project name or key matches the path's final component; use
`projects` for historical rows whose project name differs from that component. Remove an entry to show it again.

### Notes vault (Brain)

The Brain view reads one folder of Markdown notes, chosen by configuration because the server never accepts writes.
Either pass `--vault <path>` or create `~/.config/kulis/vault.json` (read-only, 64 KB at most, bad JSON is ignored):

```json
{ "path": "~/Notes", "hidePrivate": false }
```

| Key | Default | Meaning |
| --- | --- | --- |
| `path` | none | Absolute path of the vault (a leading `~` is expanded). It must be an existing directory. |
| `hidePrivate` | `false` | When `true`, notes marked private (frontmatter `visibility: private`, `private: true`, `kulis: private`, or the tag `private`) are left out completely: no tree entry, graph node, search hit or backlink, and opening one gives 404. Only a count of hidden notes is reported. By default every note is shown. This is a courtesy filter for screen sharing on a local-only app, not a security boundary. |

Only `.md`/`.markdown` notes and `png`/`jpg`/`jpeg`/`gif`/`webp` images are served (no SVG); dot-files and dot-folders
such as `.obsidian` and `.git` are never read; symlinks that leave the vault are refused. Notes over 1 MB and images
over 8 MB are refused, and the index stops at 20,000 files or 12 folder levels (the view says so). With no vault
configured the Brain view shows these instructions.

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

Network features are configured in the same `limits.json` (bundled file, overridden key by key by
`~/.config/kulis/limits.json`): `"live": false` or
`"network": {"live": true, "prices": true, "status": true, "claudeTokenRefresh": true}`. All default to on; see Privacy
for what each fetches and for the environment switches.

`pricing/limits.json` holds plan prices (USD per month) keyed by the plan id the harness records
(`default_claude_max_5x`, Codex `plus`, ...), request caps (`"perMinute": 40` for NVIDIA NIM) and
which local usage counts toward a plan (`"usage": [{"harness": "claude"}]`). Override or extend it in
`~/.config/kulis/limits.json`. How the numbers are made:

* **Claude** has no live local counter. By default Kulis asks the plan-usage endpoint Claude Code's `/usage` uses
  (with your own Claude Code login, see Privacy), at most every 5 minutes. When that is off or fails, it falls back
  to the one official reading Claude Code caches in `~/.claude.json` (refreshed rarely; only that reading and the plan
  tier are kept). Each new reading calibrates "API-equivalent USD per 1%" from the local usage inside its window; the
  windows are then estimated from local usage between readings and labelled `live`, `cached` or `estimated` with the
  age of the reading. A reading whose window holds usage that is not on this disk (another machine,
  cloud sessions, deleted transcripts) is rejected instead of producing a wild number; the view
  then shows local USD only until a reading that this machine's transcripts cover arrives.
* **Codex** writes the official plan windows into every rollout, and Kulis can also ask the usage endpoint the Codex
  CLI uses for `/status`; the newest reading wins.
* **OpenCode Go** is read live from `opencode.ai` with the API key you save for Kulis (next section), as three percentages: 5-hour (starts at first use), weekly (resets Monday 00:00 UTC) and monthly (billing cycle).
  A window whose reset has passed since the last reading is shown as rolled over (0%, estimated). The card appears
  only when there is such a key or local usage with provider `opencode-go` exists; no plan price is shown (the
  reading does not say whether it is Go or Go Plus).
* **Antigravity** keeps no local quota data, so it is listed as "no local limit data".

### OpenCode Go key

Save an OpenCode Go API key for Kulis once per computer. Both commands ask for the key without showing it, and the
key stays in the store of your system. Kulis looks for it again at every poll, so no restart is needed.

* **Windows** (Credential Manager): `cmdkey /generic:Kulis-OpenCodeGo /user:kulis /pass`
* **macOS** (Keychain): `security add-generic-password -U -a kulis -s Kulis-OpenCodeGo -w`
* **Linux**, or to override the above: the environment variable `KULIS_OPENCODE_GO_KEY`

Remove it with `cmdkey /delete:Kulis-OpenCodeGo` or `security delete-generic-password -s Kulis-OpenCodeGo`. Without a
key of its own Kulis falls back to the one omp stores, which works only with omp versions that keep it in plain text.

### Budget config

`~/.config/kulis/budget.json` is optional, read-only and bounded to 64 KB; bad JSON or invalid entries are ignored
with a warning shown in the Budget view. It accepts `dailyUsd`, `weeklyUsd`, `monthlyUsd`, `projects` (folder name ->
USD budget over the last 30 days), `warnPct` (default 80), `critPct` (default 100) and `anomalyFactor` (default 2).
Budgets are compared with API-equivalent spend, never with money billed. Demo mode uses a synthetic budget and reads
no home file.

## Privacy and guarantees

* **Read-only, with one deliberate exception.** Kulis never writes to, locks or modifies anything inside an agent
  directory, except that it may renew an expired Claude Code login and save it back where the CLI keeps it (see
  "Claude login renewal" below; switch it off with `"network": {"claudeTokenRefresh": false}`).
  SQLite databases are opened read-only and only the usage tables are queried, through an explicit allowlist.
  From `~/.claude.json` only the cached plan-usage reading and the plan tier are kept; the rest of
  the file is discarded on read.
* **The dashboard, not the setup scripts.** These guarantees cover Kulis itself (the Go server in `go/` and the UI in `web/`). The
  optional scripts under `setup/` do change the machine, by design, and only when you run them: see
  "Setup: the workflow around Kulis" for the exact list. No dashboard code calls them, and a test keeps it so.
* **One file of its own.** The only file of its own Kulis writes is `~/.config/kulis/history.json` (mode
  0600, atomic rename): daily usage aggregates, record summaries, the limits calibration, the optional budget
  alert tracker, a snapshot of prices for used models, bounded limit-window samples and the compact session
  archive. The archive stores a short hash of the session id, harness, model, project folder name, timestamps,
  token totals and cost figures only — never prompts, titles, paths or credentials. Per day and harness either
  the history or the live scan is used, never both, so nothing is counted twice. Demo mode never reads or writes
  it; delete the file to forget the history.
* **Curtain and the HUD.** Curtain is a client-side display mode: it masks names/text at the browser's rendering
  boundary, disables transcript search and vault notes, masks Today/commits/tests/waste/tools payloads and hides
  local pin notes while on; it does not change what the server reads or stores. The HUD page is served like the rest
  of `web/` from loopback and only the loopback `/api/summary` is polled. Neither feature writes a file or contacts
  the network.
* **The notes vault (Brain).** Only when you configure one (`--vault` or `vault.json`; never in `--demo`). Kulis
  walks that folder read-only and serves Markdown notes and images from it to your own browser on loopback, through
  six dedicated endpoints. Every path is checked after `realpath` to stay inside the vault; dot-files and
  dot-folders, SVG and any other extension, links leaving the vault, notes over 1 MB, images over 8 MB, and anything
  past 20,000 files or 12 levels are never read. Note text goes nowhere else: it is not sent off the machine, not
  written to `history.json`, not part of notifications, logs, `/api/snapshot` or any event-stream payload (the
  `vault` event carries only a revision number). The vault is not passed through the redactor on purpose, because
  that would cut note bodies to 160 characters; responses carry vault-relative paths and the folder name only.
  `hidePrivate` is a courtesy filter for screen sharing, not a security boundary.
* **Setup status.** The Health tab reads `~/.claude/plugins/installed_plugins.json` (only the version of the skills
  plugin is kept, never an install path), checks that the `~/.claude/workflows/team.js` link resolves (its target is
  not read), and looks for `agy`, `omp` and `ffmpeg` by `stat` on each `PATH` entry and the executable bit. Nothing
  is executed and the setup scripts are never run by the dashboard.
* **Pipeline progress.** Step lists come from the transcripts Kulis already reads (task-list tool calls, subagent
  calls). For a saved workflow Kulis also reads the run's `journal.jsonl` (only the event type, phase, label and
  agent id; result payloads are dropped) and the workflow script as plain text to take the phase titles from its
  `meta`; the script is never imported or run. Step and phase text is redacted like all other session text.
* **omp sessions kept elsewhere.** omp started with `--session-dir` leaves a pointer to each transcript in
  `~/.omp/agent/custom-session-files`. Kulis follows a pointer only to a local file with omp's own transcript name, and
  reads only such files in that folder plus the subagent transcripts in the folder named like the pointed one.
* **Credentials are off limits.** Files such as `*.key`, `auth*`, `*oauth*`, `*credential*`,
  `*cache.json`, `whoami*`, `config*` and `.env*`, and any database table that looks like
  auth, credentials, tokens or keys, are refused by a central denylist, and covered by tests. The only exceptions
  are read only for live plan limits and only by name: two exact files, `~/.claude/.credentials.json` (non-macOS) and
  `~/.codex/auth.json`; one fixed macOS Keychain lookup (`security find-generic-password -s "Claude Code-credentials" -w`);
  the OpenCode Go key you saved for Kulis (the entry `Kulis-OpenCodeGo` of the macOS Keychain or the Windows Credential
  Manager, or `KULIS_OPENCODE_GO_KEY`); and, only when there is none, the OpenCode Go API key that omp stores in its own database `~/.omp/agent/agent.db`. That
  database is opened read-only (never through a link) and one fixed query reads only the `data` column of the newest
  enabled `opencode-go` API-key row of `auth_credentials`; only the `key` inside it is kept, and only for the request.
  The omp adapter itself still cannot read that table.
  The Claude login (Keychain item or that one file) is also the only thing Kulis may write back, see below.
* **No telemetry, and exactly these outbound requests.** Kulis never sends usage data, identifiers or anything about
  your sessions anywhere. Every request is a plain HTTPS `GET` (the Claude token renewal is a `POST`) through one package
  (`go/internal/net`) that allows only the hosts below, refuses redirects, times out (10 s, 30 s for the renewal) and
  caps the response size:

  | Host | Credential | When | Why |
  | --- | --- | --- | --- |
  | `api.anthropic.com` | your Claude Code OAuth token (Keychain item `Claude Code-credentials` on macOS, otherwise `~/.claude/.credentials.json`) | at most every 5 minutes, with exponential backoff on errors | live 5-hour and weekly plan usage |
  | `platform.claude.com` | the refresh token of that same Claude Code login, in the `POST` body | only when the stored access token has expired (or expires within 5 minutes); after a failure at most every 30 minutes doubling to 6 hours, and never again with a refresh token that was refused | renew the expired Claude Code login, exactly like the `claude` CLI does |
  | `chatgpt.com` | your Codex login token and account id from `~/.codex/auth.json` | at most every 5 minutes, with exponential backoff | live Codex plan windows |
  | `opencode.ai` | the OpenCode Go key you saved for Kulis, else the one omp stores in `~/.omp/agent/agent.db` (sent only to `opencode.ai`) | at most every 5 minutes, with exponential backoff; never without a stored key | live OpenCode Go 5-hour, weekly and monthly usage (percent only) |
  | `openrouter.ai` | none | at most once a day, and only when a model has no bundled price | public model prices, used only as a fallback and marked `openrouter` |
  | `status.anthropic.com`, `status.openai.com` | none | only while that provider shows a spike of errors, at most every 5 minutes | public status page summary shown next to the errors |
  | `api.github.com` | none | only when `KULIS_RELEASES_URL` is set (the releases API URL of the Kulis repository); once at start, then at most once every 24 hours | latest release tag, shown as a small "Update vX.Y.Z" link in the top bar when it is newer. Nothing is downloaded or installed |

  The tokens are put only into the request header (or, for the renewal, the request body) of the calls above. They
  are never stored by Kulis, never logged and never part of any API payload, notification, error message or
  `history.json`. The Codex login is never refreshed: an expired Codex token is skipped and Kulis falls back to the
  cached or estimated reading. Nothing is sent to OpenRouter or the status pages but the request itself. The
  OpenRouter prices that matched models you actually use are cached in `history.json` (prices only).
* **Claude login renewal.** If you use Claude in the desktop app, the `claude` CLI's own login (the one Kulis reads)
  expires and nobody renews it. With your approval as the default, Kulis does what the CLI would do: when that access
  token has expired (or expires within 5 minutes) and the stored refresh token is still valid, it asks
  `platform.claude.com` for a new token and writes the result back to the same place, the Keychain item
  `Claude Code-credentials` on macOS (through `security -i`, the secret on its standard input) or
  `~/.claude/.credentials.json` elsewhere (atomic rewrite, mode 0600). Exactly like the Claude Code CLI, a Keychain
  payload whose `security -i` line would exceed 4032 characters (that command's line buffer; logins often reach this
  because of the stored MCP sign-ins) is instead passed hex-encoded as a command-line argument of
  `security add-generic-password`, so for the short life of that process it is visible to local process listings. Every other field of the
  stored login is kept as it was. Before the request and again before the write it re-reads the store; if the CLI
  renewed the login meanwhile, Kulis uses that and writes nothing. A refused refresh token is not tried again until
  the stored one changes. If the renewal worked but saving it did not, Kulis keeps the new login in memory for live
  limits, retries the save, and the Health tab says so: the `claude` CLI may then report that you are logged out,
  and `/login` fixes it. Off with `"network": {"claudeTokenRefresh": false}` or `KULIS_CLAUDE_TOKEN_REFRESH=0`; it is
  also off whenever live limits are off and in `--demo`.
* **Off switches.** Everything above is on by default and can be turned off: `"live": false` in
  `~/.config/kulis/limits.json` (live plan limits only); `"network": {"live": false, "prices": false, "status": false}`
  in the same file for each feature separately (the user file wins over the bundled one), plus
  `"network": {"claudeTokenRefresh": false}` for the Claude login renewal; the environment variables
  `KULIS_LIVE_LIMITS=0` (live plan limits, and with them the renewal), `KULIS_CLAUDE_TOKEN_REFRESH=0` (the renewal
  only); `KULIS_NET=0` (master switch: no outbound request and no credential read or write at all); and `--demo`,
  which makes no network calls, reads no credentials and no home directory. The Health tab shows which features are
  on, whether the last live poll worked and the state of the Claude login (never the token itself).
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
adapters (pure parsers)  ->  core (tailer, registry, store, pricing, notifier, stats, redact)
                         ->  server (HTTP + SSE)  ->  web (no framework, ES modules, canvas)
```

All server code is Go, in `go/` (module `kulis`, one package per concern under `go/internal/`). See
[go/CONVENTIONS.md](go/CONVENTIONS.md).

* `go/internal/adapters/<harness>/`: one package per harness. They list and parse; they own no I/O handles or timers.
* `go/internal/harness`: the one table of harnesses: name, colour, the files that may be read, command names.
* `go/internal/safe`: the security boundary. It enforces that table and holds everything the table cannot open: denied
  names, symlink targets, denied database tables and columns.
* `go/internal/tailer`, `registry`, `store`, `stats`, `pricing`, `notifier`: the tailer is the only transcript reader
  (byte-offset tailing, partial-line carry, truncation handling), and the registry turns files into events through the
  adapters. Files are found by a periodic stat-only rescan (`app.scanEvery`), not by file watching.
* `go/internal/server`, `go/internal/app`, `go/internal/redact`: wiring, redaction, SSE protocol v1. See
  [docs/PROTOCOL.md](docs/PROTOCOL.md).
* `go/cmd/kulis`: the command line.
* `web/`: the UI the server serves. `views/score.js` is the live Score canvas; `views/` are the data pages.

## Writing an adapter

Adding a harness takes one small package that implements the `adapters.Adapter` interface
(`go/internal/adapters/adapter.go`), one entry in the harness table, one line in `builtinAdapters` and its row in the
docs. The full contract, event shape and safety rules are in [docs/ADAPTERS.md](docs/ADAPTERS.md).

First the entry in `harness.All` (`go/internal/harness/table.go`). It is the read allowlist too: without it nothing
can be read.

```go
{
	ID: "myagent", Label: "My Agent", Color: "#ff8800", Confidence: "from docs",
	Areas:    []Area{{Dirs: home(".myagent", "sessions"), Accept: jsonl}},
	HomeDirs: []string{".myagent"}, // Kulis never writes there
	Commands: []string{"myagent"},  // "myagent -p ..." in a shell call links the new session as a child
},
```

Then the package, `go/internal/adapters/myagent/myagent.go`. `kit.Base` supplies the name, colour, folders and
`Detect` from the table entry:

```go
// Package myagent: the My Agent adapter (pure parser).
package myagent

import (
	"encoding/json"
	"fmt"
	"math"
	"strings"

	"kulis/internal/adapters"
	"kulis/internal/event"
	"kulis/internal/harness"
	"kulis/internal/kit"
	"kulis/internal/safe"
)

// ID is the adapter id.
const ID = "myagent"

type adapter struct{ kit.Base }

// New returns the adapter.
func New() adapters.Adapter {
	return adapter{kit.NewBase(ID, "found sessions dir", "no ~/.myagent")}
}

func (adapter) Discover(env harness.Env, opts adapters.DiscoverOpts) []adapters.SourceRef {
	return kit.DiscoverRoots(ID, env, opts, func(f safe.WalkedFile) *adapters.SourceRef {
		name := f.Rel[len(f.Rel)-1]
		return &adapters.SourceRef{Kind: "jsonl", SessionHint: strings.TrimSuffix(name, ".jsonl")}
	})
}

func (adapter) Parse(ref adapters.SourceRef, records []adapters.Record, ctx *adapters.ParseCtx) (out []event.Event) {
	fs := ctx.FileState
	kit.EachRecord(fs, records, func(rec adapters.Record) { // a panic is counted, it never leaves the adapter
		var o struct {
			Type, Model, At string
			In, Out         int64
		}
		if json.Unmarshal(rec.Raw, &o) != nil || o.Type != "usage" {
			fs.Unknown++ // counted, never an error
			return
		}
		fs.Recognized++
		ts := safe.ParseDate(o.At)
		if math.IsNaN(ts) {
			ts = ctx.Stamp()
		}
		out = append(out, event.Event{
			Key: fmt.Sprintf("myagent:%s:usage:%d", ref.SessionHint, rec.Offset), Harness: ID,
			SessionID: ref.SessionHint, Ts: ts, Type: "usage", Model: o.Model,
			Tokens: &event.Tokens{In: o.In, Out: o.Out},
		})
	})
	return kit.FallbackMtime(out, fs, ref, ID, ref.SessionHint, ctx.Stamp())
}
```

Last, add `myagent.New()` to `builtinAdapters` in `go/internal/app/scan.go` (same order as the table), a row to the
tables below and in docs/ADAPTERS.md (tests compare them with the table), and a test with a synthetic fixture.

## Supported harnesses

Every adapter states how sure we are. **verified** means the format was checked against real files on a real
machine. **from docs** means it was written from the project's public source or documentation and has not been run
against real data: it should work, but treat it as unproven and please report mismatches (the health panel and
`/api/health` show the same label). The full details are in [docs/ADAPTERS.md](docs/ADAPTERS.md).

| Harness | Confidence | Reads | Tokens | Model | Parent tree |
| --- | --- | --- | --- | --- | --- |
| Claude Code (`claude`) | verified | `~/.claude/projects`, `~/.claude/sessions` | yes | yes | subagents |
| oh-my-pi (`omp`) | verified | `~/.omp/agent/sessions`, `--session-dir` folders (through `~/.omp/agent/custom-session-files`), `agent.db` usage tables | yes | yes | inferred from nesting |
| Codex (`codex`) | verified | `~/.codex/sessions` | yes | yes | yes (`parent_thread_id`) |
| Antigravity (`agy`) | verified (structure); field meaning inferred | `~/.gemini/antigravity/conversations/*.db` | yes (inferred) | yes | inferred |
| Gemini CLI (`gemini`) | partly verified (envelope real, token fields from docs) | `~/.gemini/tmp/*/chats` | yes (docs) | yes (docs) | subagent files |
| Mistral Vibe (`vibe`) | verified | `~/.vibe/logs/session` | only if `meta.json` has stats | yes | yes |
| pi (`pi`) | from docs | `~/.pi/agent/sessions` | yes | yes | forks |
| Qwen Code (`qwen`) | from docs | `~/.qwen/projects/*/chats` | yes | yes | yes |
| Copilot CLI (`copilot`) | from docs | `~/.copilot/session-state` | output live, full at exit | yes | no |
| Factory Droid (`droid`) | from docs | `~/.factory/sessions` | per-session totals | latest only | yes |
| Amp (`amp`) | from docs | `~/.local/share/amp/threads` | yes | yes | no |
| OpenCode (`opencode`) | from docs | `~/.local/share/opencode/opencode.db` | yes | yes | yes |
| Kilo Code (`kilo`) | from docs | `~/.local/share/kilo/kilo.db`, legacy task files | yes | yes (v7) | yes (v7) |
| Goose (`goose`) | from docs | `~/.local/share/goose/sessions/sessions.db` | yes | yes | sub-agents |
| Cline (`cline`) | from docs | VS Code `globalStorage/saoudrizwan.claude-dev`, `~/.cline/data/sessions` | yes | partly | SDK only |
| Roo Code (`roo`) | from docs | VS Code `globalStorage/rooveterinaryinc.roo-cline` | yes | no | yes |

Not supported, because there is nothing honest to read: **Aider** (history lives in each project folder, no central
location), **Cursor CLI/agent** (opaque per-chat sqlite blobs, no token or model data), **Continue** (sessions carry
no tokens; `dev_data` events have no session id), **Kiro** (no token data, several incompatible storage generations),
**Crush** (one database per project at an arbitrary path outside any allowlisted root).

## Status and non-goals

Kulis v0.1. Several adapters are "from docs" and wait for a real machine to confirm them (see the table above and the TODO in
[docs/ADAPTERS.md](docs/ADAPTERS.md)). Out of scope: controlling agents, remote or multi-machine access, authentication,
a database of its own (the local history file holds compact aggregates, summaries and numeric state only), storing
login tokens of its own, refreshing any login other than the expired Claude Code one described under Privacy, and any
network use beyond the hosts listed there.

## License

[MIT](LICENSE)
