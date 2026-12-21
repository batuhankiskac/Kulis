# Porting checklist: Node module -> Go

Status: **done** (ported, tested), **partial** (what is missing is said), **todo**, **n/a** (not needed in Go).
Conventions: see `CONVENTIONS.md`. Parity harness: `go/parity/` (see README there).

| Node module | lines | Go package | status |
|---|---|---|---|
| `bin/kulis.js` | 291 | `cmd/kulis` | done (same commands, flags, help text and exit codes; `install-app` reports not available in the Go build) |
| `src/adapters/agy.js` | 265 | `internal/adapters/agy` | done (Discover (conversations + brain, newest per uuid), mtime Parse, SQLitePaths/SQLiteRead with a bounded protobuf decoder and WHATWG UTF-8 text; Cursor type marshals to the JS {step,n,parent}; tests: adapters-more agy, R5-02, R66-01, AC1; golden 12 parse + 6 recorded sqlite reads, Node fuzz 1500 reads 0 differences) |
| `src/adapters/amp.js` | 89 | `internal/adapters/amp` | done (Discover, Parse with first-seen time R68-02; tests: adapters-more amp + corrupt doc, R68-02, D1; golden parity 615 cases incl. mutated threads, 0 differences) |
| `src/adapters/claude.js` | 445 | `internal/adapters/claude` | done (Discover incl. nested subagents + workflow journals, LiveHints, Parse with estimates/plans/spawns/tool results; golden parity 72 cases, fs tests, fuzz diff vs Node 0 differences; Date.parse only for ISO/RFC3339 forms, not V8's legacy forms) |
| `src/adapters/cline.js` | 164 | `internal/adapters/cline` | done (ParseTask/DiscoverTasks/NewTaskAdapter shared with roo/kilo, Basename = path.basename; tests: adapters-more cline, D1, D5, R92-02; golden parity 1523 cases, 0 differences) |
| `src/adapters/codex.js` | 389 | `internal/adapters/codex` | done (Discover, Parse incl. rate_limits/limits, apply_patch files, mtime fallback, CodexUserText; golden parity 34 cases, fuzz diff 0 differences) |
| `src/adapters/copilot.js` | 133 | `internal/adapters/copilot` | done (Discover, Parse incl. shutdown remainder accounting and Object.entries key order; tests: adapters-more copilot, D2, R74-02; golden 10 cases, Node fuzz 0 differences) |
| `src/adapters/droid.js` | 108 | `internal/adapters/droid` | done (jsonl + settings.json; tests: adapters-more droid, R7-07, D1; golden parity 920 cases, 0 differences) |
| `src/adapters/gemini.js` | 168 | `internal/adapters/gemini` | done (Discover incl. subagent parent dirs, Parse of JSONL envelope/$set/legacy json; tests: adapters-more gemini, R75-02, Windows cwd; golden 12 cases, Node fuzz 0 differences) |
| `src/adapters/goose.js` | 145 | `internal/adapters/goose` | done (SQLitePaths/SQLiteRead, UtcMs, compound cursor via opencode.ReadPaged, ledger rowid cursor; blob cursor values kept as JSBytes (JSON like a Uint8Array); tests: adapters-more goose, D4, bughunt-r3 paging, R5-05; golden parity 158 sqlite scripts replayed in modernc, 0 differences; times via kit.ToMs, ISO forms only: V8 legacy Date.parse strings such as "-1" + Z are not read) |
| `src/adapters/index.js` | 22 | `internal/app/sources.go` | done (all 16 adapters, in Node's order) |
| `src/adapters/kilo.js` | 26 | `internal/adapters/kilo` | done (opencode.Adapter embedded, Parse = cline.ParseTask; tests: adapters-more kilo, detect; golden parity 910 parse + 162 sqlite cases, 0 differences) |
| `src/adapters/kit.js` | 480 | `internal/kit` | done (DetectRoots/DiscoverRoots, ToolSig/ErrorSig, FilesFromToolInput/ParseApplyPatchFiles, NormalizePlan/ParseWorkflowMeta, URIToPath, NameMap; golden helper calls 0 mismatches; win32 path normalisation is approximate) |
| `src/adapters/omp.js` | 489 | `internal/adapters/omp` | done (Discover, PendingStarts (statx/birthtime cwd), Parse, agent.db via modernc.org/sqlite SQLitePaths/SQLiteRead; golden 43 cases, fs + db tests, fuzz diff 0; errorStatus beyond ±2^53 is dropped (int field)) |
| `src/adapters/opencode.js` | 237 | `internal/adapters/opencode` | done (NewAdapter(Config) = createOpenCodeAdapter, ReadPaged (compound cursor, `+"col"` select so DATETIME text stays text), v1/v2 schemas; tests: adapters-more v1/v2, D4, R60-01, bughunt-r3 paging incl. recent same-tick; golden parity 162 sqlite scripts, 0 differences; times via kit.ToMs, ISO forms only, not V8 legacy Date.parse forms) |
| `src/adapters/pi.js` | 90 | `internal/adapters/pi` | done (record translation by appending JSON members, then omp.Parse; fork keys/copiedFrom; tests: adapters-more pi, R27-04/R30-03, R31-02; golden 13 cases, Node fuzz 0 differences; fork header time via safe.ParseDate, so V8-only Date.parse forms such as a bare year give no fork time) |
| `src/adapters/qwen.js` | 124 | `internal/adapters/qwen` | done (Discover, Parse; tests: adapters-more qwen; golden 7 cases, Node fuzz 0 differences) |
| `src/adapters/roo.js` | 7 | `internal/adapters/roo` | done (cline.NewTaskAdapter; tests: adapters-more roo history_item; golden parity 911 cases, 0 differences) |
| `src/adapters/safe.js` | 930 | `internal/safe` | done (path deny/allow + symlink re-check, guard ids, write guards, sqlite guards on database/sql, Clip, ToMs/ParseDate, WalkFiles, SpawnedHarnesses, BirthtimeMs per OS; tests: safe, safe-network-guards path parts, golden helper calls) |
| `src/adapters/vibe.js` | 320 | `internal/adapters/vibe` (+ test helpers `vibe/vibetest`) | done (old per-session layout + unified layout (ref.layout -> SourceRef.Extra["layout"]); tests: adapters-more vibe x2, D1, D3, F1, R39-02, R40-03, R41-01, R67-04, AC1; golden 25 cases, Node fuzz + discover diff 0 differences) |
| `src/app.js` | 1481 | `internal/app` | done (every route and SSE event; limits ledger, limit history/alerts, live limits, Claude token refresh, OpenRouter prices, provider status and update check behind the same switches; Node-only test seams such as fetchImpl/execFileImpl are not ported, Go tests use NoNetwork) |
| `src/core/budget.js` | 500 | `internal/budget` | done (LoadConfig/NormalizeConfig/Evaluate/NewAlerts; tests: budget, budget-projection; cross-checked against Node output in two time zones) |
| `src/core/claude-auth.js` | 344 | `internal/claudeauth` | done (New/GetToken single-flight/Status, ParseTokenResponse, MergeCredentials on the order-preserving credentials.Doc; tests: claude-auth (fake Keychain via Exec/Spawn + real net.FetchJSON), R5-03a/b, R6-04, R7-05, R13-03, R26-02, R27-03, R90-03, R91-03; Status reflects the last finished GetToken, not one in flight) |
| `src/core/config.js` | 101 | `internal/config` | done (ReadVaultConfig; tests: config + R67-01 hidePrivate/BOM cases) |
| `src/core/context.js` | 100 | `internal/ctxwin` | done (Load = loadContext+createContextTable, Lookup, Describe; tests + JS parity windows) |
| `src/core/credentials.js` | 514 | `internal/credentials` | done (ReadClaudeCredentials/ReadClaudeToken/ReadCodexToken/ReadOpencodeGoKey (modernc sqlite, read-only URI), JwtExpMs, ClaudeOauthFields, Keychain write via `security -i`/argv, atomic file write + in-place fallback, Store with Read/Write/CanWrite/FitsWrite; tests: credentials, opencode-go reader, R26-03, R56-03, R56-04, write guards) |
| `src/core/day-feed.js` | 408 | `internal/dayfeed` | done |
| `src/core/demo.js` | 5 | `internal/demo` | n/a (re-export of src/demo.js) |
| `src/core/extras.js` | 280 | `internal/extras` | done (NewOpenRouterPrices Refresh/Lookup/ExportCache/Status, NewProviderStatus MaybeFetch/Get; tests: extras, R5-01, R12-07, R29-01, R47-01/02, R48-01, R85-01; a persisted cache over 200 entries is cut in map order, not insertion order) |
| `src/core/hidden.js` | 545 | `internal/hidden` | done (LoadConfig/NormalizeConfig/NewFilter/FilterArchivedStats/FilterSessionArchive; tests: hidden) |
| `src/core/history.js` | 224 | `internal/history` | done |
| `src/core/hotspots.js` | 110 | `internal/hotspots` | done (Build(Options); FilesOf/Conflicts typed from insights; tests: hotspots) |
| `src/core/insights.js` | 536 | `internal/insights` | done (Alert returns bool: false = withheld (JS null); NaN `at` = Now(); randomized 3000-event parity vs Node incl. alerts and replay; tests: insights, insights cases of session-card, brain-links, bughunt-r1/r5, demo-features) |
| `src/core/limit-history.js` | 206 | `internal/limithistory` | done (tests: limit-history) |
| `src/core/limits.js` | 934 | `internal/limits` | done (LoadConfig, ResolveNetworkSwitches, ResolveClaudeTokenRefresh, New/AddUsage/Observe/IngestLive/MarkReady/Compute/ExportState, ParseClaudeAccount, NewClaudeAccountReader, SummarizeLimits, LimitsChangeKey; tests: limits, limits-live, opencode-go limits, C4, R5-04, R9-07, R10-06, R25-01/02, R64-01, R67-01, R86-01) |
| `src/core/live-limits.js` | 256 | `internal/livelimits` | done (New/Poll/PollAll/Status, ParseClaudeUsage/ParseCodexUsage/ParseOpencodeGoUsage; tests: live-limits, opencode-go poller, R12-07, R13-10, R55-01; Claude seven_day_* windows are ordered by name (Go maps carry no key order); Date.parse only for ISO/RFC 1123 forms) |
| `src/core/liveness.js` | 116 | `internal/store` (liveness.go, pid_unix.go, pid_windows.go) | done (Config zero field = default; Windows pid probe via OpenProcess+GetExitCodeProcess) |
| `src/core/net.js` | 135 | `internal/net` | done (Hosts, FetchJSON with Doer injection, New/Client.Fetch with the KULIS_NET off switch; tests: net, opencode-go host checks) |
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
| `src/core/update-check.js` | 78 | `internal/updatecheck` | done (ParseSemver, CompareSemver, New/MaybeFetch/Get; tests: update-check non-app parts) |
| `src/core/vault-demo.js` | 90 | `internal/vault` | done (DemoVaultFS, DemoVaultRoot; demo index/status/notes/search identical to Node in golden tests) |
| `src/core/vault-routes.js` | 89 | `internal/vault` | done (Routes -> server.RawResponse map; statuses, headers and bodies equal to Node for 32 golden requests) |
| `src/core/vault-search.js` | 131 | `internal/vault` | done (FoldText, ParseQuery, RangesIn, MakeSnippet, SearchNotes, ClipUnits; golden parity; final-sigma/case-ignorable sets approximate) |
| `src/core/vault-watch.js` | 147 | `internal/vault` | done, by design different: polls (one fingerprint per folder) instead of fs.watch, so no per-path invalidation (always a rescan) and no root re-attach logic (a swapped root is just a change) |
| `src/core/vault.js` | 1069 | `internal/vault` | done (New/SafeResolve/Index/Status/Note/Search/Locate/File/PrivacyView/Invalidate, ParseFrontmatter, ExtractLinks, BuildCatalog/ResolveLink; NFC/NFD/NFKC from embedded Unicode tables; 94 frontmatter + link/resolve golden cases equal to Node; tree folder order approximates ICU localeCompare) |
| `src/core/waiting.js` | 187 | `internal/waiting` | done |
| `src/core/waste.js` | 407 | `internal/waste` | done |
| `src/core/watcher.js` | 149 | `internal/watcher` | done (periodic rescan every 1.5 s instead of fs.watch: the registry's discovery is stat-only) |
| `src/core/workflow-runs.js` | 644 | `internal/workflowruns` | done |
| `src/demo.js` | 740 | `internal/demo` | done (byte-for-byte parity with JS via testdata/gen.mjs: history, 260 live steps, hints, limits, status, prices, projectOf, reflog; store/insights/app-level demo tests wait for those packages) |
| `src/desktop.js` | 213 | `internal/desktop` | done (needs Go tests) |
| `src/server.js` | 329 | `internal/server` | done (routes, host/origin guards, static files, SSE with coalesced patches and slow-client drop) |

## Parity and memory

API parity (`node parity/compare.mjs ./kulis-go`): Node and Go are started against copies of the same synthetic
home (`parity/genhome.mjs`: Claude Code, Codex and omp data) and 52 endpoints are diffed after normalizing volatile
fields. Result: 52/52 identical, all 16 adapters registered. The synthetic home has no data for the other 13
adapters; those are checked by golden files generated from the Node adapters (`internal/adapters/*/testdata`,
`internal/adapters/adaptertest/testdata`), with 0 differences. CI runs the `--core` gate on ubuntu.

Memory (`node parity/memprobe.mjs`, Linux, synthetic home of 680 sessions / 803 with subagents, 3.6 GB of
transcripts, network off):

| server | initial scan | peak RSS | RSS at ready | steady RSS |
|---|---|---|---|---|
| Node | 23.4 s | 361 MB | 357 MB | 360 MB |
| Go (GOGC 50, the default here) | 31.6 s | 162 MB | 132 MB | 140 MB |
| Go with GOGC=100 | 28.2 s | 219 MB | 161 MB | 166 MB |

Go streams each transcript line by line (bounded chunk and batch buffers, reused across reads) and keeps only the
per-session summaries; the live heap after the initial scan is about 74 MB. `KULIS_CPUPROFILE=<file>` and
`KULIS_HEAPPROFILE=<file>` write profiles of the start-up for performance work.
