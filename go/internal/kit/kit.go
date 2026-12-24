// Package kit: small shared helpers for adapters (existing-root-aware detect/discover,
// tool-call fingerprints, edited-file extraction, task-list plans, workflow script meta). Pure functions; the only
// side effects are readdir/stat through safe.WalkFiles. Never panics out.
package kit

import (
	"net/url"
	"path/filepath"
	"regexp"
	"strings"
	"unicode/utf8"

	"kulis/internal/adapters"
	"kulis/internal/harness"
	"kulis/internal/jsx"
	"kulis/internal/ordmap"
	"kulis/internal/safe"
)

// NowOf is env.now or the real clock.
func NowOf(env harness.Env) float64 {
	if env.Now != 0 {
		return env.Now
	}
	return jsx.NowMs()
}

// Limits are the oldest mtime discover() lists and the most files.
func Limits(env harness.Env, o adapters.DiscoverOpts) (minMtime float64, maxFiles int) {
	since, maxFiles := o.SinceMs, o.MaxFiles
	if since == 0 {
		since = safe.WindowMs
	}
	if maxFiles == 0 {
		maxFiles = safe.MaxFiles
	}
	return safe.CutoffMs(since, NowOf(env)), maxFiles
}

// DiscoverRoots walks the session folders of a harness and maps each file its allowlist accepts to a SourceRef
// (nil = skip; it decides by the path alone).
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
	minMtime, maxFiles := Limits(env, opts)
	for _, a := range spec.Areas {
		if a.Aux {
			continue
		}
		for _, root := range a.Dirs(env) {
			if !safe.DirExists(root) {
				continue
			}
			files := safe.WalkFiles(root, safe.WalkOpts{MaxFiles: maxFiles, MinMtimeMs: minMtime, Accept: func(rel []string, _ string) bool {
				// A file toRef skips must not count towards MaxFiles.
				return a.Accept(rel) && toRef(safe.WalkedFile{Path: filepath.Join(root, filepath.Join(rel...)), Rel: rel}) != nil
			}})
			for _, f := range files {
				ref := toRef(f)
				ref.Path = f.Path
				out = append(out, *ref)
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
