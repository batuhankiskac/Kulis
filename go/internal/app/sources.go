package app

import (
	"database/sql"
	"net/url"
	"path/filepath"

	"kulis/internal/adapters"
	"kulis/internal/adapters/agy"
	"kulis/internal/adapters/amp"
	"kulis/internal/adapters/claude"
	"kulis/internal/adapters/cline"
	"kulis/internal/adapters/codex"
	"kulis/internal/adapters/copilot"
	"kulis/internal/adapters/droid"
	"kulis/internal/adapters/gemini"
	"kulis/internal/adapters/goose"
	"kulis/internal/adapters/kilo"
	"kulis/internal/adapters/omp"
	"kulis/internal/adapters/opencode"
	"kulis/internal/adapters/pi"
	"kulis/internal/adapters/qwen"
	"kulis/internal/adapters/roo"
	"kulis/internal/adapters/vibe"

	// modernc.org/sqlite is a pure-Go SQLite driver (no cgo, so the binary cross-compiles); omp's agent.db and the
	// other sqlite-backed harnesses are opened through it, read-only.
	_ "modernc.org/sqlite"
)

// builtinAdapters is adapters/index.js: the adapter list in Node's order.
func builtinAdapters() []adapters.Adapter {
	return []adapters.Adapter{claude.New(), omp.New(), codex.New(), vibe.New(), agy.New(), pi.New(), qwen.New(), gemini.New(),
		copilot.New(), droid.New(), amp.New(), opencode.New(), kilo.New(), goose.New(), cline.New(), roo.New()}
}

// defaultOpenSQLite opens a database strictly read-only (mode=ro, no shared cache, query-only).
func defaultOpenSQLite(p string) (*sql.DB, error) {
	sp := filepath.ToSlash(p)
	if len(sp) > 0 && sp[0] != '/' {
		sp = "/" + sp // Windows drive paths: file:///C:/...
	}
	u := url.URL{Scheme: "file", Path: sp}
	q := url.Values{}
	q.Set("mode", "ro")
	q.Add("_pragma", "query_only(1)")
	q.Add("_pragma", "busy_timeout(200)")
	u.RawQuery = q.Encode()
	db, err := sql.Open("sqlite", u.String())
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	return db, nil
}
