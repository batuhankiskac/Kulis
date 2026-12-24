// Package kit: small shared helpers for adapters (existing-root-aware detect/discover,
// tool-call fingerprints, edited-file extraction, task-list plans, workflow script meta). Pure functions; the only
// side effects are readdir/stat through safe.WalkFiles. Never panics out.
package kit

import (
	"net/url"
	"regexp"
	"strings"
	"unicode/utf8"

	"kulis/internal/adapters"
	"kulis/internal/harness"
	"kulis/internal/jsx"
	"kulis/internal/ordmap"
	"kulis/internal/safe"
)

// DefaultSinceMs is discover()'s default window (30 days), used when opts.SinceMs is 0.
const DefaultSinceMs = 30 * 86400000.0

// NowOf is env.now or the real clock.
func NowOf(env harness.Env) float64 {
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

// maxDepth bounds the walk of DiscoverRoots: no accepted file lies deeper.
const maxDepth = 6

// DiscoverRoots walks the session folders of a harness and maps each file its allowlist accepts to a SourceRef
// (nil = skip).
func DiscoverRoots(id string, env harness.Env, opts adapters.DiscoverOpts, toRef func(f safe.WalkedFile) *adapters.SourceRef) (out []adapters.SourceRef) {
	defer func() {
		if recover() != nil {
			out = nil
		}
	}()
	spec, ok := harness.Get(id)
	if !ok || env.Home == "" {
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
	for _, a := range spec.Areas {
		if a.Aux {
			continue
		}
		for _, root := range a.Dirs(env) {
			if !safe.DirExists(root) {
				continue
			}
			files := safe.WalkFiles(root, safe.WalkOpts{MaxDepth: depth, MaxFiles: maxFiles, MinMtimeMs: minMtime,
				Accept: func(rel []string, _ string) bool { return a.Accept(rel) }})
			for _, f := range files {
				if ref := toRef(f); ref != nil {
					ref.Path = f.Path
					out = append(out, *ref)
				}
			}
		}
	}
	if len(out) > maxFiles {
		out = out[:maxFiles]
	}
	return out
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

// NameMap keeps the newest cap names by id; updating an id keeps its place.
type NameMap struct {
	cap int
	m   ordmap.Map[string, string]
}

// NewNameMap returns an empty map bounded to cap entries.
func NewNameMap(cap int) *NameMap { return &NameMap{cap: cap} }

// Set stores v under k and drops the oldest names beyond the bound.
func (n *NameMap) Set(k, v string) {
	n.m.Set(k, v)
	n.m.Trim(n.cap)
}

// Get is the name of k ("" when absent).
func (n *NameMap) Get(k string) string {
	if n == nil {
		return ""
	}
	v, _ := n.m.Get(k)
	return v
}
