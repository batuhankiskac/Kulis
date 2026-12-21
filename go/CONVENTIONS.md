# Go port conventions (read before writing code)

The Go server in `go/` is a rewrite of the Node server (`src/`, `bin/kulis.js`). The Node code is the reference:
behaviour, JSON shapes and edge cases must match it. `web/` is unchanged and served by the Go binary.

## Layout
- Module `kulis` in `go/` (Go 1.24). `cmd/kulis` = CLI, `internal/<pkg>` = one package per Node module group.
- Standard library only, except: `github.com/dlclark/regexp2` (only through `internal/jsx`, for JS regexes with
  lookarounds) and `modernc.org/sqlite` (pure-Go SQLite, only where a Node module opens a sqlite db; a short
  comment at the import says why).

## Naming and types
- JS `camelCase` exports become Go `PascalCase` in the matching package (`safeCount` -> `safe.SafeCount`,
  `createStore` -> `store.New`, `computeStatus` -> `store.ComputeStatus`).
- Events: `internal/event.Event` (see its doc). Timestamps are float64 epoch ms; `math.NaN()` = no valid time.
- JS `null`/`undefined` optional numbers -> pointers (`*float64`, `*int`); optional strings -> `""`.
- API views (anything that becomes JSON for the browser) are plain `map[string]any` / `[]any` / primitives, built
  the way the JS object literal is built: a key that JS adds only conditionally (`...(x ? {k:x} : {})`) is only
  set conditionally; JS `null` is Go `nil` in the map. JSON key order does not matter.
- Integers that JS keeps as numbers: use int64 or float64; JSON output of 3.0 and 3 is the same.

## Strings
- JS lengths and slices count UTF-16 code units. Where text can be non-ASCII and a length/cut is observable, use
  `jsx.Len` / `jsx.Slice` / `jsx.Head` (fast path for ASCII).
- JS regexes: use Go `regexp` when the pattern has no lookaround/backreference; otherwise `jsx.MustRe(src, flags)`.
  Beware `\s` (JS includes Unicode spaces, Go `\s` is ASCII only) and `\w`/case-insensitivity on non-ASCII.

## Behaviour
- Never panic out of a package: JS code that is wrapped in try/catch becomes `defer func(){ recover() }()` or
  explicit error handling with the same fallback.
- Read-only toward agent data. Loopback only. No outbound network except through `internal/net` (allowlist).
- Memory matters (the reason for the rewrite): stream files line by line, never hold whole transcripts, keep only
  the summaries the API needs, bound every cache the way the JS bounds it.
- Code comments in English. Product name is "Kulis". Never write an OS user name, a GitHub owner name or a home
  path of a real machine in any file (hygiene tests).

## Tests
- Port the behaviour tests of your module from `test/*.test.js` as Go tests in the same package
  (`go test ./internal/<pkg>/...`). Keep `go vet ./internal/<pkg>/...` clean.
- Fixtures are synthetic (invented paths under a `demo` home folder, never a real one).

## Working tree etiquette (several porters work at once)
- Edit only your own packages (and the stub files you were told to replace). Do not run git commands that change
  state (no commit, checkout, stash, reset). Build/test only your packages: other packages may be mid-edit.
- Update your rows in `go/PORTING.md` (status: done / partial (what is missing) / todo).
