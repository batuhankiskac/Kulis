# Go server conventions

The server in `go/` is the only Kulis server. `web/` is the UI it serves. These are the rules to keep when you
change it.

## Layout and dependencies
- Module `kulis` in `go/` (Go 1.24). `cmd/kulis` is the command line, `internal/<pkg>` is one package per concern.
- Standard library only, except `github.com/dlclark/regexp2` (only through `internal/jsx`, for regexes that need
  lookarounds) and `modernc.org/sqlite` (pure-Go SQLite, only where an adapter opens a database; a short comment at
  the import says why). Adding another dependency needs a reason in the commit.
- Run from the repo (or next to `web/` and `pricing/`): `app.findRepo` looks for both folders.

## Types and JSON
- Events are `internal/event.Event`. Timestamps are `float64` epoch milliseconds; `math.NaN()` means no valid time.
- Optional numbers whose absence matters are pointers (`*float64`, `*int`); optional strings are `""`.
- API views (anything that becomes JSON for the browser) are plain `map[string]any`, `[]any` and primitives. A key
  that is only sometimes present is only set when present; JSON `null` is Go `nil` in the map. Key order does not
  matter. The payloads are documented in `docs/PROTOCOL.md`: change both together.
- Integers that the UI reads as numbers: use `int64` or `float64`; 3 and 3.0 are the same JSON.

## Strings
- Lengths and slices that reach the API count UTF-16 code units, as the UI does. Where text can be non-ASCII and a
  length or cut is observable, use `jsx.Len`, `jsx.Slice` and `jsx.Head`.
- Use Go `regexp` when the pattern has no lookaround or backreference; otherwise `jsx.MustRe(src, flags)`.
  Beware `\s` (Unicode spaces count in JS, not in Go) and case-insensitive matching of non-ASCII text.

## Behaviour
- Never panic out of a package. Parsers and anything fed by files or the network recover or return errors, and a bad
  input gives a safe fallback, not a crash. Adapters are also wrapped by the registry.
- Read-only toward agent data. The only file Kulis writes is its own history (and a renewed Claude login); writes go
  through `safe.AssertKulisWritable`.
- Loopback only: the server binds `127.0.0.1`. No outbound network except through `internal/net` (host allowlist,
  no redirects, size caps).
- A file the user edits in `~/.config/kulis` is read with `safe.ReadConfigFile`; a date with `safe.ParseDate`; when to
  fetch again is a `retry.Schedule`.
- `internal/app` has one mutex, `a.mu`. A method of `App` expects it held; one that takes it says "Takes a.mu" in its
  comment. Nothing that can block runs under it.
- Every list of edited files that leaves `internal/app` asks `App.privateNote` (`app/vault.go`), the one rule for
  `hidePrivate`.
- Memory matters: stream files line by line, never hold whole transcripts, keep only the summaries the API needs,
  and bound every cache and map.
- Every string that leaves the process goes through `internal/redact`, except the raw vault routes (see
  `docs/PROTOCOL.md`).
- Hygiene: comments in English; the product name is "Kulis". Never write a person's name, a GitHub owner or a real
  home path in any file (the hygiene tests check this). Fixtures use invented paths under a `demo` home.

## Tests
- `cd go && go vet ./... && go test ./...`; keep `gofmt -l go` empty.
- Tests are table-driven or golden. Golden data under `testdata/` was recorded from the original JS
  implementation and is frozen: do not regenerate it, change the code or add a new case instead.
- Use synthetic fixtures only. Never read the real home folder in a test.
