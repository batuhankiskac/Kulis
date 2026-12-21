package credentials

import (
	"database/sql"
	"net/url"
	"path/filepath"
	"strings"

	// modernc.org/sqlite: pure-Go SQLite, needed because omp stores the OpenCode Go key in its SQLite agent.db
	// (the JS reads it with node:sqlite DatabaseSync {readOnly:true}).
	_ "modernc.org/sqlite"
)

type sqlDB struct{ db *sql.DB }

// openReadOnlyDB opens p read-only (mode=ro: never writes or checkpoints omp's WAL database).
func openReadOnlyDB(p string) (DB, error) {
	p = filepath.ToSlash(p)
	if !strings.HasPrefix(p, "/") {
		p = "/" + p // a Windows drive path
	}
	u := url.URL{Scheme: "file", Path: p, RawQuery: "mode=ro"}
	db, err := sql.Open("sqlite", u.String())
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	return &sqlDB{db: db}, nil
}

func (s *sqlDB) QueryOne(query string) (any, error) {
	var v any
	err := s.db.QueryRow(query).Scan(&v)
	if err == sql.ErrNoRows {
		return nil, nil
	}
	return v, err
}

func (s *sqlDB) Close() error { return s.db.Close() }
