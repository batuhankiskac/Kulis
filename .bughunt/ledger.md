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

## Eliminated bug classes
| pattern | instances fixed | rule file |
|---|---|---|

## Yield
| round | units | findings | confirmed | rejected | critical | approx cost |
|---|---|---|---|---|---|---|
