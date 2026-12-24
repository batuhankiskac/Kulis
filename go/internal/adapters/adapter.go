// Package adapters defines the contract between the registry (which owns all I/O) and the per-harness parsers.
// An adapter is a value with an id, label, color, confidence, roots, detect, discover and parse, plus the optional
// LiveHinter, PendingStarter and SQLite parts. Adapters must never panic; the registry still wraps every call with recover().
package adapters

import (
	"database/sql"

	"kulis/internal/event"
	"kulis/internal/harness"
	"kulis/internal/jsx"
)

// Detect is the result of detect(): state ok | absent | unknown-format (| degraded, set by the registry).
type Detect struct {
	State  string
	Reason string
}

// DiscoverOpts are discover()'s options. SinceMs < 1e12 is a window, larger an absolute cutoff (safe.CutoffMs).
type DiscoverOpts struct {
	SinceMs  float64
	MaxDepth int
	MaxFiles int
}

// SourceRef is one file an adapter wants read.
type SourceRef struct {
	Path        string
	Kind        string // jsonl | json | mtime
	SessionHint string
	ParentHint  string
	RunHint     string
	Home        string            // claude journals: the home discover() resolved the root from
	Extra       map[string]string // adapter-specific hints (stamp, task ids, ...)
}

// Record is one parsed-later record: a JSONL line or a whole JSON document. Raw is valid JSON (the reader
// checked it); adapters decode only the fields they need. Raw must not be retained after Parse returns.
type Record struct {
	Raw    []byte
	Offset int64 // byte offset of the start of the line (0 for json documents)
}

// FileState is the per-file parse state the registry keeps between reads .
// Unknown counts unrecognised records (added to the adapter's badLines). X is adapter-private state.
type FileState struct {
	Unknown    int
	Recognized int
	X          any
	Fork       *ForkHead // pi: the file's header when it names a parent session
}

// ForkHead is a forked session file's parent and fork time (ms, NaN when unknown).
type ForkHead struct {
	Parent string
	Ts     float64
}

// ParseCtx is parse()'s context.
type ParseCtx struct {
	Now       float64
	MtimeMs   float64
	FileState *FileState
}

// State is a file's parse state and the adapter's own part of it (a fresh *T on the first read, or when ctx has none).
func State[T any](c *ParseCtx) (*FileState, *T) {
	var fs *FileState
	if c != nil {
		fs = c.FileState
	}
	if fs == nil {
		fs = &FileState{}
	}
	st, ok := fs.X.(*T)
	if !ok {
		st = new(T)
		fs.X = st
	}
	return fs, st
}

// Stamp is the time of records that carry none: the file's mtime, else now.
func (c *ParseCtx) Stamp() float64 {
	switch {
	case c != nil && c.MtimeMs != 0:
		return c.MtimeMs
	case c != nil && c.Now != 0:
		return c.Now
	}
	return jsx.NowMs()
}

// Adapter is implemented by every harness parser.
type Adapter interface {
	ID() string
	Label() string
	Color() string
	Confidence() string // "verified" | "from docs" | ""
	Roots(env harness.Env) []string
	Detect(env harness.Env) Detect
	Discover(env harness.Env, opts DiscoverOpts) []SourceRef
	Parse(ref SourceRef, records []Record, ctx *ParseCtx) []event.Event
}

// LiveHint is one liveness registry entry (pid file).
type LiveHint struct {
	SessionID      string
	Pid            int
	RegistryStatus string
	UpdatedAt      float64 // 0 = unknown
}

// ReadJSON is the core's guarded, size-capped (64 KiB) JSON file reader: raw bytes or nil.
type ReadJSON func(path string) []byte

// LiveHinter is optional.
type LiveHinter interface {
	LiveHints(env harness.Env, readJSON ReadJSON) []LiveHint
}

// PendingStart is an agent process that runs but has written no transcript yet.
type PendingStart struct {
	Harness   string
	Pid       int
	StartedAt float64
	Cwd       string
}

// PendingStarter is optional (omp).
type PendingStarter interface {
	PendingStarts(env harness.Env, readJSON ReadJSON) []PendingStart
}

// SQLite is optional: read-only database sources. Paths lists the databases; Read reads one bounded batch
// after cursor and returns the next cursor (any JSON-comparable value; nil = start). Busy/locked errors must
// be returned as errors so the registry retries (safe.IsBusyError); any other error disables that database.
type SQLite interface {
	SQLitePaths(env harness.Env, cutoff float64) []string
	SQLiteRead(db *sql.DB, cursor any, path string) (events []event.Event, next any, err error)
}
