// Package safe ports src/adapters/safe.js: the central read-safety policy for every adapter and for the core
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

	"kulis/internal/adapters"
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

const (
	gitFileMax    = 4096
	reflogFileMax = 512 * 1024
)

var worktreeName = regexp.MustCompile(`^[A-Za-z0-9._+@,=-]{1,128}$`)

func base(p string) string { return filepath.Base(p) }
func dir(p string) string  { return filepath.Dir(p) }

func isProjectGitPath(p string) bool {
	if !IsAbs(p) {
		return false
	}
	b := base(p)
	if b == ".git" {
		return true
	}
	if b != "HEAD" {
		return false
	}
	d := dir(p)
	if base(d) == ".git" {
		return true
	}
	wt := dir(d)
	return base(wt) == "worktrees" && base(dir(wt)) == ".git" && worktreeName.MatchString(base(d))
}

func isAllowedProjectGit(abs string) bool {
	if !isProjectGitPath(abs) || strings.ContainsRune(abs, 0) {
		return false
	}
	lst, err := os.Lstat(abs)
	if err != nil {
		return true
	}
	m := lst.Mode()
	if m&os.ModeSymlink != 0 || !(IsRegular(lst) || m.IsDir()) {
		return false
	}
	if !m.IsDir() && lst.Size() > gitFileMax {
		return false
	}
	real, err := realpath(abs)
	if err != nil {
		return false
	}
	return isProjectGitPath(real)
}

func isProjectReflogPath(p string) bool {
	if !IsAbs(p) || strings.ContainsRune(p, 0) {
		return false
	}
	if base(p) != "HEAD" {
		return false
	}
	logs := dir(p)
	if base(logs) != "logs" {
		return false
	}
	gitdir := dir(logs)
	if base(gitdir) == ".git" {
		return true
	}
	wt := dir(gitdir)
	return base(wt) == "worktrees" && base(dir(wt)) == ".git" && worktreeName.MatchString(base(gitdir))
}

func isAllowedProjectReflog(abs string) bool {
	if !isProjectReflogPath(abs) {
		return false
	}
	lst, err := os.Lstat(abs)
	if err != nil {
		return true
	}
	if lst.Mode()&os.ModeSymlink != 0 || !IsRegular(lst) {
		return false
	}
	if lst.Size() > reflogFileMax {
		return false
	}
	real, err := realpath(abs)
	if err != nil {
		return false
	}
	return isProjectReflogPath(real)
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
	return rel != "" && !strings.HasPrefix(rel, "..") && !IsAbs(rel)
}

// ext is path.extname(p).toLowerCase(): a leading dot starts a name, not an extension (".jsonl" has none).
func ext(p string) string {
	return strings.ToLower(filepath.Ext(strings.TrimLeft(filepath.Base(p), ".")))
}

type rule func(p, home string, env adapters.Env) bool

var nameDigitsJSON = regexp.MustCompile(`^\d+\.json$`)
var ompReadyName = regexp.MustCompile(`^\d{1,10}\.ready$`)

var rules map[string]rule

func init() {
	rules = map[string]rule{
		"claude": func(p, home string, _ adapters.Env) bool {
			projects := filepath.Join(home, ".claude", "projects")
			sessions := filepath.Join(home, ".claude", "sessions")
			if IsInside(projects, p) {
				if ext(p) == ".jsonl" {
					return true
				}
				rel := strings.Split(relative(projects, p), string(filepath.Separator))
				return len(rel) == 5 && rel[2] == "workflows" && rel[3] == "scripts" && ext(p) == ".js"
			}
			if dir(p) == sessions {
				return nameDigitsJSON.MatchString(base(p))
			}
			return false
		},
		"omp": func(p, home string, _ adapters.Env) bool {
			sessions := filepath.Join(home, ".omp", "agent", "sessions")
			db := filepath.Join(home, ".omp", "agent", "agent.db")
			if IsInside(sessions, p) {
				return ext(p) == ".jsonl"
			}
			if dir(p) == filepath.Join(home, ".omp", "debug") { // start markers: {pid, startedAt}
				return ompReadyName.MatchString(base(p))
			}
			return p == db || p == db+"-wal" || p == db+"-shm"
		},
		"codex": func(p, home string, _ adapters.Env) bool {
			for _, d := range []string{"sessions", "archived_sessions"} {
				if IsInside(filepath.Join(home, ".codex", d), p) {
					return ext(p) == ".jsonl"
				}
			}
			return false
		},
		"vibe": func(p, home string, _ adapters.Env) bool {
			root := filepath.Join(home, ".vibe", "logs", "session")
			if !IsInside(root, p) {
				return false
			}
			for _, part := range strings.Split(relative(root, p), string(filepath.Separator)) {
				if part == "active" {
					return false
				}
			}
			b := strings.ToLower(base(p))
			if strings.HasSuffix(b, ".lock.json") || strings.HasPrefix(b, ".") {
				return false
			}
			return ext(p) == ".json" || ext(p) == ".jsonl"
		},
		"claude-account": func(p, home string, _ adapters.Env) bool {
			return p == filepath.Join(home, ".claude.json")
		},
		"claude-credentials": func(p, home string, _ adapters.Env) bool {
			return p == filepath.Join(home, ".claude", ".credentials.json")
		},
		"codex-auth": func(p, home string, _ adapters.Env) bool {
			return p == filepath.Join(home, ".codex", "auth.json")
		},
		"omp-auth-db": func(p, home string, _ adapters.Env) bool {
			return p == filepath.Join(home, ".omp", "agent", "agent.db")
		},
		"project-git":    func(p, _ string, _ adapters.Env) bool { return isProjectGitPath(p) },
		"project-reflog": func(p, _ string, _ adapters.Env) bool { return isProjectReflogPath(p) },
		"agy": func(p, home string, _ adapters.Env) bool {
			b := filepath.Join(home, ".gemini", "antigravity")
			return IsInside(filepath.Join(b, "conversations"), p) || IsInside(filepath.Join(b, "brain"), p)
		},
	}
	for id, spec := range AdapterSpecs {
		spec := spec
		rules[id] = func(p, home string, env adapters.Env) bool {
			e := env
			e.Home = home
			for _, root := range spec.Roots(e) {
				if IsInside(root, p) && spec.Accept(strings.Split(relative(root, p), string(filepath.Separator))) {
					return true
				}
			}
			return false
		}
	}
}

// ---------------------------------------------------------------- env-aware roots (newer adapters)

var vscodeApps = []string{"Code", "Code - Insiders", "VSCodium", "Cursor", "Windsurf"}

// envPath is env.vars[name] when it is an absolute path, else "".
func envPath(env adapters.Env, name string) string {
	v := env.Var(name)
	if v != "" && IsAbs(v) {
		return v
	}
	return ""
}

// XDG are the XDG base dirs.
type XDG struct{ Data, Config, State string }

// XdgDirs returns the XDG base dirs for env (spec defaults under env.Home).
func XdgDirs(env adapters.Env) XDG {
	home := env.Home
	or := func(v, d string) string {
		if v != "" {
			return v
		}
		return d
	}
	return XDG{
		Data:   or(envPath(env, "XDG_DATA_HOME"), filepath.Join(home, ".local", "share")),
		Config: or(envPath(env, "XDG_CONFIG_HOME"), filepath.Join(home, ".config")),
		State:  or(envPath(env, "XDG_STATE_HOME"), filepath.Join(home, ".local", "state")),
	}
}

// VscodeGlobalStorageDirs are the VS Code-family User/globalStorage directories for env.Platform.
func VscodeGlobalStorageDirs(env adapters.Env) []string {
	out := make([]string, 0, len(vscodeApps))
	for _, app := range vscodeApps {
		switch env.Platform {
		case "darwin":
			out = append(out, filepath.Join(env.Home, "Library", "Application Support", app, "User", "globalStorage"))
		case "win32":
			ad := envPath(env, "APPDATA")
			if ad == "" {
				ad = filepath.Join(env.Home, "AppData", "Roaming")
			}
			out = append(out, filepath.Join(ad, app, "User", "globalStorage"))
		default:
			out = append(out, filepath.Join(XdgDirs(env).Config, app, "User", "globalStorage"))
		}
	}
	return out
}

func fromVar(env adapters.Env, name string, fallback ...string) string {
	if v := envPath(env, name); v != "" {
		return v
	}
	return filepath.Join(append([]string{env.Home}, fallback...)...)
}

func dbName(stem string) *regexp.Regexp {
	return regexp.MustCompile(`(?i)^` + stem + `(-[a-z0-9]+)?\.db(-wal|-shm)?$`)
}

var (
	taskID        = regexp.MustCompile(`^[A-Za-z0-9_-]{4,80}$`)
	geminiName    = regexp.MustCompile(`\.jsonl?$`)
	droidSettings = regexp.MustCompile(`(?i)^[0-9a-f-]{8,}\.settings\.json$`)
	ampThread     = regexp.MustCompile(`(?i)^T-[0-9a-f-]+\.json$`)
	opencodeDB    = dbName("opencode")
	kiloDB        = dbName("kilo")
	gooseDB       = regexp.MustCompile(`^sessions\.db(-wal|-shm)?$`)
)

// Spec is one data-driven adapter's roots + file rule (JS ADAPTER_SPECS entry).
type Spec struct {
	Roots  func(env adapters.Env) []string
	Accept func(rel []string) bool
}

func last(rel []string) string { return rel[len(rel)-1] }

// AdapterSpecs is the data-driven allowlist for the adapters added after the first five.
var AdapterSpecs = map[string]Spec{
	"pi": {
		Roots: func(env adapters.Env) []string {
			if v := envPath(env, "PI_CODING_AGENT_SESSION_DIR"); v != "" {
				return []string{v}
			}
			return []string{filepath.Join(fromVar(env, "PI_CODING_AGENT_DIR", ".pi", "agent"), "sessions")}
		},
		Accept: func(rel []string) bool { return len(rel) == 2 && strings.HasSuffix(rel[1], ".jsonl") },
	},
	"qwen": {
		Roots: func(env adapters.Env) []string {
			b := envPath(env, "QWEN_RUNTIME_DIR")
			if b == "" {
				b = fromVar(env, "QWEN_HOME", ".qwen")
			}
			return []string{filepath.Join(b, "projects")}
		},
		Accept: func(rel []string) bool {
			return len(rel) == 3 && rel[1] == "chats" && strings.HasSuffix(rel[2], ".jsonl")
		},
	},
	"gemini": {
		Roots: func(env adapters.Env) []string {
			return []string{filepath.Join(fromVar(env, "GEMINI_CLI_HOME", ".gemini"), "tmp")}
		},
		Accept: func(rel []string) bool {
			return len(rel) >= 3 && len(rel) <= 4 && rel[1] == "chats" && geminiName.MatchString(last(rel))
		},
	},
	"copilot": {
		Roots: func(env adapters.Env) []string {
			return []string{filepath.Join(fromVar(env, "COPILOT_HOME", ".copilot"), "session-state")}
		},
		Accept: func(rel []string) bool { return len(rel) == 2 && rel[1] == "events.jsonl" },
	},
	"droid": {
		Roots: func(env adapters.Env) []string {
			return []string{filepath.Join(fromVar(env, "FACTORY_DIR", ".factory"), "sessions")}
		},
		Accept: func(rel []string) bool {
			return len(rel) == 2 && (strings.HasSuffix(rel[1], ".jsonl") || droidSettings.MatchString(rel[1]))
		},
	},
	"amp": {
		Roots:  func(env adapters.Env) []string { return []string{filepath.Join(XdgDirs(env).Data, "amp", "threads")} },
		Accept: func(rel []string) bool { return len(rel) == 1 && ampThread.MatchString(rel[0]) },
	},
	"opencode": {
		Roots:  func(env adapters.Env) []string { return []string{filepath.Join(XdgDirs(env).Data, "opencode")} },
		Accept: func(rel []string) bool { return len(rel) == 1 && opencodeDB.MatchString(rel[0]) },
	},
	"goose": {
		Roots: func(env adapters.Env) []string {
			out := []string{filepath.Join(XdgDirs(env).Data, "goose", "sessions")}
			if v := envPath(env, "GOOSE_PATH_ROOT"); v != "" {
				out = append(out, filepath.Join(v, "data", "sessions"))
			}
			return out
		},
		Accept: func(rel []string) bool { return len(rel) == 1 && gooseDB.MatchString(rel[0]) },
	},
	"cline": {
		Roots: func(env adapters.Env) []string {
			var out []string
			for _, d := range VscodeGlobalStorageDirs(env) {
				out = append(out, filepath.Join(d, "saoudrizwan.claude-dev", "tasks"))
			}
			dd := envPath(env, "CLINE_DATA_DIR")
			if dd == "" {
				dd = filepath.Join(fromVar(env, "CLINE_DIR", ".cline"), "data")
			}
			return append(out, filepath.Join(dd, "sessions"))
		},
		Accept: func(rel []string) bool {
			return len(rel) == 2 && taskID.MatchString(rel[0]) && (rel[1] == "ui_messages.json" || rel[1] == "task_metadata.json" || rel[1] == rel[0]+".json" || rel[1] == rel[0]+".messages.json")
		},
	},
	"roo": {
		Roots: func(env adapters.Env) []string {
			var out []string
			for _, d := range VscodeGlobalStorageDirs(env) {
				out = append(out, filepath.Join(d, "rooveterinaryinc.roo-cline", "tasks"))
			}
			return out
		},
		Accept: func(rel []string) bool {
			return len(rel) == 2 && (rel[1] == "ui_messages.json" || rel[1] == "history_item.json")
		},
	},
	"kilo": {
		Roots: func(env adapters.Env) []string {
			out := []string{filepath.Join(XdgDirs(env).Data, "kilo")}
			for _, d := range VscodeGlobalStorageDirs(env) {
				out = append(out, filepath.Join(d, "kilocode.kilo-code", "tasks"))
			}
			return out
		},
		Accept: func(rel []string) bool {
			return (len(rel) == 1 && kiloDB.MatchString(rel[0])) || (len(rel) == 2 && (rel[1] == "ui_messages.json" || rel[1] == "history_item.json"))
		},
	},
}

// rootDirs: directories (relative to home) each legacy RULES entry reads from; used by the symlink re-check.
var rootDirs = map[string][][]string{
	"claude":         {{".claude", "projects"}, {".claude", "sessions"}},
	"omp":            {{".omp", "agent", "sessions"}, {".omp", "agent"}, {".omp", "debug"}},
	"codex":          {{".codex", "sessions"}, {".codex", "archived_sessions"}},
	"vibe":           {{".vibe", "logs", "session"}},
	"agy":            {{".gemini", "antigravity", "conversations"}, {".gemini", "antigravity", "brain"}},
	"claude-account": {{}},
}

func lexicalRoots(id, homeAbs string, env adapters.Env) []string {
	if dirs, ok := rootDirs[id]; ok {
		out := make([]string, 0, len(dirs))
		for _, rel := range dirs {
			out = append(out, filepath.Join(append([]string{homeAbs}, rel...)...))
		}
		return out
	}
	spec, ok := AdapterSpecs[id]
	if !ok {
		return nil
	}
	e := env
	e.Home = homeAbs
	return spec.Roots(e)
}

// AdapterRoots are the roots an adapter reads (so adapters' roots() and the allowlist never disagree).
func AdapterRoots(id string, env adapters.Env) (out []string) {
	defer func() {
		if recover() != nil {
			out = nil
		}
	}()
	return lexicalRoots(id, resolve(env.Home), env)
}

// IsAllowedPath reports whether adapter id may read p (deny rules first, then the per-adapter allowlist and a
// symlink re-check of the real target).
func IsAllowedPath(id, p string, env adapters.Env) (ok bool) {
	defer func() {
		if recover() != nil {
			ok = false
		}
	}()
	if id == "project-git" {
		return IsAbs(p) && !strings.ContainsRune(p, 0) && isAllowedProjectGit(resolve(p))
	}
	if id == "project-reflog" {
		return IsAbs(p) && !strings.ContainsRune(p, 0) && isAllowedProjectReflog(resolve(p))
	}
	exact := exactIDAllowed[id]
	if (!exact && IsDeniedPath(p)) || (exact && (strings.ContainsRune(p, 0) || p == "")) {
		return false
	}
	home := env.Home
	if home == "" {
		return false
	}
	r, has := rules[id]
	if !has {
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
func AssertReadable(id, p string, env adapters.Env) error {
	if !IsAllowedPath(id, p, env) {
		return denied("kulis: read denied for " + id + ":" + filepath.Base(p))
	}
	return nil
}

// ---------------------------------------------------------------- Kulis' own state (the ONLY write target)

// KulisStateDir is <home>/.config/kulis.
func KulisStateDir(home string) string { return filepath.Join(resolve(home), ".config", "kulis") }

var agentDirs = [][]string{{".claude"}, {".omp"}, {".gemini"}, {".codex"}, {".vibe"}, {".claude.json"}}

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
		for _, parts := range agentDirs {
			ad := filepath.Join(append([]string{root}, parts...)...)
			if x == ad || IsInside(ad, x) {
				return true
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

// IsAbs is Node's path.isAbsolute for the host: on Windows a rooted path without a drive ("/x", "\x") counts as
// absolute too, which filepath.IsAbs does not accept.
func IsAbs(p string) bool {
	if filepath.IsAbs(p) {
		return true
	}
	return runtime.GOOS == "windows" && p != "" && (p[0] == '/' || p[0] == '\\')
}
