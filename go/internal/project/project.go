// Package project is the port of src/core/project.js: attribute a session working directory to a project (git
// repo) and branch.
//
// Invariants (same as the JS module):
//   - ResolveProject(cwd) walks up from cwd to the first directory that contains `.git` (a directory, or a
//     `gitdir:` file as in worktrees/submodules). A worktree checkout is its OWN project root. No `.git` found =>
//     the cwd itself is the project.
//   - The returned Root is an absolute path and stays IN MEMORY: it must never reach an API payload, the archive or
//     a log. Only Key (`<basename>#<6 hex of sha256(root)>`) and Name (basename) are shareable.
//   - ResolveBranch(root, hint) prefers the adapter-supplied hint. Otherwise it reads HEAD: `ref: refs/heads/x` ->
//     'x', a detached sha -> '@' + 7 chars. Results are cached 30 s.
//   - Every filesystem read goes through Guard("project-git", path) or, for ReadReflog, Guard("project-reflog",
//     path) (internal/safe allow-lists the exact shapes). A denial or any I/O error is "not found", never a panic.
//     No git process is ever run.
//   - Bounded: LRU of 500 cwd -> project entries (5 min TTL), 500 root -> branch entries (30 s TTL) and 64 root ->
//     reflog entries (15 s TTL); the walk is capped at 64 levels. NoFsAccess (demo, tests) performs NO reads: the
//     key derives from the cwd string.
package project

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"kulis/internal/adapters"
	"kulis/internal/jsx"
	"kulis/internal/safe"
)

const (
	maxEntries       = 500
	maxReflogEntries = 64 // reflog texts are up to 512 KiB each: keep this cache small
	projectTTLMs     = 5 * 60000
	branchTTLMs      = 30000
	reflogTTLMs      = 15000
	maxDepth         = 64
	// GitFileMax is the size cap of a .git pointer / HEAD read.
	GitFileMax = 4096
	// ReflogFileMax is the size cap of a reflog read.
	ReflogFileMax = 512 * 1024
)

// Project is a resolved project. Root never leaves the process.
type Project struct {
	Key  string
	Name string
	Root string
}

// StatInfo is what the resolver needs from a stat call.
type StatInfo struct {
	IsDir  bool
	IsFile bool
}

// Options configures New. Zero fields take the JS defaults.
type Options struct {
	// Guard returns an error to deny a read; default safe.AssertReadable(id, p, Env).
	Guard func(id, p string) error
	Env   adapters.Env
	// ReadFile reads at most max bytes of a regular file (error when larger, missing or not a regular file);
	// default: non-blocking, no-follow handle read.
	ReadFile func(p string, max int) (string, error)
	// Stat follows links like fs.statSync; default os.Stat.
	Stat       func(p string) (StatInfo, error)
	Now        func() float64
	NoFsAccess bool // JS fsAccess:false
}

var errTooBig = errors.New("project: file too large or not a regular file")

// readGitFile reads a tiny .git pointer/HEAD or a reflog by handle: fstat on the open handle for type and size.
func readGitFile(p string, max int) (string, error) {
	if max <= 0 {
		return "", errTooBig
	}
	f, err := os.OpenFile(p, openFlags, 0)
	if err != nil {
		return "", err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return "", err
	}
	if !st.Mode().IsRegular() || st.Size() > int64(max) {
		return "", errTooBig
	}
	buf, err := io.ReadAll(io.LimitReader(f, int64(max)+1))
	if err != nil {
		return "", err
	}
	if len(buf) > max {
		return "", errTooBig
	}
	return string(buf), nil
}

func osStat(p string) (StatInfo, error) {
	st, err := os.Stat(p)
	if err != nil {
		return StatInfo{}, err
	}
	return StatInfo{IsDir: st.IsDir(), IsFile: st.Mode().IsRegular()}, nil
}

var driveRe = regexp.MustCompile(`^[A-Za-z]:[\\/]`)

// MakeProject is makeProject(root): key `<basename>#<6 hex of sha256(root)>`. A Windows drive letter is upper-cased
// first, so C:\Repo and c:\Repo give one key.
func MakeProject(root string) Project {
	id := root
	if driveRe.MatchString(root) {
		id = strings.ToUpper(root[:1]) + root[1:]
	}
	name := filepath.Base(id)
	if name == "." || name == "/" || name == `\` || name == "" {
		name = id // a drive root (C:\ vs c:\) must not split by its name either
	}
	sum := sha256.Sum256([]byte(id))
	return Project{Key: name + "#" + hex.EncodeToString(sum[:])[:6], Name: name, Root: root}
}

func isJSSpace(r rune) bool {
	switch r {
	case ' ', '\t', '\n', '\v', '\f', '\r', 0xa0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff:
		return true
	}
	return r >= 0x2000 && r <= 0x200a
}

func jsTrim(s string) string { return strings.TrimFunc(s, isJSSpace) }

var detachedRe = regexp.MustCompile(`^[0-9a-fA-F]{7,64}$`)

// ParseHead is parseHead(text): the branch of a HEAD file ("" = JS null).
func ParseHead(text string) string {
	t := jsTrim(text)
	if t == "" {
		return ""
	}
	if strings.HasPrefix(t, "ref:") {
		ref := jsTrim(t[4:])
		b := ""
		if strings.HasPrefix(ref, "refs/heads/") {
			b = ref[len("refs/heads/"):]
		} else {
			b = strings.TrimPrefix(ref, "refs/")
		}
		if b == "" {
			return ""
		}
		return jsx.Head(b, 200)
	}
	if detachedRe.MatchString(t) {
		return "@" + t[:7]
	}
	return ""
}

var gitdirRe = regexp.MustCompile(`(?m)^gitdir:\s*(.+)\s*$`)

// resolvePath is path.resolve(dir, p).
func resolvePath(dir, p string) string {
	if filepath.IsAbs(p) {
		return filepath.Clean(p)
	}
	return filepath.Join(dir, p)
}

type ttlEntry[V any] struct {
	v  V
	at float64
}

// ttlLRU is a Map with insertion-order LRU and a TTL; get refreshes recency.
type ttlLRU[V any] struct {
	m   lmap[string, ttlEntry[V]]
	max int
	ttl float64
	now func() float64
}

func (c *ttlLRU[V]) get(k string) (V, bool) {
	e, ok := c.m.get(k)
	var zero V
	if !ok {
		return zero, false
	}
	age := c.now() - e.at
	if age > c.ttl || age < 0 { // age < 0: the clock stepped back, the entry's age is unknown
		c.m.del(k)
		return zero, false
	}
	c.m.toBack(k)
	return e.v, true
}

func (c *ttlLRU[V]) set(k string, v V) {
	c.m.del(k)
	c.m.set(k, ttlEntry[V]{v: v, at: c.now()})
	if c.m.len() > c.max {
		c.m.dropOldest()
	}
}

type optStr struct {
	s  string
	ok bool
}

// Resolver is createProjectResolver. Not safe for concurrent use (the app serializes calls).
type Resolver struct {
	guard    func(id, p string) error
	readFile func(p string, max int) (string, error)
	stat     func(p string) (StatInfo, error)
	now      func() float64
	fs       bool
	projects ttlLRU[Project]
	branches ttlLRU[optStr]
	reflogs  ttlLRU[optStr]
	gitdirs  lmap[string, string] // root -> directory holding HEAD (bounded with the project cache)
}

// New is createProjectResolver(o).
func New(o Options) *Resolver {
	r := &Resolver{guard: o.Guard, readFile: o.ReadFile, stat: o.Stat, now: o.Now, fs: !o.NoFsAccess}
	if r.guard == nil {
		env := o.Env
		r.guard = func(id, p string) error { return safe.AssertReadable(id, p, env) }
	}
	if r.readFile == nil {
		r.readFile = readGitFile
	}
	if r.stat == nil {
		r.stat = osStat
	}
	if r.now == nil {
		r.now = jsx.NowMs
	}
	clock := func() (t float64) {
		defer func() {
			if recover() != nil {
				t = jsx.NowMs()
			}
		}()
		return r.now()
	}
	r.projects = ttlLRU[Project]{max: maxEntries, ttl: projectTTLMs, now: clock}
	r.branches = ttlLRU[optStr]{max: maxEntries, ttl: branchTTLMs, now: clock}
	r.reflogs = ttlLRU[optStr]{max: maxReflogEntries, ttl: reflogTTLMs, now: clock}
	return r
}

// safeStat is a guarded stat: ok=false on denial, missing file or any error.
func (r *Resolver) safeStat(p string) (st StatInfo, ok bool) {
	defer func() {
		if recover() != nil {
			ok = false
		}
	}()
	if r.guard("project-git", p) != nil {
		return StatInfo{}, false
	}
	st, err := r.stat(p)
	return st, err == nil
}

func (r *Resolver) safeRead(p string) (t string, ok bool) {
	defer func() {
		if recover() != nil {
			ok = false
		}
	}()
	if r.guard("project-git", p) != nil {
		return "", false
	}
	t, err := r.readFile(p, GitFileMax)
	if err != nil || jsx.Len(t) > 8192 {
		return "", false
	}
	return t, true
}

func (r *Resolver) safeReadReflog(p string) (t string, ok bool) {
	defer func() {
		if recover() != nil {
			ok = false
		}
	}()
	if r.guard("project-reflog", p) != nil {
		return "", false
	}
	t, err := r.readFile(p, ReflogFileMax)
	if err != nil || len(t) > ReflogFileMax && jsx.Len(t) > ReflogFileMax {
		return "", false
	}
	return t, true
}

func (r *Resolver) remember(root, gitdir string) {
	r.gitdirs.del(root)
	r.gitdirs.set(root, gitdir)
	if r.gitdirs.len() > maxEntries {
		r.gitdirs.dropOldest()
	}
}

func (r *Resolver) walk(cwd string) (string, bool) {
	dir := cwd
	for i := 0; i < maxDepth; i++ {
		g := filepath.Join(dir, ".git")
		if st, ok := r.safeStat(g); ok {
			if st.IsDir {
				r.remember(dir, g)
				return dir, true
			}
			if st.IsFile {
				if txt, ok := r.safeRead(g); ok {
					if m := gitdirRe.FindStringSubmatch(txt); m != nil {
						r.remember(dir, resolvePath(dir, jsTrim(m[1])))
						return dir, true
					}
				}
			}
		}
		up := filepath.Dir(dir)
		if up == dir {
			break
		}
		dir = up
	}
	return "", false
}

// ResolveProject is resolveProject(cwd): nil for bad input (empty, NUL, relative). Returns a fresh copy.
func (r *Resolver) ResolveProject(cwd string) (p *Project) {
	defer func() {
		if recover() != nil {
			p = nil
		}
	}()
	if cwd == "" || strings.ContainsRune(cwd, 0) || !filepath.IsAbs(cwd) {
		return nil
	}
	cwdN := filepath.Clean(cwd)
	if hit, ok := r.projects.get(cwdN); ok {
		c := hit
		return &c
	}
	root := cwdN
	if r.fs {
		if w, ok := r.walk(cwdN); ok {
			root = w
		}
	}
	pr := MakeProject(root)
	r.projects.set(cwdN, pr)
	c := pr
	return &c
}

// gitdirFor is the gitdir of a root: remembered from ResolveProject, else detected from `.git`.
func (r *Resolver) gitdirFor(root string) string {
	if g, ok := r.gitdirs.get(root); ok {
		return g
	}
	gitdir := filepath.Join(root, ".git")
	if st, ok := r.safeStat(gitdir); ok {
		if st.IsFile {
			txt, _ := r.safeRead(gitdir)
			if m := gitdirRe.FindStringSubmatch(txt); m != nil {
				gitdir = resolvePath(root, jsTrim(m[1]))
			}
		}
		r.remember(root, gitdir)
	}
	return gitdir
}

// ResolveBranch is resolveBranch(root, hint): ok=false is JS null.
func (r *Resolver) ResolveBranch(root, hint string) (b string, ok bool) {
	defer func() {
		if recover() != nil {
			b, ok = "", false
		}
	}()
	if h := jsTrim(hint); h != "" {
		return jsx.Head(h, 200), true
	}
	if !r.fs || root == "" {
		return "", false
	}
	if c, hit := r.branches.get(root); hit {
		return c.s, c.ok
	}
	var res optStr
	if txt, ok := r.safeRead(filepath.Join(r.gitdirFor(root), "HEAD")); ok {
		if h := ParseHead(txt); h != "" {
			res = optStr{h, true}
		}
	}
	r.branches.set(root, res)
	return res.s, res.ok
}

// ReadReflog is readReflog(root): the raw reflog text (`<gitdir>/logs/HEAD`) or ok=false. The root is only used to
// locate the file and is never part of the result. Cached 15 s per root.
func (r *Resolver) ReadReflog(root string) (t string, ok bool) {
	defer func() {
		if recover() != nil {
			t, ok = "", false
		}
	}()
	if !r.fs || root == "" || strings.ContainsRune(root, 0) || !filepath.IsAbs(root) {
		return "", false
	}
	if c, hit := r.reflogs.get(root); hit {
		return c.s, c.ok
	}
	var res optStr
	res.s, res.ok = r.safeReadReflog(filepath.Join(r.gitdirFor(root), "logs", "HEAD"))
	r.reflogs.set(root, res)
	return res.s, res.ok
}
