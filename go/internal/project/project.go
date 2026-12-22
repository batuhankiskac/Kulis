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
//   - The app calls the resolver under its lock, so a read that does not answer (a folder on a dead network share) is
//     given up after fsWait and counts as "not found"; see bounded.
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
	"sync"
	"time"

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
	// Unsure: the lookup was given up because the disk did not answer, so Root is only the cwd. Not to be remembered.
	Unsure bool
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
	// Wait bounds one filesystem call; default fsWait.
	Wait time.Duration
}

var errTooBig = errors.New("project: file too large or not a regular file")

// readGitFile reads a tiny .git pointer/HEAD or a reflog by handle: fstat on the open handle for type and size.
func readGitFile(p string, max int) (string, error) {
	if max <= 0 {
		return "", errTooBig
	}
	f, err := openGit(p)
	if err != nil {
		return "", err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return "", err
	}
	if !safe.IsRegular(st) || st.Size() > int64(max) {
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
	return StatInfo{IsDir: st.IsDir(), IsFile: safe.IsRegular(st)}, nil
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

// cleanAbs is path.resolve(p) of an absolute path. On Windows a path without a drive (/c/work from Git Bash) is on the
// current one, as in the project keys the Node server saved.
func cleanAbs(p string) string {
	if !filepath.IsAbs(p) {
		if a, err := filepath.Abs(p); err == nil {
			return a
		}
	}
	return filepath.Clean(p)
}

// resolvePath is path.resolve(dir, p).
func resolvePath(dir, p string) string {
	if safe.IsAbs(p) {
		return cleanAbs(p)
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

	wait    time.Duration
	stuckMu sync.Mutex
	stuck   map[string]bool // reads that were given up and still run
}

const (
	fsWait      = 2 * time.Second
	fsWaitMore  = 100 * time.Millisecond // while another read is stuck: the next one is probably on the same disk
	fsWaitLeast = 10 * time.Millisecond
)

// bounded runs one guarded read of p and waits for it only for a while: ok=false when it was given up. The read goes on
// in the background (a blocked system call cannot be cancelled); until it ends, p is not tried again, so at most one
// goroutine per path waits.
func bounded[T any](r *Resolver, p string, read func() T) (v T, ok bool) {
	r.stuckMu.Lock()
	wait := r.wait
	if n := len(r.stuck); n > 0 {
		// Shorter with every stuck read: with many folders on that disk the waits must not add up.
		wait = min(wait, max(fsWaitMore/time.Duration(n), fsWaitLeast))
	}
	again := r.stuck[p]
	r.stuckMu.Unlock()
	if again {
		return v, false
	}
	done := make(chan T, 1)
	ended := false
	go func() {
		var res T
		defer func() {
			_ = recover()
			r.stuckMu.Lock()
			ended = true
			delete(r.stuck, p)
			r.stuckMu.Unlock()
			done <- res
		}()
		res = read()
	}()
	t := time.NewTimer(wait)
	defer t.Stop()
	select {
	case v = <-done:
		return v, true
	case <-t.C:
	}
	r.stuckMu.Lock()
	defer r.stuckMu.Unlock()
	if !ended {
		r.stuck[p] = true
	}
	return v, false
}

// New is createProjectResolver(o).
func New(o Options) *Resolver {
	r := &Resolver{guard: o.Guard, readFile: o.ReadFile, stat: o.Stat, now: o.Now, fs: !o.NoFsAccess, wait: o.Wait, stuck: map[string]bool{}}
	if r.wait <= 0 {
		r.wait = fsWait
	}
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

type statRes struct {
	st StatInfo
	ok bool
}

// safeStat is a guarded stat: ok=false on denial, missing file or any error; answered=false when it was given up.
func (r *Resolver) safeStat(p string) (st StatInfo, ok, answered bool) {
	res, answered := bounded(r, p, func() statRes {
		if r.guard("project-git", p) != nil {
			return statRes{}
		}
		st, err := r.stat(p)
		return statRes{st, err == nil}
	})
	return res.st, res.ok, answered
}

func (r *Resolver) safeRead(p string) (t string, ok, answered bool) {
	res, answered := bounded(r, p, func() optStr {
		if r.guard("project-git", p) != nil {
			return optStr{}
		}
		t, err := r.readFile(p, GitFileMax)
		if err != nil || jsx.Len(t) > 8192 {
			return optStr{}
		}
		return optStr{t, true}
	})
	return res.s, res.ok, answered
}

func (r *Resolver) safeReadReflog(p string) (t string, ok bool) {
	res, _ := bounded(r, p, func() optStr {
		if r.guard("project-reflog", p) != nil {
			return optStr{}
		}
		t, err := r.readFile(p, ReflogFileMax)
		if err != nil || len(t) > ReflogFileMax && jsx.Len(t) > ReflogFileMax {
			return optStr{}
		}
		return optStr{t, true}
	})
	return res.s, res.ok
}

// Reachable reports whether cwd is a folder that can be looked at now. A project found for one that is not (deleted,
// moved, on a disk that is not there) is only a guess. Stat only: no content is read.
func (r *Resolver) Reachable(cwd string) bool {
	if !r.fs || cwd == "" || strings.ContainsRune(cwd, 0) || !safe.IsAbs(cwd) {
		return false
	}
	res, _ := bounded(r, cwd, func() statRes {
		st, err := r.stat(cwd)
		return statRes{st, err == nil}
	})
	return res.ok && res.st.IsDir
}

// RealPath is cwd with every symbolic link on it resolved, folders that are gone kept as they are written; "" when it
// cannot be told now (answered=false: the disk did not answer). Links are followed by name only: no content is read.
func (r *Resolver) RealPath(cwd string) (real string, answered bool) {
	if !r.fs || cwd == "" || strings.ContainsRune(cwd, 0) || !safe.IsAbs(cwd) {
		return "", true
	}
	return bounded(r, cwd, func() string { return safe.RealSpelling(cwd) })
}

// MainRepo is the folder of the repository that a worktree or submodule at root belongs to, "" for any other root, and
// twin the folder in it that root is another checkout of: main itself, or the place of the submodule. They are read from
// the `.git` pointer file, so they are found wherever the checkout itself is.
func (r *Resolver) MainRepo(root string) (main, twin string) {
	if !r.fs || root == "" {
		return "", ""
	}
	g := filepath.ToSlash(r.gitdirFor(root))
	if i := strings.Index(g, "/.git/"); i >= 0 { // <main>/.git/worktrees/<n>, <main>/.git/modules/<path>
		main = filepath.FromSlash(g[:i])
		in := strings.TrimPrefix(worktreeDir.ReplaceAllString(g[i+len("/.git"):], ""), "/modules/")
		return main, filepath.Join(main, filepath.FromSlash(strings.ReplaceAll(in, "/modules/", "/")))
	}
	i := strings.LastIndex(g, "/worktrees/")
	if i <= 0 || g == filepath.ToSlash(filepath.Join(root, ".git")) || // a repository of its own in a folder of that name
		strings.Contains(g[i+len("/worktrees/"):], "/") {
		return "", ""
	}
	common := g[:i] // a bare repository: <main>.git, or a dot folder next to its worktrees (<main>/.bare)
	if k := strings.LastIndex(common, "/"); k > 0 && strings.HasPrefix(common[k+1:], ".") {
		main = filepath.FromSlash(common[:k])
	} else {
		main = filepath.FromSlash(strings.TrimSuffix(common, ".git"))
	}
	return main, main
}

// worktreeDir is the part of a git folder's path that stands for a worktree: at its start (of the repository) or at its
// end (of a submodule).
var worktreeDir = regexp.MustCompile(`^/worktrees/[^/]+|/worktrees/[^/]+$`)

func (r *Resolver) remember(root, gitdir string) {
	r.gitdirs.del(root)
	r.gitdirs.set(root, gitdir)
	if r.gitdirs.len() > maxEntries {
		r.gitdirs.dropOldest()
	}
}

// walk returns the project root of cwd; answered=false when a read was given up (the folders above are on the same disk).
func (r *Resolver) walk(cwd string) (root string, ok, answered bool) {
	dir := cwd
	for i := 0; i < maxDepth; i++ {
		g := filepath.Join(dir, ".git")
		st, ok, answered := r.safeStat(g)
		if !answered {
			return "", false, false
		}
		if ok && st.IsDir {
			r.remember(dir, g)
			return dir, true, true
		}
		if ok && st.IsFile {
			txt, ok, answered := r.safeRead(g)
			if !answered {
				return "", false, false
			}
			if ok {
				if m := gitdirRe.FindStringSubmatch(txt); m != nil {
					r.remember(dir, resolvePath(dir, jsTrim(m[1])))
					return dir, true, true
				}
			}
		}
		up := filepath.Dir(dir)
		if up == dir {
			break
		}
		dir = up
	}
	return "", false, true
}

// ResolveProject is resolveProject(cwd): nil for bad input (empty, NUL, relative). Returns a fresh copy.
func (r *Resolver) ResolveProject(cwd string) (p *Project) {
	defer func() {
		if recover() != nil {
			p = nil
		}
	}()
	if cwd == "" || strings.ContainsRune(cwd, 0) || !safe.IsAbs(cwd) {
		return nil
	}
	cwdN := cleanAbs(safe.PlainPath(cwd))
	if hit, ok := r.projects.get(cwdN); ok {
		c := hit
		return &c
	}
	root, unsure := cwdN, false
	if r.fs {
		w, ok, answered := r.walk(cwdN)
		if ok {
			root = w
		}
		unsure = !answered
	}
	pr := MakeProject(root)
	pr.Unsure = unsure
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
	if st, ok, _ := r.safeStat(gitdir); ok {
		if st.IsFile {
			txt, _, answered := r.safeRead(gitdir)
			if !answered {
				return gitdir
			}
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
	if txt, ok, _ := r.safeRead(filepath.Join(r.gitdirFor(root), "HEAD")); ok {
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
	if !r.fs || root == "" || strings.ContainsRune(root, 0) || !safe.IsAbs(root) {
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
