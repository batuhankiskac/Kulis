# Porting checklist: Node module -> Go

Status: **done** (ported, tested), **partial** (what is missing is said), **todo**, **n/a** (not needed in Go).
Conventions: see `CONVENTIONS.md`. Parity harness: `go/parity/` (see README there).

| Node module | lines | Go package | status |
|---|---|---|---|
| `bin/kulis.js` | 291 | `cmd/kulis` | done (same commands, flags, help text and exit codes; `install-app` reports not available in the Go build) |
| `src/adapters/agy.js` | 265 | | todo |
| `src/adapters/amp.js` | 89 | | todo |
| `src/adapters/claude.js` | 445 | `internal/adapters/claude` | done (Discover incl. nested subagents + workflow journals, LiveHints, Parse with estimates/plans/spawns/tool results; golden parity 72 cases, fs tests, fuzz diff vs Node 0 differences; Date.parse only for ISO/RFC3339 forms, not V8's legacy forms) |
| `src/adapters/cline.js` | 164 | | todo |
| `src/adapters/codex.js` | 389 | `internal/adapters/codex` | done (Discover, Parse incl. rate_limits/limits, apply_patch files, mtime fallback, CodexUserText; golden parity 34 cases, fuzz diff 0 differences) |
| `src/adapters/copilot.js` | 133 | | todo |
| `src/adapters/droid.js` | 108 | | todo |
| `src/adapters/gemini.js` | 168 | | todo |
| `src/adapters/goose.js` | 145 | | todo |
| `src/adapters/index.js` | 22 | `internal/app/sources.go` | partial (claude, omp, codex; the other adapters are added as they are ported) |
| `src/adapters/kilo.js` | 26 | | todo |
| `src/adapters/kit.js` | 480 | `internal/kit` | done (DetectRoots/DiscoverRoots, ToolSig/ErrorSig, FilesFromToolInput/ParseApplyPatchFiles, NormalizePlan/ParseWorkflowMeta, URIToPath, NameMap; golden helper calls 0 mismatches; win32 path normalisation is approximate) |
| `src/adapters/omp.js` | 489 | `internal/adapters/omp` | done (Discover, PendingStarts (statx/birthtime cwd), Parse, agent.db via modernc.org/sqlite SQLitePaths/SQLiteRead; golden 43 cases, fs + db tests, fuzz diff 0; errorStatus beyond ±2^53 is dropped (int field)) |
| `src/adapters/opencode.js` | 237 | | todo |
| `src/adapters/pi.js` | 90 | | todo |
| `src/adapters/qwen.js` | 124 | | todo |
| `src/adapters/roo.js` | 7 | | todo |
| `src/adapters/safe.js` | 930 | `internal/safe` | done (path deny/allow + symlink re-check, guard ids, write guards, sqlite guards on database/sql, Clip, ToMs/ParseDate, WalkFiles, SpawnedHarnesses, BirthtimeMs per OS; tests: safe, safe-network-guards path parts, golden helper calls) |
| `src/adapters/vibe.js` | 320 | | todo |
| `src/app.js` | 1481 | `internal/app` | partial (ingest, cost/cache bookkeeping, session views, totals, health, snapshot, stats, summary, session detail, models, activity, projects, pricing, context, ticks, pending starts, demo, history; limits, insights, search and the analytics routes are wired in stage 2) |
| `src/core/budget.js` | 500 | `internal/budget` | done (LoadConfig/NormalizeConfig/Evaluate/NewAlerts; tests: budget, budget-projection; cross-checked against Node output in two time zones) |
| `src/core/claude-auth.js` | 344 | | todo |
| `src/core/config.js` | 101 | `internal/config` | done (ReadVaultConfig; tests: config + R67-01 hidePrivate/BOM cases) |
| `src/core/context.js` | 100 | `internal/ctxwin` | done (Load = loadContext+createContextTable, Lookup, Describe; tests + JS parity windows) |
| `src/core/credentials.js` | 514 | | todo |
| `src/core/day-feed.js` | 408 | `internal/dayfeed` | done |
| `src/core/demo.js` | 5 | `internal/demo` | n/a (re-export of src/demo.js) |
| `src/core/extras.js` | 280 | | todo |
| `src/core/hidden.js` | 545 | `internal/hidden` | done (LoadConfig/NormalizeConfig/NewFilter/FilterArchivedStats/FilterSessionArchive; tests: hidden) |
| `src/core/history.js` | 224 | `internal/history` | done |
| `src/core/hotspots.js` | 110 | `internal/hotspots` | done (Build(Options); FilesOf/Conflicts typed from insights; tests: hotspots) |
| `src/core/insights.js` | 536 | `internal/insights` | done (Alert returns bool: false = withheld (JS null); NaN `at` = Now(); randomized 3000-event parity vs Node incl. alerts and replay; tests: insights, insights cases of session-card, brain-links, bughunt-r1/r5, demo-features) |
| `src/core/limit-history.js` | 206 | `internal/limithistory` | done (tests: limit-history) |
| `src/core/limits.js` | 934 | | todo |
| `src/core/live-limits.js` | 256 | | todo |
| `src/core/liveness.js` | 116 | `internal/store` (liveness.go, pid_unix.go, pid_windows.go) | done (Config zero field = default; Windows pid probe via OpenProcess+GetExitCodeProcess) |
| `src/core/net.js` | 135 | | todo |
| `src/core/notifier.js` | 266 | `internal/notifier` | done (Notify zero value = native off; Transition stamps use NaN = absent; tests: notifier, notifier-alert, notifier-platforms) |
| `src/core/perf.js` | 189 | `internal/perf` | done (SanitizeError ported in sanitize.go with tests; rest of perf.go by the core porter) |
| `src/core/planning.js` | 192 | `internal/planning` | done (PlanWindow/MedianSessionUsd/NewLimitAlerts, JSNumber/JSRound helpers; tests: planning, limit-alerts) |
| `src/core/price-watch.js` | 127 | `internal/pricewatch` | done (typed Row input; tests: price-watch) |
| `src/core/pricing.js` | 243 | `internal/pricing` | done (Load, MatchModel, BillingOf, PriceUsage, NewPricer: Price/Rates/UnpricedModels, GlobToRegExp, CompileMatcher, ModelsView; tests + JS parity over the bundled table, testdata_gen.mjs) |
| `src/core/project.js` | 255 | `internal/project` | done (non-blocking O_NOFOLLOW reads on unix; ResolveBranch/ReadReflog return (string, ok); tests: project, resolver cases of repo-commits, R78-R80; the project-git/project-reflog guard cases belong to internal/safe) |
| `src/core/redact.js` | 504 | `internal/redact` | done (all of it, UTF-16 exact; ported tests + 20k-case JS corpus, testdata/gen_corpus.mjs) |
| `src/core/registry.js` | 549 | `internal/registry` | done (needs its own Go tests; covered by the API parity harness) |
| `src/core/repo-commits.js` | 327 | `internal/repocommits` | done (typed ProjectIn/SessionIn inputs, NaN = absent; tests: repo-commits) |
| `src/core/search.js` | 245 | `internal/search` (+ `internal/nfc`, stdlib-only Unicode NFC) | done (UTF-16 ranges, length-preserving fold incl. final sigma; randomized parity vs Node; tests: search, search cases of bughunt-r2/r5/r25) |
| `src/core/session-archive.js` | 225 | `internal/sessionarchive` | done (typed Input for upsert, TokenTotal helper; tests: session-archive) |
| `src/core/session-facts.js` | 74 | `internal/sessionfacts` | done (VaultRel "" = null; Descendants takes a children func; tests: session-card session-facts cases) |
| `src/core/session-usage.js` | 98 | `internal/sessusage` | done (adds Forget for forgotten sessions) |
| `src/core/setup-status.js` | 150 | `internal/setupstatus` | done (ReadSetup/DemoSetup, injectable FS, never execs; tests: setup-status, R65-01, R80-02, health-setup demo) |
| `src/core/stats.js` | 1200 | `internal/stats` | done (all views + archive; JS cross-check in `internal/stats/testdata`, regenerate with `node go/internal/stats/testdata/gen.mjs`; localeCompare exact for ASCII only) |
| `src/core/store.js` | 1212 | `internal/store` (store.go, types.go, ordered.go) | done (tests: store, attention, liveness, store-perf, store-tool-error, progress-store + store cases of bughunt r1/r2/r3/r5/r25, review-fixes, review-round2, open-findings; HTML-error perf test skips while perf.SanitizeError is a stub) |
| `src/core/tailer.js` | 181 | `internal/tailer` | done (batched delivery of raw JSON lines; bounded line and chunk sizes) |
| `src/core/test-health.js` | 706 | `internal/testhealth` | done |
| `src/core/tool-health.js` | 340 | `internal/toolhealth` | done |
| `src/core/trends.js` | 304 | `internal/trends` | done (Build; tests: trends + stats-daily trends case over internal/stats; cross-checked against Node output) |
| `src/core/types.js` | 15 | `internal/event` | done |
| `src/core/update-check.js` | 78 | | todo |
| `src/core/vault-demo.js` | 90 | | todo |
| `src/core/vault-routes.js` | 89 | | todo |
| `src/core/vault-search.js` | 131 | | todo |
| `src/core/vault-watch.js` | 147 | | todo |
| `src/core/vault.js` | 1069 | | todo |
| `src/core/waiting.js` | 187 | `internal/waiting` | done |
| `src/core/waste.js` | 407 | `internal/waste` | done |
| `src/core/watcher.js` | 149 | `internal/watcher` | done (periodic rescan every 1.5 s instead of fs.watch: the registry's discovery is stat-only) |
| `src/core/workflow-runs.js` | 644 | `internal/workflowruns` | done |
| `src/demo.js` | 740 | `internal/demo` | done (byte-for-byte parity with JS via testdata/gen.mjs: history, 260 live steps, hints, limits, status, prices, projectOf, reflog; store/insights/app-level demo tests wait for those packages) |
| `src/desktop.js` | 213 | `internal/desktop` | done (needs Go tests) |
| `src/server.js` | 329 | `internal/server` | done (routes, host/origin guards, static files, SSE with coalesced patches and slow-client drop) |
