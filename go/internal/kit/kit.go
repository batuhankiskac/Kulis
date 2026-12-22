// Package kit ports src/adapters/kit.js: small shared helpers for adapters (existing-root-aware detect/discover,
// tool-call fingerprints, edited-file extraction, task-list plans, workflow script meta). Pure functions; the only
// side effects are readdir/stat through safe.WalkFiles. Never panics out.
package kit

import (
	"net/url"
	"regexp"
	"strings"
	"unicode/utf8"

	"kulis/internal/adapters"
	"kulis/internal/event"
	"kulis/internal/jsx"
	"kulis/internal/safe"
)

// DetectOpts are detectRoots' options.
type DetectOpts struct {
	Present, Absent, Confidence string
	State                       string // "" = ok
}

// DetectRoots is the existing-root-aware detect().
func DetectRoots(id string, env adapters.Env, o DetectOpts) adapters.Detect {
	roots := safe.AdapterRoots(id, env)
	for _, r := range roots {
		if safe.DirExists(r) {
			st := o.State
			if st == "" {
				st = "ok"
			}
			return adapters.Detect{State: st, Reason: o.Present + " [" + o.Confidence + "]"}
		}
	}
	return adapters.Detect{State: "absent", Reason: o.Absent}
}

// DefaultSinceMs is discover()'s default window (30 days), used when opts.SinceMs is 0.
const DefaultSinceMs = 30 * 86400000.0

// NowOf is env.now or the real clock.
func NowOf(env adapters.Env) float64 {
	if env.Now != 0 {
		return env.Now
	}
	return jsx.NowMs()
}

// SinceOf is opts.sinceMs ?? 30 days (0 counts as unset).
func SinceOf(o adapters.DiscoverOpts) float64 {
	if o.SinceMs == 0 {
		return DefaultSinceMs
	}
	return o.SinceMs
}

// DiscoverRoots walks every root of a data-driven adapter and maps each accepted file to a SourceRef (nil = skip).
// maxDepth 0 = 6.
func DiscoverRoots(id string, env adapters.Env, opts adapters.DiscoverOpts, toRef func(f safe.WalkedFile, root string) *adapters.SourceRef, maxDepth int) (out []adapters.SourceRef) {
	defer func() {
		if recover() != nil {
			out = nil
		}
	}()
	if maxDepth == 0 {
		maxDepth = 6
	}
	spec, ok := safe.AdapterSpecs[id]
	if !ok {
		return nil
	}
	maxFiles := opts.MaxFiles
	if maxFiles == 0 {
		maxFiles = 20000
	}
	depth := maxDepth
	if opts.MaxDepth != 0 && opts.MaxDepth < depth {
		depth = opts.MaxDepth
	}
	minMtime := safe.CutoffMs(SinceOf(opts), NowOf(env))
	for _, root := range safe.AdapterRoots(id, env) {
		if !safe.DirExists(root) {
			continue
		}
		files := safe.WalkFiles(root, safe.WalkOpts{MaxDepth: depth, MaxFiles: maxFiles, MinMtimeMs: minMtime,
			Accept: func(rel []string, _ string) bool { return spec.Accept(rel) }})
		for _, f := range files {
			ref := toRef(f, root)
			if ref != nil {
				r := *ref
				r.AdapterID = id
				r.Path = f.Path
				out = append(out, r)
			}
		}
	}
	if len(out) > maxFiles {
		out = out[:maxFiles]
	}
	return out
}

// MtimeEvent is the mtime-only fallback session event.
func MtimeEvent(id, sessionID string, stamp float64) event.Event {
	return event.Event{Harness: id, SessionID: sessionID, Ts: stamp, Key: id + ":" + sessionID + ":mtime", Type: "session"}
}

var (
	winDriveSlash = regexp.MustCompile(`^/[A-Za-z]:[\\/]`)
	winDrive      = regexp.MustCompile(`^[A-Za-z]:[\\/]`)
)

// URIToPath maps a file:// URI or a plain absolute path to a filesystem path; ok=false when not a path.
func URIToPath(u string) (string, bool) {
	if u == "" {
		return "", false
	}
	if strings.HasPrefix(u, "file://") {
		// WHATWG URL rules for file: '\' separates like '/', and a drive in the host place (file://C:/x) is path.
		rest := strings.ReplaceAll(u[len("file://"):], `\`, "/")
		if winDrive.MatchString(rest) {
			rest = "/" + rest
		}
		pu, err := url.Parse("file://" + rest)
		if err != nil {
			return "", false
		}
		p, err := url.PathUnescape(pu.EscapedPath())
		if err != nil || !utf8.ValidString(p) {
			return "", false
		}
		if strings.Contains(p, "/.") {
			p = posixNormalize(p)
		}
		if winDriveSlash.MatchString(p) {
			return p[1:], true
		}
		return p, true
	}
	if strings.HasPrefix(u, "/") || winDrive.MatchString(u) {
		return u, true
	}
	return "", false
}

// NameMap is a bounded insertion-ordered map (JS Map with "delete the oldest when size > cap"): updating an
// existing key keeps its position, like Map.set.
type NameMap struct {
	cap   int
	m     map[string]string
	order []string
	head  int
}

// NewNameMap returns an empty map bounded to cap entries.
func NewNameMap(cap int) *NameMap { return &NameMap{cap: cap, m: map[string]string{}} }

// Set is Map.set + the size cap.
func (n *NameMap) Set(k, v string) {
	if _, ok := n.m[k]; !ok {
		n.order = append(n.order, k)
	}
	n.m[k] = v
	for len(n.m) > n.cap && n.head < len(n.order) {
		old := n.order[n.head]
		n.order[n.head] = ""
		n.head++
		delete(n.m, old)
	}
	if n.head > n.cap {
		n.order = append([]string(nil), n.order[n.head:]...)
		n.head = 0
	}
}

// Get is Map.get ("" when absent).
func (n *NameMap) Get(k string) string {
	if n == nil {
		return ""
	}
	return n.m[k]
}

// Len is Map.size.
func (n *NameMap) Len() int {
	if n == nil {
		return 0
	}
	return len(n.m)
}
