# Bug Hunt Ledger

Earlier rounds (r1-r4, commits 358b2c7 and 3bce64d) fixed 51+ bugs; their regression tests are
test/bughunt-r1-*.test.js .. test/bughunt-r4-*.test.js. Do not re-report anything those tests cover.

Environment note: test/repo-guard AC16, demo AC14, demo-perf AC19 fail only when the OS username is
"root" (a 4-letter name that appears in ordinary text). Not a bug.

## Targets (round 5)
| rank | unit | why | categories |
|---|---|---|---|
| 1 | src/core/credentials.js, src/core/claude-auth.js | auth tokens, file writes, never reviewed | SEC, ERR |
| 2 | src/core/limits.js, live-limits.js, planning.js | time windows, large, boundary | BND, STATE |
| 3 | src/server.js, src/app.js | HTTP boundary, highest churn | SEC, CONTRACT |
| 4 | src/core/registry.js, project.js, extras.js, perf.js | complex, untouched by r1-r4 | STATE, BND |
| 5 | src/adapters/kit.js, omp.js, agy.js, gemini.js, cline.js, goose.js | parsing external files | ERR, BND |
| 6 | web/views/*, web/lib/*, web/stage.js (innerHTML sinks) | rendering agent-controlled text | SEC |

## Findings
| id | file:line | cat | defect (one line) | trigger -> wrong result | status | test / fix ref |
|---|---|---|---|---|---|---|
| R5-01 | src/core/extras.js:194 | STATE | price cache loaded with a future/negative fetchedAt exports fetchedAt null | clock skew -> next restart drops every cached OpenRouter price | fixed | test/bughunt-r5-core.test.js |
| R5-02 | src/adapters/agy.js:125 | BND | steps cursor defaults to 0, but steps.idx (rowid) can be 0 | idx 0 response in flight on first scan -> its usage is never read | fixed | test/bughunt-r5-adapters.test.js |
| R5-03 | src/core/claude-auth.js:118 | ERR/SEC | a Keychain read failure falls back to an old credentials file and is taken as "CLI refreshed" | macOS Keychain blip during refresh -> rotated refresh token dropped, user logged out (critical) | fixed | test/bughunt-r5-core.test.js R5-03a/b |
| R5-04 | src/core/limits.js:478 | STATE | live polling adds a calibration sample every 5 min, evicting all earlier windows | 1 h of live polls -> 12 correlated samples of one window, history gone | fixed | test/bughunt-r5-core.test.js |
| R5-05 | src/adapters/goose.js:127, safe.js toMs | BND | naive SQLite datetime text parsed as local time | non-UTC machine -> ledger usage shifted by the UTC offset | fixed (class) | test/bughunt-r5-adapters.test.js |
| R5-06 | src/core/extras.js:208 | SEC | status text clipped before redaction | rejected: public status page text, no secret reachable |
| R5-07 | src/core/perf.js:183 | BND | histValid accepts bins 24..63 that histQuantile ignores | rejected: only from a hand-corrupted archive, ignoring is safe |
| R5-08 | src/server.js serveStatic | CONTRACT | `/%2fa.js` and `//host/a.js` serve a web/ file | rejected: stays inside web/, harmless |
| R5-09 | src/core/limits.js:679 | BND | codex usedPct outside 0..100 not clamped for rollout readings | rejected: not shown reachable from real rollouts |
| R6-01 | setup/install.sh:75 | ERR | `ln -sf` replaces a user's own ~/.claude/workflows/team.js | existing custom team.js -> silently overwritten, "Done" (data loss) | fixed | setup/test.sh check |
| R6-02 | src/core/tailer.js:50 | CONC | same-inode rewrite that regrew past the old offset read as an append | transcript rewritten in place -> first records lost | fixed (32-byte tail fingerprint) | test/bughunt-r5-core.test.js |
| R6-03 | src/core/insights.js:223 | STATE | conflict alert key uses a fixed 10-min clock bucket | conflict straddling a boundary -> two alerts a minute apart | fixed (window from last alert) | test/bughunt-r5-core.test.js |
| R6-04 | src/core/claude-auth.js:121 | STATE/ERR | R5-03 fix expired after 1 h | Keychain locked > 1 h with an unpersisted login -> stale file wins, rotated token lost (critical) | fixed (file never replaces a Keychain mem login) | test/bughunt-r5-core.test.js |
| R6-05 | web/stage.js:696 | RES | fxQueue/particles fill while the stage is stopped (default Score view) | tab on Score for days -> unbounded queue, burst of stale sheets on return | fixed | test/bughunt-r6-web.test.js |
| R6-06 | web/app.js:262 | STATE | hello snapshot keeps prevCost/samples | SSE reconnect -> outage growth counted as one burn sample (spike) | fixed | test/bughunt-r6-web.test.js |
| R6-07 | web/app.js:150 | STATE | EventSource CLOSED after an HTTP error never retries | server restart answering non-200 -> "reconnecting" forever | fixed | test/bughunt-r6-web.test.js |
| R6-08 | src/core/search.js:77 | BND | snippet clipped mid surrogate pair | emoji at char 400 -> lone surrogate in API payload | fixed | test/bughunt-r5-core.test.js |
| R6-09 | src/core/store.js:126 | RES | sessions/meta/usages never evicted in a long-running process | weeks of uptime -> memory grows with every message | deferred: eviction changes stats inputs (usageRecords), needs a design decision |
| R6-10 | src/core/store.js:213 | RES | parked children of a never-seen parent stay forever | rejected: bounded by session count, see R6-09 |
| R6-11 | src/core/search.js:23 | BND | Greek final sigma folds differently in query vs text | rejected: cosmetic, whole-word queries match |
| R6-12 | src/core/credentials.js:189 | ERR | Keychain account from $USER only | rejected: CLI account derivation not verified |
| R6-13 | codex.js/vibe.js/opencode.js | BND | fork replay / dual usage sources / NULL session_id | rejected: not shown in real data |

| R7-01 | src/core/history.js:96 | ERR | `!movedTo` true after an ENOENT ('') | corrupt file vanished before first save -> every later save moves Kulis's own good file to .bad-* | fixed | test/bughunt-r5-core.test.js |
| R7-02 | src/core/history.js:96 | CONC | unusable verdict from load never re-checked at save | two instances on one corrupt file -> second moves the first's good file aside | fixed (re-check at save) | test/bughunt-r5-core.test.js |
| R7-03 | pricing/pricing.json:76 | CONTRACT | unanchored `/claude-(fable|mythos)-5-2/` | claude-fable-5-2026xxxx priced as 5.2: input -20%, cache read 5x too low | fixed (class: (?!\d) on 5-2/5-5) | test/bughunt-r5-core.test.js |
| R7-04 | src/core/stats.js:295 | CONTRACT | windows and by.* rows show $0 for unpriced-only usage | unknown model -> "API-equiv. $0.00", README says never $0 | fixed (priced count, archive field 12, null + partial; web shows unpriced) | test/bughunt-r5-core.test.js |
| R7-05 | src/core/claude-auth.js:124 | STATE | R6-04 rule ignored every file answer while mem existed | Keychain locked, user logs in again (file) -> null until restart | fixed (a file login that expires later than the Keychain's/mem's is newer) | test/bughunt-r5-core.test.js |
| R7-06 | web/stage.js:1160 | RES | start() in a hidden tab sets running | background tab with Stage view -> fxQueue grows (R6-05 again) | fixed | test/bughunt-r6-web.test.js |
| R7-07 | src/adapters/droid.js:85 | BND | injected-wrapper check on the joined text of all blocks | reminder block before the prompt block -> user message dropped | fixed | test/bughunt-r5-adapters.test.js |
| R7-08 | src/adapters/claude.js:393, codex.js:355 | BND | same class as R7-07 | IDE `<ide_opened_file>` block / Codex image wrapper before the prompt -> prompt dropped | fixed | test/bughunt-r5-adapters.test.js |
| R7-09 | src/core/vault.js:362 | BND | heading regex strips a trailing # with no space | `# C#` titled "C" | fixed | test/bughunt-r5-core.test.js |
| R7-10 | src/core/stats.js:93 | BND | tz offset fixed at start | rejected: DST shift until restart, low impact |
| R7-11 | src/core/vault-watch.js:49 | STATE | debounce has no max wait; watcher error not restarted | rejected: not reproduced |
| R8-01 | web/lib/drawer.js:15 | CONTRACT | costOf turns unpriced into 0 | unpriced session -> drawer "$0.00 spent", cost tree $0.00 | fixed (null, partial "+") | test/bughunt-r6-web.test.js |
| R8-02 | src/core/store.js:632 | STATE | a replayed older end_turn passes ts >= stopTs | stop at T, user reply at T+100, replay of T -> "your turn" again | fixed (moveTs) | test/bughunt-r5-core.test.js |
| R8-03 | src/core/stats.js:870 | CONTRACT | R7-04 wrote 12-field bucket rows | downgrade -> older release drops every row, next save wipes hourly cost history (critical) | fixed (rows stay 11, priced in separate bp array) | test/bughunt-r5-core.test.js R7-04 |
| R8-04 | pricing/pricing.json:76-81 | CONTRACT | dotted 5.x ids fall through to other entries | claude-haiku-5.5 priced 10x too high | fixed ([-.]) | test/bughunt-r5-core.test.js |
| R8-05 | native/KulisWindow.swift:365 | CONTRACT | menu bar reads today null as 0 | unpriced-only day -> "$0.00 today" | fixed (shows unpriced; PROTOCOL updated) | - (Swift, not built here) |
| R8-06 | src/core/vault.js:79 | PERF | /\s+#.*$/ on frontmatter scalars is quadratic | note with a 100k whitespace run -> 3.8-6 s event-loop block per scan (critical: server freeze) | fixed (index scan) | test/bughunt-r5-core.test.js R8-05 |
| R8-07 | src/core/vault.js:362 | PERF | heading regex quadratic (also the R7-09 version) | "# a"+80k spaces+"x" -> 4.9 s | fixed (linear scan) | R8-05 |
| R8-08 | web/lib/md.js:241 | PERF | blank-line lookahead re-scans the run per line | list item + 40k blank lines -> 3.5 s tab freeze | fixed (cached next non-blank) | R8-05 |
| R8-09 | src/adapters/safe.js:742 | PERF | SPAWN_RE `\w+=\S+` swallows `;` | '; x=y' x 4000 -> 260 ms per shell call | fixed | R8-05 |
| R8-10 | web/views/health.js:125, sessions.js:246 | BND | null tokens throws; no startedAt shows Invalid Date | rejected: only from a malformed server / minor |
| R8-11 | src/core/store.js:770 | STATE | a waiting child does not keep its parent running | rejected: README does not say it should |
| R8-12 | web (partial flag) | CONTRACT | partial windows show no lower-bound marker | rejected: not a regression; drawer now marks it |
| R9-01 | web/views/brain.js | STATE | seenRev never reset after a server restart (rev starts at 0 again) | server restart -> Brain view never refreshes until rev passes the old value | fixed (resync on hello) | test/brain-view.test.js |
| R9-02 | src/core/registry.js:262 | STATE | sqlite signature recorded after a bounded batch | omp/agy db with > one batch of backlog -> rest unread until the db changes | fixed (sig kept unset while the cursor moves) | test/bughunt-r5-adapters.test.js |
| R9-03 | src/core/registry.js:262 | STATE | a deleted and recreated db keeps the old cursor (inode may be reused) | db recreated -> new rows skipped until rowids pass the old mark | fixed (dev:ino:birthtime identity) | test/bughunt-r5-adapters.test.js |
| R9-04 | web/lib/drawer.js:13, web/views/sessions.js:292 | CONTRACT | R8-01 fix checked the number before basis; server sends 0 for unpriced | real unpriced session -> drawer and detail still "$0.00" | fixed (basis first; detail shows unknown / '+') | test/bughunt-r6-web.test.js |
| R9-05 | src/core/vault.js:80 | BND | R8-06 index scan stops when the value starts with '#' | `color: #f00 # note` -> comment kept in the value | fixed (scan from 1) | test/bughunt-r5-core.test.js |
| R9-06 | src/adapters/safe.js:742 | BND | R8-09 env value pattern stops at '|' inside $(...) | `N=$(a|b) claude` -> spawn not detected | fixed (bounded $(...) alternative) | test/bughunt-r5-core.test.js |
| R9-07 | src/core/limits.js:388 | PERF | every usage event discards the sorted series cache | 200k events in window -> ~190 ms event-loop block every 5 s tick during ingest | fixed (in-order append, hourly rebuild) | test/bughunt-r5-core.test.js |
| R9-08 | src/core/stats.js:470, src/app.js:855 | PERF | 5 s tick runs full stats.compute and stringify even when nothing changed | 1000 days of history -> 20-230 ms per tick idle | fixed (memo per version+day) | full suite |
| R9-09 | web/views/weekly.js:129 | CONTRACT | busiest hour on the weekly card is all-time | low: label only; deferred |
| R9-10 | src/core/registry.js | RES | a.sqlite state never pruned, ss.off permanent | rejected: bounded by adapter count, a broken db stays off until restart by design |
| R9-11 | src/adapters/agy.js | STATE | gens ordinal advances when gen_metadata rows are missing | deferred: not reproduced |
| R9-12 | src/core/store.js | STATE | moveTs from an mtime fallback ts can hide a later stop | rejected: only ts-less corrupt records |
| R9-13 | src/core/stats.js:859 | PERF | exportArchive O(buckets) every 10 min | rejected: 30-60 ms realistic, 10 min cadence |
| R9-14 | src/core/doctor (Beyin check) | CONTRACT | shallow vault check | rejected: informational |
| R10-01 | web/lib/score.js:161 | BND | axis ticks use the UTC offset at `now` for the whole window | 24 h window across a DST change -> ticks an hour off, uneven gap | fixed (offset per instant) | test/bughunt-r6-web.test.js |
| R10-02 | src/core/vault-watch.js:47, vault.js:668 | PERF/RES | watch burst kept every path; invalidate O(paths x notes) synchronous | npm install in the vault (50k paths, 10k notes) -> server frozen ~9 s (critical) | fixed (rescan past 256 paths, ancestor-set pass, max wait) | test/bughunt-r5-core.test.js |
| R10-03 | src/core/vault.js:462 | RES | walk cap counts only notes; other entries and dirs unbounded | vault with node_modules -> every rebuild lists 60k+ files | fixed (skip node_modules, entry budget, stop at note cap) | test/bughunt-r5-core.test.js |
| R10-04 | src/core/vault-routes.js:67, vault-search.js:33 | BND | query clipped mid surrogate pair | 200-char query ending in an emoji -> lone surrogate term | fixed (clipUnits) | test/bughunt-r5-core.test.js |
| R10-05 | src/adapters/safe.js:742 | BND | R9-06 pattern rejects $((...)) | `X=$((1+2)) claude` -> spawn not detected | fixed | test/bughunt-r5-core.test.js |
| R10-06 | src/core/limits.js appendCached | STATE | an empty cached series accepts usage older than the keep window | 36-day-old call -> estimate card until the hourly rebuild | fixed | test/bughunt-r5-core.test.js |
| R10-07 | src/core/registry.js + omp.js:346 | STATE | R9-03 cursor reset reuses rowid keys of the old db | recreated agent.db -> old calls replaced, history lost | fixed (generation suffix on keys after a reset) | test/bughunt-r5-adapters.test.js |
| R10-08 | src/core/registry.js:267 | STATE | birth time = ctime on hosts without statx resets the cursor on every write | busy agent -> first batch re-read every scan, new rows never read | fixed (birth time ignored when equal to ctime, compared only when both known) | test/bughunt-r5-adapters.test.js |
| R10-09 | src/core/vault-watch.js:267 | RES | recursive watch adds inotify watches under .git/node_modules; ENOSPC falls back to root only | huge repo vault -> startup block, live updates lost in subfolders | partly fixed (ignore option); ENOSPC fallback not reproduced |
| R10-10 | src/adapters/safe.js toMs | BND | toMs accepts 0/negative | rejected: no realistic source |
| R10-11 | src/adapters/copilot.js | STATE | outByModel not reset on tailer reset | rejected: not reproduced |
| R11-01 | src/core/vault.js:337 | PERF | pathed link resolution scans every same-basename note | 20k index.md notes with broken pathed links -> 46 s build (critical: server freeze) | fixed (lazy suffix index) | test/bughunt-r5-core.test.js |
| R11-02 | src/core/vault.js:266 | PERF | markdown link regex `<[^>]{1,2000}>` rescans per start | 1 MB note of '[a](<' -> 1-1.8 s per parse | fixed (stop at '<') | test/bughunt-r5-core.test.js |
| R11-03 | src/core/planning.js:161 | ERR | levels marked fired before the alert text (Date may throw) | out-of-range resetsAt at 96% -> no alert ever for that window | fixed | test/bughunt-r5-core.test.js |
| R11-04 | pricing/pricing.json:113,244 | CONTRACT | o3 entry rejects dated ids; distilled R1 priced as R1 | o3-2025-04-16 unpriced; r1-distill-70b overpriced | fixed | test/bughunt-r5-core.test.js |
| R11-05 | src/adapters/safe.js:78 | BND | worktree name guard rejects + @ , = that git keeps | worktree "wt+x@1" -> no branch | fixed | test/bughunt-r5-core.test.js |
| R11-06 | setup/install.sh:91 | ERR | a user's own team.js symlink passes as ours and is repointed | user's link lost without backup (data loss) | fixed (back up any link not to our target) | setup/test.sh |
| R11-07 | setup/install.sh:20 | ERR | relative CLAUDE_CONFIG_DIR gives a dangling relative link | install prints Done with a broken workflow link | fixed (absolutize) | setup/test.sh |
| R11-08 | setup/install.sh:40 | ERR | --with-memory "" silently skips the memory step | scripted empty vault var -> Done without Beyin | fixed (refused) | setup/test.sh |
| R11-09 | web/lib/score.js:171 | BND | R10-01 fix drops ticks in the repeated fall-back hour | 30 min window over fall-back -> 2 ticks instead of 7 | fixed (both offsets, kept where in force) | test/bughunt-r6-web.test.js |
| R11-10 | src/core/registry.js:293 | STATE | R10-07 suffix applied to every sqlite key | db copied in place -> running totals doubled | fixed (gen passed to adapter, omp rowid keys only) | test/bughunt-r5-adapters.test.js |
| R11-11 | src/core/vault.js:473 | CONTRACT | R10-03 marks truncated when the cap is reached exactly | Brain shows truncated banner with every note listed | fixed | test/bughunt-r5-core.test.js |
| R11-12 | src/core/project.js:442 | STATE | deleted worktree attributed to the enclosing repo; symlinked path gets another key | deferred: needs a design decision on project identity (realpath cost, history keys) |
| R11-13 | src/core/vault-search.js:103 | PERF | multi-term scan near the 24 MB budget ~170 ms | rejected: adversarial only, bounded |
| R11-14 | src/core/vault.js:269 | RES | link list per note not capped | rejected: needs huge link-farm notes |
| R11-15 | setup/doctor.sh:17 | ERR | pipefail + grep -q SIGPIPE race | rejected: racy, needs large output |
| R12-01 | src/core/insights.js:190,228 | STATE | alerts raised for activity hours old | late-found transcript after ready -> "stuck"/"conflict" toast for work that ended 5 h ago | fixed (no alert past 15 min) | test/insights.test.js |
| R12-02 | src/core/insights.js:287 | BND | far-future ts pins maxTs | one ts +20 days -> replay ring emptied, later frames rejected until restart | fixed (cap now + 6 h) | test/insights.test.js |
| R12-03 | src/core/insights.js:191 | STATE | stuck alert key lacks the reason | error and repeat episodes with the same since -> second never alerts | fixed | test/insights.test.js |
| R12-04 | src/core/notifier.js:104,162,172 | STATE | rate stamps assume a monotonic clock | clock stepped back -> native notifications batched for ~1 h | fixed | test/notifier.test.js |
| R12-05 | src/core/live-limits.js:186, extras.js:137,247,261 | STATE | throttle deadlines set while the clock ran ahead never expire | clock stepped back 30 days -> no live limits, prices or status for 30 days; old incident shown | fixed (class: 4 instances) | test/bughunt-r5-core.test.js |
| R12-06 | bin/kulis.js:69 | ERR | signal handlers registered after the initial scan | quit during indexing -> killed, no history save | fixed | test/cli-vault.test.js |
| R12-07 | bin/kulis.js:53 | CONTRACT | --demo=false etc. accepted as true | demo mode on '--demo=false' | fixed (refused) | test/cli-vault.test.js |
| R12-08 | src/core/vault.js:322 | PERF | R11-01 suffix index built per link depth over the whole vault | link farm of 700 depths, 20k notes -> 4 s per build (critical: server freeze) | fixed (bounded by deepest note path) | test/bughunt-r5-core.test.js |
| R12-09 | src/adapters/omp.js:346 | STATE | R11-10 still counts a copied db twice | db restored from a copy -> omp costs doubled | fixed (rowid + timestamp keys) | test/bughunt-r5-adapters.test.js |
| R12-10 | src/core/vault.js:266 | CONTRACT | R11-02 regex drops <...> targets holding '<' | renderer shows the link, graph/backlinks miss it | fixed (cached-position scan) | test/bughunt-r5-core.test.js |
| R12-11 | pricing/pricing.json:244 | CONTRACT | more R1 distill ids priced as full R1 | deepseek-r1-0528-qwen3-8b, ollama :8b overpriced | fixed | test/bughunt-r5-core.test.js |
| R12-12 | web/views/sessions.js | PERF | "All" filter does not limit children per root | rejected: _sig skip keeps it cheap, unusual trigger |
| R12-13 | src/core/extras.js | ERR | OpenRouter 429 ignores Retry-After; catalog may exceed 2 MB cap | rejected: own 15 min backoff; size unverified without network |
| R13-01 | src/core/registry.js:97,255,338 | STATE | adapter/sqlite backoff deadlines trusted after a clock step back | NTP steps back 1 h -> adapter skipped and "degraded" for ~1 h | fixed (horizon 8 x backoff) | test/bughunt-r5-adapters.test.js |
| R13-02 | src/core/project.js:36 | STATE | lru TTL age negative after a clock step back | branch switch not picked up for the size of the step | fixed (negative age expires) | test/bughunt-r5-adapters.test.js |
| R13-03 | src/core/claude-auth.js:223,186 | STATE | refresh/write-back backoff trusted after a clock step back | expired token not renewed for step + backoff | fixed (horizon and set-at check) | test/bughunt-r5-core.test.js |
| R13-04 | web/lib/format.js:12,23,56, web/lib/limits.js:12,111, web/views/limits.js:27 | CONTRACT | display rounding contradicts data | $0.00004 -> "$0.0000"; 99.6% -> "100%"; 0.4% left -> "0% left"; 999.6 -> "1000" | fixed (<$0.0001, <1%, >99%) | test/bughunt-r6-web.test.js |
| R13-05 | src/core/store.js:375 | STATE | a forked transcript's copied usage replaces the original's record | fork parsed after the original -> original loses its spend to the fork | fixed (first owner keeps an equal-ts copy) | test/bughunt-r5-adapters.test.js |
| R13-06 | src/adapters/claude.js:393 | CONTRACT | compaction continuation summary read as a user prompt | after /compact -> fake user turn, session flips to running | fixed (isCompactSummary skipped) | test/bughunt-r5-adapters.test.js |
| R13-07 | src/core/vault.js:279 | PERF | R12-10 reruns the tail regex per start before the same '>' | 500 starts + '>' + 1 MB whitespace -> 640-830 ms per parse | fixed (tail result cached per '>') | test/bughunt-r5-core.test.js |
| R13-08 | src/core/insights.js:196,236 | STATE | R12-01 age check on session lastTs and key used up while suppressed | loop already running when found never alerts; replayed old episode alerts if session has a new event | fixed (age of the triggering event; key kept only when raised) | test/bughunt-r5-core.test.js |
| R13-09 | src/core/live-limits.js:188, extras.js:138, claude-auth.js | STATE | R12-05 horizon only catches steps over a day | clock back 20 h -> no live limits for 19 h | fixed (deadline set-at later than now = due) | test/bughunt-r5-core.test.js |
| R13-10 | src/core/insights.js:97,116 | BND | R12-02 cap still moves maxTs 6 h ahead, shortening the ring | one +20 d event -> last 18-23 h dropped from replay | fixed (ring relative to min(maxTs, now)) | test/bughunt-r5-core.test.js |
| R13-11 | src/core/registry.js processItem | STATE | adapter fileState survives a tailer reset | rejected: no wrong output shown with same-key replays |
| R13-12 | src/core/search.js:178 | CONTRACT | double scrub drifts snippet for a 3-char username inside "user" | rejected: contrived |
| R14-01 | src/core/store.js linkParent | STATE | a parent link can close a cycle | A child of B and B child of A -> both shown running forever | fixed (no link to an ancestor) | test/bughunt-r5-core.test.js |
| R14-02 | src/core/stats.js effective() | STATE | archived days counted as having model/project cells they lack | old archive day without cells -> models/projects views drop that day's spend | fixed (only days with such cells) | test/bughunt-r5-core.test.js |
| R14-03 | src/core/stats.js packProjectDay | STATE | a real other/other project cell overwritten by the overflow cell | many projects in one hour -> that spend lost from the day | fixed (folded into the overflow cell) | test/bughunt-r5-core.test.js |
| R14-04 | web/views/brain.js resync | STATE | resync with no index returns early | vault configured after load and server restarted -> empty state until a page reload | fixed (reload when visible) | test/brain-view.test.js |
| R14-05 | web/views/brain.js showNote | STATE | a live refresh scrolls the note to the top; a failed refetch replaces it | any vault write while reading -> jump to top; 503 blip -> "not available" | fixed (refresh mode keeps scroll and content) | test/brain-view.test.js |
| R14-06 | web/views/brain.js renderLegend | STATE | saved hidden folders survive when the legend is not drawn | only hidden folders left -> empty graph and no control to undo it | fixed (cleared when every group is hidden) | test/brain-view.test.js |
| R14-07 | src/core/store.js:379 | STATE | regression of R13-05: copy ownership depends on parse order | cold scan reads newest first -> fork keeps the original's spend after every restart | fixed (copied marker, then earlier start; full tie keeps first owner) | test/bughunt-r5-adapters.test.js |
| R14-08 | web/app.js, web/views/sessions.js, native menu bar | CONTRACT | R13-04 percent rule not applied to KPI, top bar, context bar, menu bar | 99.6% -> "100%" beside a Limits view saying ">99%" | fixed (roundPct / pctText everywhere) | test/bughunt-r5-core.test.js |
| R14-09 | native/KulisWindow.swift | CONTRACT | snapshot fallback shows today's cost | server down -> stale cost presented as today's | fixed ("-" when fallback; not compiled here) | - |
| R14-10 | native/KulisWindow.swift | RES | pipe readability handlers kept after EOF | server exits -> handler spins on EOF | fixed (nil at EOF; not compiled here) | - |
| R14-11 | native/KulisWindow.swift | STATE | adopted server that dies is polled forever | adopted server stopped -> menu stuck on errors | fixed (3 failed polls -> restart; not compiled here) | - |
| R14-12 | native/KulisWindow.swift | BND | port regex matches a prefix of a longer number | log line with more digits -> wrong port | fixed (digit run must end) | - |
| R14-13 | src/core/stats.js activeMs | CONTRACT | overlapping sessions counted twice in active time | deferred: design question (sum of session time vs wall time) |
| R14-14 | src/core/store.js ANON pending slot | STATE | anonymous pending spawn slot reused | rejected: minor, no wrong output shown |
| R15-01 | src/core/watcher.js attach | RES | a deleted watched root keeps its dead handle | root removed and recreated -> no fs hints until restart (3 s rescan only) | fixed (inode checked each rescan tick) | test/watcher.test.js |
| R15-02 | src/desktop.js openBrowserWindow | ERR | spawn failure ignored, always reports opened | browser path exists but cannot run -> "open in its own window", no window, no fallback line | fixed (resolves on spawn/error) | test/desktop.test.js |
| R15-03 | web/views/heatmap.js:82 | CONTRACT | breakdown share divides an unfiltered list by the filtered total | project A selected -> sibling B shown as 900% | fixed (share of the listed rows) | test/heatmap.test.js |
| R15-04 | src/core/store.js ownsCopy | STATE | regression of R14-07: fork of a resumed session ties on startedAt | O1 resumed O0, F forks O1 -> F keeps O0-era spend after each restart | fixed (derivation: a session holding copies from another yields to it) | test/bughunt-r5-adapters.test.js |
| R15-05 | web/views/brain.js showNote | STATE | regression of R14-05: deleted note kept on screen | note deleted/moved while open -> old body shown forever | fixed (kept only while still in the index) | test/brain-view.test.js |
| R15-06 | src/app.js applyUsageEvent | STATE | cost/cache/stats ignore the store's copy owner | fork appears live -> tokens stay, dollar cost moves to the fork | fixed (skip events not owned per store.usageOwner) | test/bughunt-r15-app.test.js |
| R15-07 | native/KulisWindow.swift poll | STATE | regression of R14-11: dead-poll counter never reset by answered polls | any 3 timeouts over the run -> web view reload, possibly a second server | fixed (reset on any answer; not compiled here) | - |
| R15-08 | web/views/brain.js renderLegend | BND | regression of R14-06: empty group list clears saved hidden folders | empty vault -> hidden folders forgotten | fixed (needs at least one group) | - |
| R15-09 | web/views/timeline.js laneChart | BND | parent startedAt/lastActivityAt not finite-checked | rejected: not shown that the server omits them |
| R15-10 | web/lib/attention.js:179 | BND | tool name slice without surrogate guard | rejected: emoji at char 27 of a tool name, unrealistic |
| R15-11 | src/adapters/copilot.js, cline.js, gemini.js | CONTRACT | keys/accumulators shift on in-place rewrites or id-less messages | rejected: rewrites/id-less messages not seen in real files |
| R15-12 | src/core/store.js linkParent | STATE | a wrong inferred link can block the later definite parent | deferred: theoretical, not reproduced |
| R16-01 | src/app.js refreshSetup | STATE | setup rows read once at startup | install.sh / helper / vault added while running -> Health keeps "missing" until restart | fixed (re-read when older than 15 s; /api/health within 2 s) | test/bughunt-r15-app.test.js |
| R16-02 | web/views/weekly.js:112 | CONTRACT | harness shares divided by the top-5 sum | 7 equal harnesses -> 5 x "20%" instead of 14% | fixed (share of the week's tokens) | test/bughunt-r15-app.test.js |
| R16-03 | src/core/watcher.js | RES | regression of R15-01: inode number reused at once on ext4/tmpfs | rm -rf root && mkdir root -> dead handle kept | fixed (root rename event drops the handle; identity dev+ino+birthtime) | test/watcher.test.js |
| R16-04 | src/desktop.js openBrowserWindow | ERR | regression of R15-02: an immediate error exit counts as opened | chromium as root without --no-sandbox -> false "open in its own window" | fixed (exit before 1.5 s with non-zero code = not opened) | test/desktop.test.js |
| R16-05 | src/desktop.js openBrowserWindow | RES | browser started with execFile's 1 MiB output buffer | chatty stderr over a long session -> window killed | fixed (spawn, stdio ignored, detached) | test/desktop.test.js |
| R16-06 | src/core/store.js ownsCopy | STATE | derivation learned after the collision is not re-applied | rejected: needs F ingested in pieces before its older source; whole-file orders correct |
| R16-07 | web/views/brain.js showNote | STATE | note outside a truncated index loses blip protection | rejected: minor (shows "not available" on a blip) |
| R16-08 | web/lib/charts.js, web/views/timeline.js | BND | negative series, spread over >120k rows, parent NaN axis | rejected: no real producer sends these |
| R17-01 | src/desktop.js openBrowserWindow | CONTRACT | regression of R16-05: detached browser survives Ctrl+C | kulis then Ctrl+C -> --app window left on a dead server | fixed (not detached) | test/desktop.test.js |
| R17-02 | src/core/vault.js search/locate | SEC | note made private shows its new text in search during the rebuild | private: true added, search while rebuilding -> snippet of the private text | fixed (parsed entry's private flag checked) | test/vault-guard.test.js |
| R17-03 | src/core/vault.js note/file/parseNote | SEC | path checked, then read again by name | dir or file swapped for a symlink after the check -> file outside the vault served, size cap bypassed | fixed (open O_NOFOLLOW, fstat dev/ino must match, capped read) | test/vault-guard.test.js |
| R17-04 | src/app.js refreshSetup | STATE | in-flight promise could be cleared before it is assigned on a sync throw | rejected: no sync throw reachable; hardened anyway (await before the try) |
| R18-01 | src/core/tailer.js:62,98 | CONC | tail fingerprint checked only before the chunk reads | same-inode rewrite during the read -> new file read as an append, its first records never emitted | fixed (both fingerprints re-checked after the reads; reset and re-read once) | test/bughunt-r18-tailer.test.js |
| R18-02 | src/core/vault.js locate | SEC | regression of R17-02: a missing parsed entry passes the private check | sessions?path= during the re-parse of a note made private -> its writing sessions listed | fixed (no entry = hidden) | test/vault-guard.test.js |
| R18-03 | src/core/vault.js readChecked | RES | open() blocks on a FIFO before the type check | note swapped for a FIFO -> threadpool thread blocked forever (4 = server fs frozen) | fixed (O_NONBLOCK) | test/vault-guard.test.js |
| R18-04 | src/core/tailer.js states | CONC | two adapters discovering the same file split its offset | rejected: needs overlapping roots by configuration (PI_CODING_AGENT_DIR=~/.omp/agent) |
| R18-05 | src/core/registry.js json refs | RES | 32 MiB cap checked on the plan-time size | rejected: low impact, file must grow past the cap between stat and read |
| R19-01 | src/core/tailer.js:46, src/core/registry.js json refs | RES | same class as R18-03: blocking open before the type check | transcript replaced by a FIFO -> read never settles, every later scan queued behind it (dashboard frozen) | fixed (O_NONBLOCK open; json refs fstat-checked and capped) | test/bughunt-r18-tailer.test.js |
| R19-02 | src/server.js flushPatch/broadcast | ERR | unserializable payload throws from a timer | rejected: every payload goes through out()/redaction, no realistic producer |
| R19-03 | src/server.js SSE connect | RES | close listener registered after the snapshot await | rejected: bounded, heartbeat drops the client within 15 s |
| R20-01 | src/core/store.js adopt | STATE | greedy spawn adoption depends on session read order | two omp spawns 4 s apart, later child read first (cold scan, newest first) -> earlier child left parentless, shown as a root needing input | fixed (claims kept and re-matched each pass; deterministic tie order) | test/bughunt-r5-core.test.js |
| R20-02 | src/core/store.js:734 | RES | results for never-pending calls grow doneCalls without the cap | many orphan tool results -> unbounded per-session set | fixed (same cap as resolve) | test/bughunt-r5-core.test.js |
| R20-03 | src/core/store.js ownsCopy | STATE | equal-ts copy owner decided by startedAt at collision, flips on replay | rejected: needs one session's events out of ts order around the collision (R16-06 family) |
| R20-04 | src/core/store.js ANON pending | STATE | replaying only an id-less tool event re-creates a resolved pending call | rejected: partial replay only, status unaffected (R14-14 family) |
| R21-01 | src/core/stats.js projectAdd | STATE | removing a replaced call never undid its session or lastTs in the project cell | call re-keyed under a new session (resume/fork) or an older ts -> sessions 2 for one call, last active too new, also in the archive | fixed (per-session counts; lastTs recomputed lazily for dirty cells) | test/bughunt-r5-core.test.js |
| R21-02 | src/core/store.js adopt / startedAt | STATE | regression of R20-01: a claimed child whose start moves earlier is never re-matched | child's earlier event arrives after adoption -> parent depends on arrival order | fixed (inferred children trigger a pass; window re-checked) | test/bughunt-r5-core.test.js |
| R21-03 | src/core/store.js adopt | STATE | regression of R20-01: cycle guard skipped for claimed candidates | spawner descends from a claimed child -> child detached, link refused, left parentless and flapping | fixed (guard for every candidate) | test/bughunt-r5-core.test.js |
| R21-04 | src/core/store.js adopt | STATE | regression of R20-01: moved child not added to the changed set | page keeps showing the child under its old parent | fixed (changed.add on move) | test/bughunt-r5-core.test.js |
| R21-05 | src/core/stats.js records | STATE | biggestCall / bestCacheHit on exact ties depend on Map order | rejected: tie only |
| R22-01 | src/core/insights.js safeAlert | STATE | an alert withheld by a not-ready notifier still used up its key | restart while an agent loops -> the loop never alerts | fixed (key kept only when the alert went out; conflict window not started) | test/bughunt-r5-core.test.js |
| R22-02 | src/core/store.js adopt | STATE | cycle guard read pre-pass links, two hints planned a mutual cycle | omp spawners A/B and child C in one batch -> C parentless, links flap on the next pass | fixed (ancestry checked against this pass's plan) | test/bughunt-r5-core.test.js |
| R22-03 | src/core/store.js cwd | STATE | cwd = last event applied, used by the adoption tie-break | child that cds later, events read in ts order -> another session adopted | fixed (newest-ts cwd shown; start cwd compared) | test/bughunt-r5-core.test.js |
| R23-01 | src/core/store.js adopt apply loop | STATE | plan applied hint by hint; linkParent's live cycle check refused links the plan made safe | claims moved in the same pass -> session left parentless until an unrelated pass | fixed (detach every moving claim first, then link) | test/bughunt-r5-core.test.js |
| R23-02 | src/core/store.js start cwd | STATE | a start-cwd change scheduled no adoption pass | earlier cwd-bearing event arrives late -> tie-break result depends on order | fixed (start cwd change re-runs passes) | test/bughunt-r5-core.test.js |
| R23-03 | src/core/store.js adopt spent hints | STATE | a hint whose child got a different definite parent was dropped | claimed child linked definitely elsewhere -> the real child never adopted | fixed (hint freed; pass scheduled on inferred->definite) | test/bughunt-r5-core.test.js |
| R23-04 | src/core/store.js linkParent | STATE | a definite link refused because an inferred link would close a cycle | guessed link made first -> the real (definite) parent link lost | fixed (the inferred link on the path is dropped instead) | fuzz (r23a/fuzz3) |
| R23-05 | src/core/store.js adopt | STATE | residual order dependence with random definite links among same-harness spawners | deferred: exotic (definite links to arbitrary sessions); tree stays consistent, no cycles; without definite links the fuzzer finds none |
| R24-01 | src/core/store.js adopt | STATE | passes ran per harness; cross-harness claims treated as fixed links | claude runs omp and omp runs claude close together -> tree depends on read order, settles only after unrelated passes | fixed (one global plan over all harnesses, re-derived each pass) | test/bughunt-r5-core.test.js |
| R25-01 | src/core/limits.js | STATE | newest-wins compared against a reading stamped in the future | clock ran ahead, reading persisted, clock corrected -> every newer live/file/codex reading rejected for days, stale % shown as live | fixed (a future-stamped current reading loses to any non-future one; a future candidate never replaces a non-future one) | test/bughunt-r25.test.js |
| R25-02 | src/core/limits.js | BND | usedPct rounded to 0.1 before the full check | window at 99.96% -> shows 100 and projection "full now" | fixed (below 100 caps at 99.9) | test/bughunt-r25.test.js |
| R25-03 | src/core/redact.js | SEC | hex-run rule bounded by \b, and '_' is a word char | tok_<64 hex>, dop_v1_<hex> left unredacted | fixed (alphanumeric lookarounds) | test/bughunt-r25.test.js |
| R25-04 | src/core/redact.js | SEC | header scrubbing only knew Bearer/Basic | Authorization: Token/ApiKey <secret> left unredacted | fixed (Token/ApiKey/Api-Key/Key/Bot in header context) | test/bughunt-r25.test.js |
| R25-05 | src/core/search.js + app.js out() | CONTRACT | 400-char snippets clipped to 160 by the API redactor, ranges not adjusted | hit after char 160 -> snippet without the term, range past its end | fixed (160-char window around the first hit, ranges relative) | test/bughunt-r25.test.js, test/search.test.js |
| R25-06 | src/core/store.js spawn hints | STATE | hint cap evicted by arrival order before the pass | >300 hints in a cold scan (newest first) -> newest children orphaned; tree depends on read order | fixed (cap after the pass, oldest by ts) | test/bughunt-r25.test.js |
| R25-07 | src/core/store.js cwd | STATE | cwd from an event without a valid ts changed the tie-break silently | link moved on the next unrelated apply (no fixpoint) | fixed (re-match when the fallback cwd changes) | test/bughunt-r25.test.js |
| R26-01 | src/core/planning.js | BND | Math.floor of a decimal dollar quotient | 0.3 / 0.1 = 2.9999999999999996 -> typicalSessions one short | fixed (epsilon) | test/bughunt-r25.test.js |
| R26-02 | src/core/claude-auth.js CAS | ERR | CAS treated another store's refresh token as a concurrent CLI refresh | macOS: Keychain read fails right after the POST, a stale file answers -> rotated refresh token dropped, user logged out (critical) | fixed (a different store at CAS keeps the new login in memory) | test/bughunt-r25.test.js |
| R26-03 | src/core/credentials.js | ERR/CONTRACT | Keychain read maxBuffer 64 KiB, writes accept 256 KiB | login document over 64 KiB -> Keychain ignored, stale file used and refreshed (wrong store) | fixed (read buffer covers MAX_FILE_BYTES, hex x2) | test/bughunt-r25.test.js, test/credentials.test.js |
| R26-04 | src/core/planning.js | BND | negative usedPct -> remainingPct over 100 | not reachable: limits clamp Claude %, Codex % comes from the server 0..100 | rejected (unreachable) | - |
| R26-05 | src/core/pricing.js | CONTRACT | NaN/string token fields priced as 0 | adapters emit finite numbers only | rejected (unreachable) | - |
| R26-06 | pricing/pricing.json | BND | patterns would match unreleased ids (gpt-5.5-mini, grok-4.30, opus-4.10) | ids do not exist | rejected (speculative) | - |
| R27-01 | web/views/drawer-cards.js | CONTRACT | empty-files branch ignored filesMore | only unlisted files (hidden notes, dropped) -> stats "1 file edited" but body "No file edits recorded" | fixed (counted line) | test/session-card.test.js |
| R27-02 | web/views/models.js, projects.js | STATE | failed fetch after a window/range switch left data null | API down while switching -> "Loading…" forever | fixed (failed state says so) | test/web-projects.test.js |
| R27-03 | src/core/claude-auth.js step 1/2 | ERR | a Keychain answer was taken as a CLI refresh of a held FILE login | macOS: Keychain locked at start, file login refreshed, Keychain unlocks -> rotated file token dropped silently, warning cleared | fixed (held file login kept with its warning; no Keychain refresh over it while usable). Residual: a file write-back cannot be verified while the Keychain answers reads | test/bughunt-r25.test.js |
| R27-04 | src/adapters/pi.js | STATE | forked pi files copy parent entries under per-session keys | /fork -> parent's usage counted twice | fixed (pre-fork usage keeps the parent's key, marked copiedFrom). omp shares the format but its header link semantics are unverified: not changed | test/bughunt-r25.test.js |
| R27-05 | src/adapters/droid.js | CONTRACT | cumulative settings totals stamped at the settings mtime | multi-day session -> all tokens at the last write | rejected (documented design: droid stores only cumulative totals) | - |
| R28-01 | web/views/timeline.js | BND | pending tool start read as `started ?? since`, but `started` is a boolean | any session waiting on a tool result -> axis from 1970, "Waiting ... 20794d", no waiting note | fixed (since is the time) | test/bughunt-r25.test.js |
| R28-02 | web/views/timeline.js | BND | HH:MM-only axis labels on multi-day sessions | 4-day session -> identical tick labels | rejected (cosmetic, not a defect in range) | - |
| R28-03 | src/core/project.js resolveBranch | STATE | cached gitdir of a worktree re-added under a new name | branch null for up to the 5-min project cache | deferred (self-heals; rare) | - |
| R28-04 | src/core/history.js status | STATE | issue kept after a successful save | health keeps "could not be read" | rejected (by design: the card says the old file was kept aside) | - |
| R29-01 | src/core/extras.js parse | STATE | a 200 catalog with zero usable entries counted as success | OpenRouter returns data:[] or a changed pricing schema -> every fallback price wiped for a day, status ok | fixed (empty catalog is a failure: keep prices, back off) | test/bughunt-r25.test.js |
| R29-02 | web/app.js refreshStats/refreshLimits | CONC | fetch answers applied without checking for a newer SSE frame | SSE stats/limits frame lands while the fetch is in flight -> older numbers shown until the next change | fixed (generation check) | test/bughunt-r25.test.js |
| R29-03 | src/adapters/agy.js steps cursor | STATE | a response step with a terminal status other than 3 would block later steps | no such status seen in real data | rejected (speculative format) | - |
| R30-01 | native/KulisWindow.swift start/terminationHandler | CONC/RES | a second start() while probing spawned a second server; any child's exit cleared state | Dock click within ~1 s of launch -> two servers, loser's exit shows "server stopped", winner untracked and left running after Quit | fixed (starting flag; only the tracked child's exit counts) | test/bughunt-r25.test.js (source) |
| R30-02 | src/core/redact.js AUTH_SCHEME (regression of R25-04) | SEC | case-insensitive Token/Key/Bot consumed the next word outside headers | "the token Bearer <tok>" -> token no longer redacted | fixed (other schemes only after "Authorization:") | test/bughunt-r25.test.js |
| R30-03 | src/core/redact.js HEADER_BEFORE + R25-04 | CONTRACT | `-H` header context plus token/key/bot scheme words | `grep -H token src/x.js` -> path redacted | fixed (same change) | test/bughunt-r25.test.js |
| R30-04 | src/adapters/pi.js (incomplete R27-04) | STATE | copies re-keyed to the direct parent only | fork of a fork -> grandparent's usage counted twice | fixed (usage key = entry id + time, shared by every copy) | test/bughunt-r25.test.js |
| R30-05 | native/KulisWindow.swift didFailProvisionalNavigation | RES | retry every 0.5 s with no backoff while a load keeps failing | server alive but not answering -> 2 Hz reloads until it recovers | deferred (localhost only, stops on recovery) | - |
| R30-06 | native/KulisWindow.swift | STATE | child that never prints its URL leaves "Raising the curtain" forever | needs a server that starts but never logs its address | rejected (speculative) | - |
| R30-07 | src/adapters/cline.js ui_messages | CONTRACT | `deleted_api_reqs` summaries ignored | checkpoint restore -> removed requests' usage missing on a cold read | deferred (emitting it double counts live-tailed sessions, whose original records the store keeps) | - |
| R31-01 | web/lib/md.js findBracketEnd/parseDest | PERF/BND | each look-ahead bounded by MAX_SPAN but not their sum | 1 MB note of near-miss brackets/links -> Brain tab frozen ~6 s | fixed (linear per-paragraph scan budget) | test/bughunt-r25.test.js |
| R31-02 | src/adapters/pi.js (regression of R30-04) | STATE | only :msg: usage keys were made shared | fork copies compaction/branch_summary/usage entries -> counted twice again | fixed (every pi usage key = kind + entry id + time) | test/bughunt-r25.test.js |
| R31-03 | src/core/redact.js HEADER_AUTH | SEC | credential stopped at '='; escaped-JSON / PHP / raw-header name forms not matched | `Token token="x"`, `\"Authorization\": \"Token x\"`, `'Authorization' => 'Token x'` -> secret kept | fixed (wider name forms, value to end of header value) | test/bughunt-r25.test.js |
| R32-01 | src/app.js runScan | RES/STATE | every watcher hint appended a scan to a promise chain | scan slower than the 3 s rescan tick (cold scan, slow disk) -> queue grows without bound, dashboard lags | fixed (one scan at a time; pending requests merged, full rescan supersedes) | test/bughunt-r25.test.js (source) |
| R32-02 | src/core/registry.js plan (absent) | RES | absent adapter kept a.files and tailer state | agent data dir deleted then recreated with an unchanged file -> never re-read | fixed (forget every file) | test/bughunt-r25.test.js |
| R32-03 | src/core/redact.js HEADER_AUTH (regression of R31-03) | PERF | two adjacent optional space runs | "authorization:" + 100k spaces -> 5 s | fixed (one optional '[' group) | test/bughunt-r25.test.js |
| R32-04 | src/core/redact.js HEADER_AUTH (regression of R31-03) | CONTRACT | quoted-part group paired quotes across later JSON keys | minified JSON / requests.post(...) line -> following keys and arguments deleted | fixed (quoted part only after '=', value stops at , ;) | test/bughunt-r25.test.js |
| R32-05 | web/lib/md.js (regression of R31-01) | CONTRACT | flat scan budget ran out on prose with unmatched '[' | half-open intervals + links -> half the links rendered as text | fixed (budget replaced by one-pass bracket/paren pairing: linear, no cut-off) | test/bughunt-r25.test.js |
| R33-01 | src/app.js applyUsageEvent | STATE | stale replay of an older snapshot (same key, same owner) not skipped as the store skips it | out-of-order streaming snapshots / rewritten file -> stats, cost and limits take the older smaller record while the card shows the newer | fixed (skip events older than the store's kept record: store.usageTs) | test/bughunt-r33-app.test.js |
| R34-01 | web/views/health.js + web/app.js | STATE | uptime shown from the last health frame, which is only re-sent on a change | idle server -> "up for 2s" for hours | fixed (advance by the time since the frame arrived) | test/health-setup.test.js |
| R34-02 | src/core/vault.js parseNote cache | STATE | a note that missed the search budget stayed cached without its body | big vault, then notes deleted -> starved notes searchable by title only until edited | fixed (re-parse a starved note once its body fits) | test/bughunt-r25.test.js |
| R34-03 | src/core/vault.js retry | STATE | a transient read error hides the note until the next invalidate | EMFILE during a build | rejected (recovers on the next vault event or rescan; by design) | - |
| R35-01 | src/adapters/omp.js discover | STATE | nested session id used only the last file name below the parent | <id>/0-Task.jsonl and <id>/0-Task/0-Task.jsonl -> merged into one session | fixed (id keeps the path below the parent dir) | test/bughunt-r25.test.js |
| R35-02 | src/adapters/omp.js fork header | STATE | forked omp file would count copied entries again; header parentSession passed as a path | needs omp to copy parent entries on fork like pi | rejected (format unverified for omp; pi handled in R27-04/R30-04/R31-02) | - |
| R35-03 | src/adapters/claude.js user records | CONTRACT | a user record with tool_result AND plain text takes the prompt path | interrupt marker in the same record as the rejected tool_result | rejected (Claude Code writes the interrupt marker as its own record) | - |
| R36-01 | bin/kulis.js --port | BND | numArg accepted fractional and >65535 ports | `--port 99999` -> raw Node error, exit 1 instead of a flag error | fixed (whole number 0..65535, exit 2) | test/bughunt-r25.test.js |
| R36-02 | src/app.js applyUsageEvent (incomplete R33-01) | STATE | stale check compared the raw ts with the store's clamped ts | clock >10 min ahead: far-future snapshot dropped by the store but applied to cost/stats | fixed (compare store.clampTs(ev.ts)) | test/bughunt-r33-app.test.js |
| R36-03 | src/core/vault.js starved re-parse (edge of R34-02) | PERF | fit estimate from byte size, but the NFC body can be longer | note of U+1D160 chars near the budget edge -> re-read on every build | fixed (starved entry stores the length it needs) | test/bughunt-r25.test.js |
| R37-01 | web/lib/graph.js size() | STATE/BND | Hidden Brain canvas (clientWidth 0) read the dpr-scaled backing store back as CSS px, so each redraw while hidden (vault SSE event) multiplied canvas size by dpr^2 until allocation failed | confirmed, fixed: keep last size when client size is 0 after first sizing; test R37-01 in test/graph-layout.test.js. Class search: score.js falls back to constants, no compounding |
| R37-02 | web/views/brain.js local graph after rename/delete | STATE | Local-graph button stays pressed while the whole vault is shown | rejected as finding (cosmetic, low impact); noted only |
| R37-03 | web/lib/graph.js kick() reduced-motion | PERF | Synchronous layout per Play tick can stall large vaults | deferred (perf, not correctness) |

| R38-01 | src/core/config.js readVaultConfig | SEC | With --vault, a vault.json that exists but cannot be parsed (or is too large) silently set hidePrivate=false, showing private notes during screen share | confirmed, fixed: unreadable file fails closed (hidePrivate true); missing file keeps default; test R38-01 in test/config.test.js |
| R38-02 | src/core/setup-status.js onPath | BND | On Windows helpers (ffmpeg.exe, omp.cmd) were never found: bare name only, POSIX X_OK check | confirmed, fixed: win32 tries PATHEXT extensions, ';' delimiter, no X_OK; app passes PATHEXT; test R38-02 in test/setup-status.test.js |
| R38-03 | src/adapters/cline.js deleted_api_reqs | CONTRACT | Pruned-request totals ignored | rejected: duplicate of deferred R30-07 |
| R38-04 | src/adapters/cline.js req:<ts>#<idx> keys | CONTRACT | Positional key for same-ms ts re-keys after pruning, double counting | deferred (needs same-ms requests plus pruning; tied to R30-07) |
| R38-05 | pricing/context.json `*-1m*` | BND | Unanchored glob could give 1M window to ids containing -1m | rejected: no real model id matches; contrived |
| R38-06 | src/core/session-facts.js vaultRel / mergeFiles | BND | Case-sensitive root compare; non-positive edits accepted | rejected: fails safe / no reachable source |

| R39-01 | src/core/config.js readFile | SEC | Gap left by R38-01: stat errors other than ENOENT (EACCES, ELOOP) and a non-file vault.json still mapped to 'none', so --vault kept hidePrivate false | confirmed, fixed: only ENOENT/ENOTDIR are 'none'; other errors and non-files are bad_json (fail closed); test R39-01 in test/config.test.js |
| R39-02 | src/adapters/vibe.js parse ts | STATE | messages.jsonl has no timestamps; a persisted st.lastTs from the first scan froze every later appended line at the first mtime (session looked stalled) | confirmed, fixed: ts = max(lastTs, mtime); test R39-02 in test/bughunt-r25.test.js. Class search: other adapters' lines carry timestamps, inheritance there is correct |
| R39-03 | src/adapters/vibe.js meta stats | BND | Cached-only stats (prompt and completion 0) emit no usage | rejected: unrealistic input |

| R40-01 | web/lib/toast.js eviction | STATE | Over MAX (5) toasts the oldest was dropped, so a burst of finishes removed an unread permission request | confirmed, fixed: evict the oldest non-permission toast first; test R40-01 in test/bughunt-r33-app.test.js |
| R40-02 | src/core/config.js readFile reasons | STATE | Regression of R39-01: unreadable/non-file vault.json reported as bad_json ("could not be parsed"); pre-existing gap: dangling vault.json link counted as no config (fail open with --vault) | confirmed, fixed: new reason 'unreadable' (Brain text added); ENOENT on an existing link is 'unreadable'; test R39-01 extended |
| R40-03 | src/adapters/vibe.js ts fallback | STATE | Regression of R39-02: an untimestamped line between timestamped ones jumped to the mtime, out of order | confirmed, fixed: inherit when the file carries real timestamps (st.lastReal); test R40-03 in test/bughunt-r25.test.js |
| R40-04 | src/core/notifier.js shared seen LRU | STATE | Finish keys could evict alert keys, re-alerting | rejected: insights keeps its own alerted set, planning records fired levels |
| R40-05 | web/lib/toast.js rAF in a background tab | STATE | Toast never visible if the tab stays hidden past ttl | rejected: by design (transient toasts; shown on return within ttl) |
| R40-06 | src/core/config.js hidePrivate on unsearchable ~/.config with --vault | CONTRACT | Silent fail-closed | rejected: intended; reason now 'unreadable' |

| R41-01 | src/adapters/vibe.js ts inheritance | STATE | Regression of R40-03: st.lastReal stayed true forever, so untimestamped lines appended later froze at an old real timestamp | confirmed, fixed: inherit only within the same parse batch; test R41-01 |
| R41-02 | web/lib/toast.js eviction | STATE | Regression of R40-01: with 5 permission toasts up, the just-added toast was evicted (chime with nothing shown) | confirmed, fixed: never evict the new toast; oldest permission goes; test R41-02 |
| R41-03 | src/core/config.js readFile | SEC | Gap in R40-02: a dangling symlinked parent dir (~/.config/kulis -> unmounted) counted as no config, fail open with --vault | confirmed, fixed: danglingOnPath walks up to the deepest existing component; test R41-03 |
| R41-04 | src/adapters/kit.js parseApplyPatchFiles | PERF/BND | `(.+?)\s*$` quadratic on long inner whitespace in a patch path line (40k spaces ~2 s, 1 MB cap ~hours): event loop freeze from agent content | confirmed, fixed: greedy `[^\n]*` then trim; test R41-04. Class search: no other lazy-then-\s*$ regex |
| R41-05 | src/adapters/kit.js filesFromToolInput | BND | apply_patch args as a JSON string went straight to the patch parser (escaped \n), losing edited files | confirmed, fixed: JSON-decode strings starting with '{' first; test R41-05 |
| R41-06 | src/adapters/kit.js parseWorkflowMeta | BND | Block comments split phase elements or opened a fake string (apostrophe), dropping phases | confirmed, fixed: blockEnd in both scans and phaseTitle leading comments; test R41-06 |
| R41-07 | src/adapters/kit.js readString | BND | \u{...} and bare \u/\x decoded to NUL plus leftovers | confirmed, fixed: code point escapes, bare escapes keep the letter; test R41-07 |
| R41-08 | src/adapters/kit.js normalizePlan | BND | wrap_up with '' input returned null (plan stayed open) | confirmed, fixed: wrap_up checked before JSON parse; test R41-08 |
| R41-09 | src/app.js runScan catch / watcher recursive retry | ERR/RES | ingest throw swallowed; recursive watch never retried after ENOSPC | rejected: no trigger; 3 s rescan covers (cf. R10-09) |

| R42-01 | web/lib/drawer.js summaryModel | BND | Past TREE_MAX (200) the spent total and subagent count silently left sessions out (500 subagents read "$199.00", "200 subagents") | confirmed, fixed: '+' on spend when tree.hidden > 0, "200+" subagents; test R42-01 |
| R42-02 | web/views/weekly.js card date | BND | Card stamped with the UTC date while its window is local (next day in the US evening) | confirmed, fixed: fmtLocalDate in web/lib/format.js; test R42-02. Class: R42-03 brain time label and weekly PNG filename fixed too (heatmap.js labels are UTC by design) |
| R42-04 | src/adapters/kit.js phaseTitle | BND | Gap in R41-06: comments inside a phase object opened fake strings or supplied a commented-out title | confirmed, fixed: skip // and /* */ in the object scan; test R42-04 |
| R42-05 | web/lib/toast.js eviction | STATE | R41-02 let a finish evict the oldest unread permission request | confirmed, fixed: with only permission toasts up, a non-permission toast is not shown; a newer permission replaces the oldest; test R41-02/R42-05 |
| R42-06 | src/adapters/kit.js apply_patch regex | BND | Regression of R41-04: `[^\n]*` ran across CR-only line breaks, merging paths | confirmed, fixed: `[^\r\n]*`; test R42-06 |
| R42-07 | src/adapters/codex.js token_count (no records) | CONTRACT | A token_count repeating the last totals re-stamped the call later and dropped its speed estimate | confirmed, fixed: skip when total_tokens equals the last emitted total; test R42-07 |
| R42-08 | src/adapters/codex.js turn_aborted | CONTRACT | Interrupted turn emits no terminal stop, session reads running until idle | deferred: payload shape unverified; Claude has no interrupt handling either |
| R42-09 | src/adapters/codex.js ordinal-based keys / format.js negative rounding / vibe batch-order note | BND | Non-unique ordinal collisions; fmtTokens(-1.5) "-1"; cross-batch order | rejected: hypothesis without repro / no negative token values shown / inherent to batch scope |

| R43-01 | web/views/heatmap.js range switch | STATE | After a failed refresh (data kept), switching range showed "not available from this server" while the new request loaded | confirmed, fixed: range click clears failed; test R43-01 |
| R43-02 | src/demo.js limits() | CONTRACT | Codex 5-hour/weekly and Claude weekly resetsAt were fixed offsets from start, so a long-running demo showed resets in the past | confirmed, fixed: all windows roll forward; test R43-02 |
| R43-03 | src/demo.js genHistory | BND | Days stepped back in 24 h units then snapped to midnight: across DST a calendar day was skipped or repeated, breaking the always-active stretch | confirmed, fixed: calendar setDate stepping; test R43-03 |
| R43-04 | web/views/projects.js collapsed set; demo just-after-midnight empty today | STATE/BND | Collapse kept for projects that left and came back; today empty right after midnight | rejected: intended persistence / expected (sessions are before now) |

| R44-01 | web/stage.js computeLayout shelf | STATE | SHELF_MAX_AGE compared epoch lastActivityAt with the rAF clock (page uptime), so it never applied: days-old finished sessions filled the shelf | confirmed, fixed: wall clock (replay time while replaying); test R44-01 in test/bughunt-r44-stage.test.js |
| R44-02 | web/stage.js setSessions reset / noteChanged | STATE | Reconnect snapshot did not re-baseline e.lastTok/lastAct, and rate accrued while stopped: outage growth flared a figure to max glow | confirmed, fixed: re-baseline on reset, accrue only while running; test R44-02 (needs a forward-only rAF clock) |
| R44-03 | web/lib/graph.js onUp | STATE | A touch tap (pointerup + compat mouseup) opened the note twice; lastOpen started at 0 so a near-zero clock swallowed early clicks | confirmed, fixed: onUp uses the 400 ms guard; lastOpen starts at -Infinity; test R44-03 |
| R44-04 | src/adapters/claude.js + src/core/pricing.js | CONTRACT | One-hour cache writes (ephemeral_1h, what current Claude Code writes) priced at the 5-minute rate: cache-write cost 37.5% low (~$3.8 on a real $115 session) | confirmed, fixed: tokens.cacheWrite1h (subset of cacheWrite) priced at cacheWrite1hPerM or 2x input; test R44-04 |
| R44-05 | src/adapters/claude.js cost-state / server_tool_use | CONTRACT | Calls with no assistant record (side calls) and web search/fetch fees are not counted (~4% on a real session) | deferred: needs reconciliation against cost-state without double counting; server tool counts never observed non-zero |
| R44-06 | web/lib/graph.js focus() on a hidden node; setData after destroy | STATE | Recentres on a hidden node (blank view); wasted layout after destroy | deferred (low impact) / rejected (wasted work only) |

| R45-01 | src/adapters/safe.js toMs | BND | Digit-only strings went to Date.parse: epoch strings dropped, "5"/"12" became 2001 dates | confirmed, fixed: digit-only strings take the numeric (s/ms) branch; test R45-01 |
| R45-02 | web/views/score.js fetched / app.js hello | STATE | Timelines fetched once and never again: after an SSE gap the snapshot's 8 activity items left a hole in the score | confirmed, fixed: setSessions({reset}) clears done fetches; hello passes reset; test R45-02 |
| R45-03 | web/views/score.js hover | STATE | hover held a note object from an old layout, so the hover ring lasted one frame | confirmed, fixed: re-resolve hover against each new layout; test R45-03 |
| R45-04 | web/lib/graph.js onUp guard | STATE | Regression of R44-03: a quick tap on another node within 400 ms (or after a drag) was dropped | confirmed, fixed: only the compat mouseup after a pointerup is skipped; test R45-04 |
| R45-05 | src/core/pricing.js 1h cache fallback | CONTRACT | Regression of R44-04: 2x-input fallback also hit entries with no cache-write price (GLM/Kimi/DeepSeek via Claude Code) | confirmed, fixed: 2x only when the entry has its own cacheWritePerM; test R45-05 |
| R45-06 | web/views/score.js recorder on hide | RES | An 8 s recording keeps running after the view is hidden, saving a frozen clip | deferred (low impact) |
| R45-07 | src/adapters/safe.js µs/ns epochs, safeCount radix, clip n | BND | 1.7e15/1.7e18 dropped; "0x10" counts 16; clip(s,0) returns "…" | rejected: no source emits these / no caller passes such n |

| R46-01 | src/core/vault-search.js parseQuery + web/views/brain.js | BND | A single CJK character (a whole word) could never be searched: server and client both required 2 characters | confirmed, fixed: one Han/kana/Hangul character is searchable (server parseQuery, client searchable()); tests R46-01, R46-01b |
| R46-02 | src/core/tailer.js | BND | Blank, whitespace-only or BOM-only lines hit JSON.parse and inflated the adapter's badLines in Health | confirmed, fixed: skip blank text; test R46-02 in test/tailer.test.js |
| R46-03 | vault-search rangesIn 50-range cap / tailer sameTail offset < 32 | BND | Dense first term starves later highlights; tiny-offset rewrite check skipped | rejected: highlight-only / not reproducible |

| R47-01 | src/core/extras.js status clip | BND | Status description/incident names sliced at 200 UTF-16 units could end in a lone high surrogate (same class as R6-08/R10-04) | confirmed, fixed: cut on a code-point boundary before and after redact; test R47-01 |
| R47-02 | src/core/extras.js parse | CONTRACT | A 0/0-priced OpenRouter entry without ':free' priced a model at $0 (doc: unmatched stays unpriced, never $0) | confirmed, fixed: skip 0/0 entries; test R47-02 |
| R47-03 | src/core/extras.js header | CONTRACT | Doc said get() hides status after 1 h; code and A14 use 15 min | confirmed, fixed: comment |
| R47-04 | src/core/insights.js stateOf | STATE | The 2000-session cap evicted by creation order: a long-running live session lost its files and stuck counters after 2000 newer ids | confirmed, fixed: refresh recency on each access (LRU); test R47-04 |
| R47-05 | src/core/insights.js path spelling | STATE | Case or symlink spellings of one file never conflict | deferred with R11-12 (path identity) |
| R47-06 | src/core/insights.js same-ts dedupe / +6 h skew window | BND | Two same-ms edits count once; skewed ts keeps state active for hours | rejected: deliberate streaming-duplicate dedupe / deliberate skew allowance (R12-02, R13-10) |
| R48-01 | src/core/extras.js loadCached | CONTRACT | Regression of R47-02: the on-disk cache path still accepted 0/0 OpenRouter prices, pricing models at $0 after a restart | confirmed, fixed: skip 0/0 in loadCached; test R48-01 |
| R48-02 | setup/test.sh runi | ERR | Test helper overrode only HOME, so an exported CLAUDE_CONFIG_DIR / KULIS_SETUP_HOME made the test write into (and move files in) the user's real config | confirmed (sentinel run), fixed: env -u CLAUDE_CONFIG_DIR -u KULIS_SETUP_HOME |
| R48-03 | pricing/pricing.json deepseek pro/flash | CONTRACT | Unanchored /deepseek.*pro/ priced deepseek-prover-v2 and any id containing "pro" as V4 Pro | confirmed, fixed: -pro / -flash with (?![a-z]); test R48-03 |
| R48-04 | pricing/pricing.json gpt-5.2-codex | CONTRACT | Entry shadowed by the earlier /gpt-5\.2(?!-pro)/ rule, so it could never match (same price today) | confirmed, fixed: dead entry removed |
| R48-05 | setup/install.sh:124 re-run | ERR | Re-run may abort under set -e when marketplace/plugin already present | deferred: unverified (no claude CLI here) |
| R48-06 | pricing/pricing.json 5.5/fable cache-read ratios | CONTRACT | Cache read 5%/2.5% of input vs 10% elsewhere | rejected: no stated ratio rule; plausibly list price, not internal inconsistency |
| R49-01 | src/core/vault.js safeResolve | SEC | Kind came from the requested name only: an image-named symlink inside the vault (pic.png -> secret.md) served a private note's text through /api/vault/file | confirmed, fixed: the realpath target's extension must be of the same kind; test R49-01 |
| R49-02 | src/app.js drawerFacts / session-facts vaultRel | SEC | Root is stored as its realpath; a private note edited through a symlinked vault spelling did not match, so the drawer named it | confirmed, fixed: match unmatched .md paths through their realpath (or their folder's); test R49-02 |
| R49-03 | src/core/vault.js locate / insights.editsOf | STATE | Same cause as R49-02: /api/vault/sessions misses edits made through a symlinked vault spelling (public notes only; no leak) | deferred with R11-12 (path identity) |
| R50-01 | src/app.js tickOnce hints | STATE | Registry hints went into a Map by sessionId, last-read wins: a stale dead-pid file for a resumed session could mark the live, waiting session finished | confirmed (repro), fixed: liveness.mergeHints (live pid wins, then newest updatedAt); test R50-01 |
| R50-02 | src/core/vault.js walk | CONTRACT | Regression of R49-01: the walk still listed symlinks whose target is another kind (todo.md -> todo.txt, pic.png -> note.md), which now always fail to open | confirmed, fixed: same kind check in the walk; test R50-02 |
| R50-03 | src/app.js drawerFacts relOf | RES | Regression of R49-02: realpath on every non-vault .md path, unbounded, on each 4 s drawer poll; a hung network mount could tie up the libuv pool (class R8-06) | confirmed by reading, fixed: realpath of the folder only, cached per process as a promise, <=16 new folders per request, 512 total, 500 ms race |
| R50-04 | src/app.js drawerFacts relOf | STATE | Regression of R49-02: realpath of the file itself followed a file symlink, so hide/show depended on the spelling | confirmed by reading, fixed with R50-03 (folder-only realpath) |
| R50-05 | src/core/liveness.js registry status + reused pid | STATE | A stale busy registry file whose pid was reused keeps a dead session running | deferred: needs pid reuse; would need updatedAt age rules |
| R50-06 | web/lib/drawer.js costOf / attention.js reason maps | BND | Missing cost reads $0; prototype-key reason renders function text | rejected: server always sends cost (costView), reason is a closed server-side set |
| R51-01 | src/app.js drawerFacts relOf | SEC | Regression of R50-03: a capped (>16 new folders) or timed-out lookup returned "not in vault", so a private note edited through a symlinked vault spelling was named on the first poll | confirmed (repro), fixed: relOf removed; I/O-free fail-closed rule: an unplaced .md path whose basename is that of a hidden note is not named (vault.hiddenNames()); test R49-02/R51-01 |
| R51-02 | src/app.js drawerFacts dirReal cache | SEC | Regression of R50-03: a failed folder lookup was cached as null for the process lifetime, keeping a private note named after its folder appeared | confirmed (repro), fixed with R51-01 (cache removed) |
| R51-03 | src/app.js drawerFacts relOf | RES | Regression of R50-03: one stuck realpath per folder on a hung mount, up to 16 per request, could still fill the libuv pool | confirmed by reading, fixed with R51-01 (no I/O in drawerFacts); public notes edited via a symlinked spelling are no longer linked (with R49-03, deferred) |
| R51-04 | src/core/liveness.js doc comment | CONTRACT | pidAlive doc comment ended up above mergeHints | fixed (comment moved) |
| R51-05 | web/lib/charts.js negative input; web/views/brain.js Back to bare #brain; sound/progress nits | BND | Negative chart values break scales; Back keeps the old note; fractional totals | rejected: no caller feeds negatives / server sends integers; Back behaviour is cosmetic and below reviewer's own 25% bar |
| R52-01 | src/app.js drawerFacts | RES | Regression of R51-01: every /api/session awaited a full vault build with no timeout whenever a vault was configured; a hung mount, huge vault or constant vault writes stalled every drawer | confirmed (hung-fs repro), fixed: vault.privacyView() raced against 1.5 s; no view means fail closed (note paths counted, not named); test R52-01/02 |
| R52-02 | src/core/vault.js hiddenNames / src/app.js drawerFacts | SEC | Regression of R51-01: a private note past maxDepth/maxFiles is in neither the visible ids nor hiddenNames, so its symlinked-spelling path was named | confirmed (test), fixed: a truncated walk fails closed for unplaced note paths; test R52-01/02 |
| R52-03 | src/server.js serveStatic symlink inside web/ | SEC | stat/readFile follow symlinks without realpath containment | rejected: no symlinks in web/ and nothing creates one |
| R53-01 | src/core/notifier.js osascriptSend | RES | osascript spawned with no timeout: a hung child (permission prompt, wedged UI agent) lived until exit, one per notification | confirmed by reading, fixed: timeout 10 s + SIGKILL (injectable execFileImpl; AC16 guard extended to it); test R53-01 |
| R53-02 | src/app.js drawerFacts fail-closed rule | CONTRACT | Regression of R52-02: with hidePrivate off, a truncated (deep/large) vault permanently hid every edited Markdown file (README.md...) | confirmed (test), fixed: fail closed only when vault.hidesPrivate; test R53-02 |
| R53-03 | src/app.js drawerFacts privacyView | RES | Regression of R52-01: each poll against a hung build added a never-released waiter (~1.3 KB) and a stray timer | confirmed (reviewer measurement), fixed: one shared pending privacyView promise, timer cleared |
| R53-04 | src/core/project.js case/NFC keys; perf.js quantile(NaN) | BND | Windows drive-case and NFC/NFD cwd spellings give two keys; NaN p returns hi | rejected: unverified adapter behaviour (<=25%) / unreachable (literal p only) |

## Eliminated bug classes
| pattern | instances fixed | rule file |
|---|---|---|
| naive SQL datetime text read with Date.parse (local time) | 2 (goose ledger, every toMs caller via safe.js) | toMs normalises it; test R5-05 class |
| text clipped with .slice without a surrogate guard | 2 (search snippet, vault query); notifier, safe.clip, format.js already guard | - |
| injected-wrapper check on the joined text of several blocks | 3 (droid, claude, codex) | - |
| unanchored version digits in pricing regexes | 4 (fable/mythos 5-2, opus/sonnet/haiku 5-5) | - |
| unpriced (null) cost coerced to 0, or a real value rounded to 0/100, in a display path | 14 (fmtUsd, fmtPct, limits used/remaining, stats windows/by, drawer x2, session detail, menu bar, summary doc; R14-08: KPI, top bar, context bar, menu bar %) | test R14-08 source check |
| regex with a run quantifier next to another over the same chars (quadratic on whitespace runs) | 4 (vault scalar, vault title, md blank run, SPAWN_RE) | test R8-05 timing bounds |
| rowid cursor defaulting to 0 where rowid 0 is a real row | 1 (agy); goose/omp use autoincrement rowids from 1 | - |
| wall-clock deadline/stamp trusted after a clock step back | 11 (live-limits, OpenRouter x2, status x2, notifier, registry x2, project lru, claude-auth x2); deadlines now carry set-at | tests R12-07, R12-04, R13-01..03, R13-10 |
| blocking open of an agent-writable path before the type check (FIFO swapped in) | 3 (vault readChecked, tailer, registry json refs) | tests R18-03, R19-01; remaining sync reads are the user's own config files (config, pricing, context, limits, history) |

## Yield
| round | units | findings | confirmed | rejected | critical | approx cost |
|---|---|---|---|---|---|---|
| 5 | 6 | 9 | 5 | 4 | 1 (R5-03) | 6 reviewers (2 opus, 4 sonnet) |
| 6 | 6 | 15 | 8 | 6 (+1 deferred) | 2 (R6-01, R6-04) | 6 reviewers (1 opus, 5 sonnet) |
| 7 | 5 | 14 | 10 (incl. 2 class instances) | 3 | 1 (R7-01 data moved aside) | 5 reviewers (1 opus, 4 sonnet) |
| 8 | 4 | 12 | 9 | 3 | 2 (R8-03 history loss on downgrade, R8-06 server freeze) | 4 reviewers (1 opus, 3 sonnet) |
| 9 | 5 | 14 | 8 | 4 (+2 deferred) | 0 | 4 reviewers (1 opus, 3 sonnet) |
| 10 | 6 | 17 | 10 | 2 (+1 partly) | 1 (R10-02 server freeze) | 5 reviewers (2 opus, 3 sonnet) |
| 11 | 7 | 18 | 11 | 4 (+1 deferred) | 2 (R11-01 freeze, R11-06 data loss) | 5 reviewers (2 opus, 3 sonnet) |
| 12 | 5 | 15 | 11 | 2 | 1 (R12-08 freeze, regression of R11-01) | 5 reviewers (2 opus, 3 sonnet) |
| 13 | 5 | 20 | 16 | 2 | 0 (R13-07 was a 0.8 s parse, below freeze level) | 5 reviewers (1 opus, 4 sonnet) |
| 14 | 5 | 14 | 12 | 1 (+1 deferred) | 1 (R14-07 restart moves spend to forks, regression of R13-05) | 5 reviewers (2 opus, 3 sonnet) |
| 15 | 5 | 12 | 8 | 3 (+1 deferred) | 0 | 5 reviewers (1 opus, 4 sonnet); 2 of 4 fresh-area reviewers found nothing |
| 16 | 3 | 8 | 5 | 3 | 0 | 3 reviewers (1 opus, 2 sonnet); fresh areas: 2 of 4 findings real, 3 of 5 confirmed bugs were regressions of round-15 fixes |
| 17 | 2 | 4 | 3 | 1 | 0 (R17-02/03: hidePrivate is a courtesy filter; R17-03 needs vault write access) | 2 reviewers (2 opus) |
| 18 | 2 | 5 | 3 | 2 | 0 | 2 reviewers (2 opus); 2 of 3 confirmed were incomplete round-17 fixes |
| 19 | 2 | 3 | 1 | 2 | 0 (R19-01 needs a local process to swap a transcript for a FIFO) | 2 reviewers (1 opus, 1 sonnet); first low-yield round |
| 20 | 2 | 4 | 2 | 2 | 0 | 2 reviewers (1 opus, 1 sonnet); adversarial on round 19: NONE; rejected = exactly half, so not 'mostly false positives' |
| 21 | 2 | 5 | 4 | 1 | 0 | 2 reviewers (1 opus, 1 sonnet); 3 of 4 confirmed were regressions of the round-20 adoption rewrite |
| 22 | 2 | 3 | 3 | 0 | 0 | 2 reviewers (1 opus, 1 sonnet); 2 of 3 were order-dependence left in the round-20/21 adoption design |
| 23 | 2 | 5 | 4 | 0 (+1 deferred) | 0 | 2 reviewers (1 opus, 1 sonnet); insights change: NONE; all 4 in the adoption design |
| 24 | 1 | 1 | 1 | 0 | 0 | 1 reviewer (opus); structure, changed-set, definite-link and cost fuzzing clean; 0 rejected, so not 'mostly false positives' |
| 25 | 4 | 7 | 7 | 0 | 0 | 3 reviewers (1 opus, 2 sonnet); limits, redact/search fresh areas + adopt adversarial |
| 26 | 9 | 6 | 3 | 3 | 1 | 3 reviewers (1 opus, 2 sonnet); notifier/liveness/net/context NONE; auth CAS critical |
| 27 | 12 | 5 | 4 | 1 | 0 | 3 reviewers (1 opus, 2 sonnet); adapters (amp/qwen/pi/droid/kilo/roo), 4 web views, auth fix adversarial |
| 28 | 9 | 4 | 1 | 2 | 0 | 3 reviewers (1 opus, 2 sonnet); server SEC NONE; 1 deferred, so rejected = exactly half: not 'mostly false positives' |
| 29 | 9 | 3 | 2 | 1 | 0 | 3 reviewers (sonnet); goose/gemini/copilot/codex/agy, web shell, extras/insights; first low-yield round (2 confirmed, 0 critical) but only 1 of 3 rejected, so not 'mostly false positives' |
| 30 | 13 | 7 | 4 | 1 | 0 | 3 reviewers (1 opus, 2 sonnet); 3 of 4 confirmed were gaps in this session's own round-25/27 fixes (regression review pays) |
| 31 | 8 | 3 | 3 | 0 | 0 | 2 reviewers (1 opus, 1 sonnet); md.js + web lib, regression review of rounds 29-30 |
| 32 | 6 | 5 | 5 | 0 | 0 | 2 reviewers (1 opus, 1 sonnet); registry/watcher + regression review of round 31 (3 of 5 were my round-31 fixes) |
| 33 | 6 | 1 | 1 | 0 | 0 | 2 reviewers (1 opus, 1 sonnet); regression review of round 32 NONE (md pairing fuzzed equal to the old scan); low yield but 0 rejected, so not 'mostly false positives' |
| 34 | 7 | 3 | 2 | 1 | 0 | 2 reviewers (sonnet); limits/health/stats/sessions views, vault state; low yield, 1 of 3 rejected: not 'mostly false positives' |
| 35 | 2 | 3 | 1 | 2 | 0 | 2 reviewers (sonnet); claude + omp adapters; LOW-YIELD round 1 of 2 (1 confirmed, 0 critical, 2 of 3 rejected) |
| 36 | 5 | 3 | 3 | 0 | 0 | 2 reviewers (1 opus, 1 sonnet); cli/demo/config + regression review; 3 confirmed (all low), so NOT low-yield: the count restarts |
| 37 | 2 | 3 | 1 | 1 | 0 | 2 reviewers (1 opus, 1 sonnet); R36 regression review NONE; brain view/graph; +1 deferred; stopped at the user's request |
| 38 | 3 | 7 | 2 | 4 | 0 | 3 reviewers (1 opus, 2 sonnet); config/net/setup-status, small adapters, liveness/context; +1 deferred; low-yield round 1 of 2 |
| 39 | 3 | 3 | 2 | 1 | 0 | 3 reviewers (1 opus, 2 sonnet); R37/R38 regression review (1 gap), web lib NONE, opencode/vibe; only 1/3 rejected, so NOT low-yield: the count restarts |
| 40 | 3 | 7 | 4 | 3 | 0 | 3 reviewers (1 opus, 2 sonnet); R39 regression review (2 regressions of own fixes + 1 gap), charts/heatmap NONE, notifier/toast; NOT low-yield |
| 41 | 3 | 10 | 8 | 2 | 0 | 3 reviewers (1 opus, 2 sonnet); R40 regression review (3), kit.js (5 incl. ReDoS), perf/watcher NONE; NOT low-yield |
| 42 | 3 | 11 | 7 | 3 | 0 | 3 reviewers (1 opus, 2 sonnet); R41 regression review (3), drawer/format/weekly (3), codex/gemini (1); +1 deferred; NOT low-yield |
| 43 | 3 | 5 | 3 | 2 | 0 | 3 reviewers (1 opus, 2 sonnet); R42 regression review NONE, demo (2), models/projects/heatmap (1); 3 confirmed (all low): NOT low-yield |
| 44 | 3 | 8 | 4 | 1 | 0 | 3 reviewers (1 opus, 2 sonnet); stage.js (2), claude adapter vs real transcript (1 + 1 deferred), graph.js (1 + 1 deferred); NOT low-yield |
| 45 | 3 | 9 | 5 | 3 | 0 | 3 reviewers (1 opus, 2 sonnet); R43/R44 regression review (2), score view (2 + 1 deferred), safe.js (1); NOT low-yield |
| 46 | 3 | 4 | 2 | 2 | 0 | 3 reviewers (1 opus, 2 sonnet); R45 regression review NONE, server/vault routes SEC NONE, tailer/vault-search (2); <3 confirmed, nothing critical, but rejections exactly half (not over half): NOT low-yield by the strict rule |
| 47 | 3 | 7 | 4 | 2 | 0 | 3 reviewers (3 sonnet); R46 regression review NONE, extras (3), insights (1 + 1 deferred); NOT low-yield |
| 48 | 3 | 6 | 4 | 1 | 0 | 3 reviewers; extras regression (1), setup scripts (1 + 1 deferred), pricing data (2 + 1 rejected); NOT low-yield |
| 49 | 4 | 3 | 2 | 0 | 0 | 3 reviewers (1 opus, 2 sonnet); R48 regression NONE, kilo/opencode/qwen NONE, vault routes SEC (2 + 1 deferred); fewer than 3 confirmed but 0 of 3 rejected, so NOT low-yield |
| 50 | 4 | 7 | 4 | 2 | 0 | 3 reviewers (1 opus, 2 sonnet); R49 regression (3), liveness (1 + 1 deferred), attention/drawer-cards (2 rejected); NOT low-yield |
| 51 | 6 | 5 | 4 | 1 | 0 | 3 reviewers (1 opus, 2 sonnet); R50 regression (3 + comment nit), nav/progress/sound NONE, charts/vault-demo NONE; all 4 confirmed are regressions of R50; NOT low-yield |
| 52 | 4 | 3 | 2 | 1 | 0 | 3 reviewers (2 opus, 1 sonnet); R51 regression (2), server.js SEC NONE (1 rejected note), gemini/goose/droid NONE; fewer than 3 confirmed, nothing critical, but only 1 of 3 rejected, so NOT low-yield |
| 53 | 4 | 4 | 3 | 1 | 0 | 3 reviewers (1 opus, 2 sonnet); R52 regression (2), notifier (1), project/perf NONE (1 rejected note); NOT low-yield (3 confirmed) |
