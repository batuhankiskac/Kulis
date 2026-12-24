// Package safe: the central read-safety policy for every adapter and for the core
// reader (path deny/allow rules, the only write targets, sqlite table/column guards) plus small shared helpers
// (clip, toMs, walkFiles, spawn detection). Nothing here writes, locks or opens agent data.
package safe

import (
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"

	"kulis/internal/harness"
	"kulis/internal/jsx"
)

// ErrDenied is the sentinel behind every refusal (JS err.code === 'KULIS_DENIED'): errors.Is(err, ErrDenied).
var ErrDenied = errors.New("kulis: denied")

// DeniedError carries the refusal message; it matches ErrDenied with errors.Is.
type DeniedError struct{ Msg string }

func (e *DeniedError) Error() string        { return e.Msg }
func (e *DeniedError) Is(target error) bool { return target == ErrDenied }

// IsDenied reports whether err is a KULIS_DENIED refusal.
func IsDenied(err error) bool { return errors.Is(err, ErrDenied) }

func denied(msg string) error { return &DeniedError{Msg: msg} }

// ---------------------------------------------------------------- deny rules

var deniedBasename = []*regexp.Regexp{
	regexp.MustCompile(`\.key$`),
	regexp.MustCompile(`^auth`),
	regexp.MustCompile(`credential`),
	regexp.MustCompile(`oauth`),
	regexp.MustCompile(`cache\.json$`),
	regexp.MustCompile(`^whoami`),
	regexp.MustCompile(`^config.*\.(toml|json)$`),
	regexp.MustCompile(`^\.env`),
	regexp.MustCompile(`\.(pem|p12|pfx)$`),
	regexp.MustCompile(`^id_(rsa|dsa|ecdsa|ed25519)`),
}

var deniedSegment = map[string]bool{"credentials": true, ".credentials": true, "oauth": true, ".ssh": true, ".gnupg": true, ".aws": true}

// splitParts is p.split(/[\\/]+/).filter(Boolean).
func splitParts(p string) []string {
	return strings.FieldsFunc(p, func(r rune) bool { return r == '/' || r == '\\' })
}

// IsDeniedPath is true when the path points at something secret-bearing. Pure string check.
func IsDeniedPath(p string) bool {
	if p == "" || strings.ContainsRune(p, 0) {
		return true
	}
	parts := splitParts(p)
	base := ""
	if len(parts) > 0 {
		base = strings.ToLower(parts[len(parts)-1])
	}
	for _, re := range deniedBasename {
		if re.MatchString(base) {
			return true
		}
	}
	for i := 0; i < len(parts)-1; i++ {
		if deniedSegment[strings.ToLower(parts[i])] {
			return true
		}
	}
	return false
}

// ---------------------------------------------------------------- allowlist

var exactIDAllowed = map[string]bool{"claude-credentials": true, "codex-auth": true, "omp-auth-db": true}

// The size caps of a .git pointer or HEAD file, and of a reflog.
const (
	GitFileMax    = 4096
	ReflogFileMax = 512 * 1024
)

var worktreeName = regexp.MustCompile(`^[A-Za-z0-9._+@,=-]{1,128}$`)

func base(p string) string { return filepath.Base(p) }
func dir(p string) string  { return filepath.Dir(p) }

// isGitDir: <repo>/.git or <repo>/.git/worktrees/<name>.
func isGitDir(d string) bool {
	if base(d) == ".git" {
		return true
	}
	wt := dir(d)
	return base(wt) == "worktrees" && base(dir(wt)) == ".git" && worktreeName.MatchString(base(d))
}

// gitRule is what may be read of any repository on the disk.
type gitRule struct {
	shape  func(p string) bool
	folder bool // a folder of that shape may be looked at
	max    int64
}

var gitRules = map[string]gitRule{
	"project-git": {func(p string) bool { return base(p) == ".git" || base(p) == "HEAD" && isGitDir(dir(p)) }, true, GitFileMax},
	"project-reflog": {func(p string) bool {
		return base(p) == "HEAD" && base(dir(p)) == "logs" && isGitDir(dir(dir(p)))
	}, false, ReflogFileMax},
}

func (g gitRule) allows(abs string) bool {
	if !g.shape(abs) {
		return false
	}
	lst, err := os.Lstat(abs)
	if err != nil {
		return true
	}
	if lst.IsDir() {
		if !g.folder {
			return false
		}
	} else if lst.Mode()&os.ModeSymlink != 0 || !IsRegular(lst) || lst.Size() > g.max {
		return false
	}
	real, err := realpath(abs)
	return err == nil && g.shape(real)
}

// resolve is path.resolve(p).
func resolve(p string) string {
	a, err := filepath.Abs(p)
	if err != nil {
		return filepath.Clean(p)
	}
	return a
}

// relative is path.relative(from, to) ("" when equal; never fails like Node's).
func relative(from, to string) string {
	r, err := filepath.Rel(resolve(from), resolve(to))
	if err != nil {
		return to
	}
	if r == "." {
		return ""
	}
	return r
}

// IsInside is the JS isInside(root, p): p is strictly below root.
func IsInside(root, p string) bool {
	rel := relative(root, p)
	return rel != "" && !strings.HasPrefix(rel, "..") && !jsx.IsAbs(rel)
}

type rule func(p, home string, env harness.Env) bool

func homeFile(parts ...string) rule {
	return func(p, home string, _ harness.Env) bool {
		return p == filepath.Join(append([]string{home}, parts...)...)
	}
}

// ownRules are the ids that are no harness: one file each, read by the account and credentials packages.
var ownRules = map[string]rule{
	"claude-account":     homeFile(".claude.json"),
	"claude-credentials": homeFile(".claude", ".credentials.json"),
	"codex-auth":         homeFile(".codex", "auth.json"),
	"omp-auth-db":        homeFile(".omp", "agent", "agent.db"),
}

// ruleOf is the allow rule of an id (nil = none). The ids above win, so the harness table cannot redefine them.
func ruleOf(id string) rule {
	if r, ok := ownRules[id]; ok {
		return r
	}
	spec, ok := harness.Get(id)
	if !ok {
		return nil
	}
	return func(p, home string, env harness.Env) bool {
		env.Home = home
		for _, a := range spec.Areas {
			for _, root := range a.Dirs(env) {
				if a.Flat {
					if dir(p) == root && a.Accept([]string{base(p)}) {
						return true
					}
				} else if IsInside(root, p) && a.Accept(strings.Split(relative(root, p), string(filepath.Separator))) {
					return true
				}
			}
		}
		return false
	}
}

func lexicalRoots(id, homeAbs string, env harness.Env) []string {
	if id == "claude-account" {
		return []string{homeAbs}
	}
	spec, _ := harness.Get(id)
	env.Home = homeAbs
	return spec.AllDirs(env)
}

// AdapterRoots are all the folders an adapter reads from.
func AdapterRoots(id string, env harness.Env) (out []string) {
	defer func() {
		if recover() != nil {
			out = nil
		}
	}()
	return lexicalRoots(id, resolve(env.Home), env)
}

// IsAllowedPath reports whether adapter id may read p (deny rules first, then the per-adapter allowlist and a
// symlink re-check of the real target).
func IsAllowedPath(id, p string, env harness.Env) (ok bool) {
	defer func() {
		if recover() != nil {
			ok = false
		}
	}()
	if g, ok := gitRules[id]; ok {
		return jsx.IsAbs(p) && !strings.ContainsRune(p, 0) && g.allows(resolve(p))
	}
	exact := exactIDAllowed[id]
	if (!exact && IsDeniedPath(p)) || (exact && (strings.ContainsRune(p, 0) || p == "")) {
		return false
	}
	home := env.Home
	if home == "" {
		return false
	}
	r := ruleOf(id)
	if r == nil {
		return false
	}
	abs := resolve(p)
	homeAbs := resolve(home)
	if !r(abs, homeAbs, env) {
		return false
	}
	real, err := realpath(abs)
	if err != nil {
		return true // nonexistent: nothing to follow
	}
	if !exact && runtime.GOOS == "windows" && strings.ContainsRune(real, '~') {
		// A short (8.3) name says nothing about the name it stands for.
		if long, err := CanonicalPath(real); err == nil && IsDeniedPath(long) {
			return false
		}
	}
	if real == abs {
		return true
	}
	if exact {
		return false
	}
	if IsDeniedPath(real) {
		return false
	}
	for _, lexRoot := range lexicalRoots(id, homeAbs, env) {
		realRoot, err := realpath(lexRoot)
		if err != nil {
			continue
		}
		if !IsInside(realRoot, real) {
			continue
		}
		mapped := filepath.Join(lexRoot, relative(realRoot, real))
		if !IsDeniedPath(mapped) && r(mapped, homeAbs, env) {
			return true
		}
	}
	return false
}

// AssertReadable returns a DeniedError unless p is allow-listed for the adapter. The message names only the
// adapter and the basename.
func AssertReadable(id, p string, env harness.Env) error {
	if !IsAllowedPath(id, p, env) {
		return denied("kulis: read denied for " + id + ":" + filepath.Base(p))
	}
	return nil
}

// ---------------------------------------------------------------- Kulis' own state (the ONLY write target)

// KulisStateDir is <home>/.config/kulis.
func KulisStateDir(home string) string { return filepath.Join(resolve(home), ".config", "kulis") }

func writeDenied(why, p string) error {
	return denied("kulis: write denied (" + why + "): " + filepath.Base(p))
}

// AssertKulisWritable refuses unless p is a plain file name directly inside KulisStateDir(home), the directory
// is not a symlink, and neither resolves into an agent data dir. Never creates anything.
func AssertKulisWritable(p, home string) error {
	if p == "" || strings.ContainsRune(p, 0) || home == "" {
		return writeDenied("bad path", p)
	}
	d := KulisStateDir(home)
	abs := resolve(p)
	if dir(abs) != d {
		return writeDenied("outside state dir", p)
	}
	homeAbs := resolve(home)
	inAgentDir := func(root, x string) bool {
		for _, h := range harness.All {
			for _, d := range h.HomeDirs {
				if ad := filepath.Join(root, filepath.FromSlash(d)); x == ad || IsInside(ad, x) {
					return true
				}
			}
		}
		return false
	}
	if inAgentDir(homeAbs, abs) {
		return writeDenied("agent dir", p)
	}
	if st, err := os.Lstat(d); err == nil {
		if st.Mode()&os.ModeSymlink != 0 || !st.IsDir() {
			return writeDenied("state dir is not a plain directory", p)
		}
		if real, err := realpath(d); err == nil {
			realHome := homeAbs
			if rh, err := realpath(homeAbs); err == nil {
				realHome = rh
			}
			if inAgentDir(realHome, real) {
				return writeDenied("agent dir", p)
			}
		}
	}
	if st, err := os.Lstat(abs); err == nil && st.Mode()&os.ModeSymlink != 0 {
		return writeDenied("symlink", p)
	}
	return nil
}

var claudeCredTmp = regexp.MustCompile(`^\.credentials\.json\.kulis-\d{1,10}\.tmp$`)

// AssertClaudeCredentialsWritable refuses unless p is exactly <home>/.claude/.credentials.json or its Kulis temp
// sibling, ~/.claude is a plain directory reached without any symlink, and p is not a symlink.
func AssertClaudeCredentialsWritable(p, home string) error {
	if p == "" || strings.ContainsRune(p, 0) || home == "" {
		return writeDenied("bad path", p)
	}
	d := filepath.Join(resolve(home), ".claude")
	abs := resolve(p)
	if dir(abs) != d {
		return writeDenied("outside ~/.claude", p)
	}
	b := base(abs)
	if b != ".credentials.json" && !claudeCredTmp.MatchString(b) {
		return writeDenied("not the credentials file", p)
	}
	st, err := os.Lstat(d)
	if err != nil {
		return writeDenied("~/.claude missing", p)
	}
	if st.Mode()&os.ModeSymlink != 0 || !st.IsDir() {
		return writeDenied("~/.claude is not a plain directory", p)
	}
	real, err := realpath(d)
	if err != nil {
		return writeDenied("~/.claude missing", p)
	}
	if real != d {
		return writeDenied("symlink on the path", p)
	}
	if st, err := os.Lstat(abs); err == nil && st.Mode()&os.ModeSymlink != 0 {
		return writeDenied("symlink", p)
	}
	return nil
}
