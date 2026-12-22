// Package setupstatus is the port of src/core/setup-status.js: a read-only report on the optional agent workflow
// around Kulis (the Health view's Setup section).
//
// Invariants (same as the JS):
//   - Reads files only: no process is ever started, nothing is written. Helper CLIs are looked up by stat plus the
//     executable bit on each PATH entry, never by running them.
//   - Reads exactly one JSON file of its own accord, <home>/.claude/plugins/installed_plugins.json (regular file,
//     size capped), and lstat/realpath on <home>/.claude/workflows/team.js (target never read).
//   - Output carries only fixed labels, versions and fixed hint sentences: never an install path or a PATH entry.
//   - Never panics: every failure becomes a "missing" row.
package setupstatus

import (
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"

	"kulis/internal/jsx"
	"kulis/internal/safe"
)

// The plugin is named my-skills; the marketplace part of the key (my-skills@<marketplace>) is not pinned.
const (
	pluginPrefix = "my-skills@"
	maxJSON      = 256 * 1024
	minNode      = 24
)

var helpers = [][2]string{{"agy", "agy (Antigravity CLI)"}, {"omp", "omp (oh-my-pi CLI)"}, {"ffmpeg", "ffmpeg"}}

// FS is the file access readSetup uses (injectable for tests). Executable reports whether the current user may
// execute name (accessSync X_OK); it is never called on Windows.
type FS interface {
	Stat(name string) (fs.FileInfo, error)
	Lstat(name string) (fs.FileInfo, error)
	Realpath(name string) (string, error)
	ReadFile(name string) ([]byte, error)
	Executable(name string) error
}

type osFS struct{}

func (osFS) Stat(n string) (fs.FileInfo, error)  { return os.Stat(n) }
func (osFS) Lstat(n string) (fs.FileInfo, error) { return os.Lstat(n) }
func (osFS) Realpath(n string) (string, error)   { return safe.CanonicalPath(n) }
func (osFS) ReadFile(n string) ([]byte, error)   { return safe.ReadShared(n) }
func (osFS) Executable(n string) error           { return executable(n) }

// OSFS is the real file system.
var OSFS FS = osFS{}

func row(id, label, state, detail, hint string) map[string]any {
	return map[string]any{"id": id, "label": label, "state": state, "detail": detail, "hint": hint}
}

var verSplit = regexp.MustCompile(`[.+-]`)
var leadDigits = regexp.MustCompile(`^[0-9]+`)

func verParts(s string) []int {
	parts := verSplit.Split(s, -1)
	out := make([]int, len(parts))
	for i, p := range parts {
		if d := leadDigits.FindString(p); d != "" {
			n, err := strconv.Atoi(d)
			if err == nil {
				out[i] = n
			}
		}
	}
	return out
}

// cmpVersion is the numeric dotted-version compare; non-numeric parts count as 0.
func cmpVersion(a, b string) int {
	pa, pb := verParts(a), verParts(b)
	for i := 0; i < max(len(pa), len(pb)); i++ {
		x, y := 0, 0
		if i < len(pa) {
			x = pa[i]
		}
		if i < len(pb) {
			y = pb[i]
		}
		if d := x - y; d != 0 {
			return d
		}
	}
	return 0
}

var verClean = regexp.MustCompile(`[^0-9A-Za-z.+-]`)

// pluginVersion is the newest version of the skills plugin in installed_plugins.json (v2 array shape, v1
// object/array shapes); "" = not installed, "unknown" = installed without a version.
func pluginVersion(v any) string {
	root, ok := v.(map[string]any)
	if !ok {
		if _, isArr := v.([]any); !isArr {
			return ""
		}
	}
	pick := func(o any) []any {
		m, ok := o.(map[string]any)
		if !ok {
			return nil
		}
		keys := make([]string, 0, len(m))
		for k := range m {
			if strings.HasPrefix(k, pluginPrefix) {
				keys = append(keys, k)
			}
		}
		sort.Strings(keys)
		out := make([]any, len(keys))
		for i, k := range keys {
			out[i] = m[k]
		}
		return out
	}
	// v2 nests under "plugins"; a v1 file may keep the keys at the top.
	found := append(pick(root["plugins"]), pick(root)...)
	if len(found) == 0 {
		return ""
	}
	var list []any
	for _, e := range found {
		if a, ok := e.([]any); ok {
			list = append(list, a...)
		} else {
			list = append(list, e)
		}
	}
	best, seen := "", false
	for _, e := range list {
		switch x := e.(type) {
		case map[string]any:
			seen = true
			s, _ := x["version"].(string)
			v := verClean.ReplaceAllString(s, "")
			if len(v) > 32 {
				v = v[:32]
			}
			if v != "" && (best == "" || cmpVersion(v, best) > 0) {
				best = v
			}
		case []any:
			seen = true // an array is an object to the JS check; it has no version
		}
	}
	if !seen {
		return ""
	}
	if best == "" {
		return "unknown"
	}
	return best
}

func skillsRow(home string, f FS) (out map[string]any) {
	const hint = "Run install.sh in a terminal to install the skills plugin."
	const label = "Skills plugin"
	defer func() {
		if recover() != nil {
			out = row("skills", label, "missing", "plugin list unreadable", hint)
		}
	}()
	file := filepath.Join(home, ".claude", "plugins", "installed_plugins.json")
	if st, err := f.Stat(file); err == nil && (!safe.IsRegular(st) || st.Size() > maxJSON) {
		return row("skills", label, "missing", "plugin list unreadable", hint)
	}
	b, err := f.ReadFile(file)
	if err != nil {
		// Only a missing file means "not installed": a corrupt or unreadable list must not send the user to reinstall.
		if errors.Is(err, fs.ErrNotExist) {
			return row("skills", label, "missing", "not installed", hint)
		}
		return row("skills", label, "missing", "plugin list unreadable", hint)
	}
	if jsx.Len(string(b)) > maxJSON {
		return row("skills", label, "missing", "plugin list unreadable", hint)
	}
	var parsed any
	if json.Unmarshal(b, &parsed) != nil {
		return row("skills", label, "missing", "plugin list unreadable", hint)
	}
	v := pluginVersion(parsed)
	if v == "" {
		return row("skills", label, "missing", "not installed", hint)
	}
	if v == "unknown" {
		return row("skills", label, "ok", "installed", "")
	}
	return row("skills", label, "ok", "installed, version "+v, "")
}

func teamRow(home string, f FS) map[string]any {
	const label = "Team workflow"
	const hint = "Run install.sh in a terminal to link the team workflow (doctor.sh shows what is wrong)."
	link := filepath.Join(home, ".claude", "workflows", "team.js")
	lst, err := f.Lstat(link)
	if err != nil || lst == nil {
		return row("team", label, "missing", "not linked", hint)
	}
	if _, err := f.Realpath(link); err != nil {
		return row("team", label, "missing", "broken link", hint)
	}
	if lst.Mode()&fs.ModeSymlink != 0 {
		return row("team", label, "ok", "linked", "")
	}
	return row("team", label, "ok", "present", "")
}

var winAbs = regexp.MustCompile(`^([A-Za-z]:[\\/]|[\\/])`)

func winJoin(dir, name string) string {
	dir = strings.TrimRight(dir, `\/`)
	if dir == "" || strings.HasSuffix(dir, ":") {
		return dir + `\` + name
	}
	return strings.ReplaceAll(dir, "/", `\`) + `\` + name
}

func onPath(name, pathEnv string, f FS, platform, pathExt string) bool {
	// Windows has no executable bit: a helper is NAME plus one of PATHEXT's extensions (ffmpeg.exe, omp.cmd).
	win := platform == "win32"
	names := []string{name}
	sep := ":"
	if win {
		sep = ";"
		ext := pathExt
		if ext == "" {
			ext = ".COM;.EXE;.BAT;.CMD"
		}
		for _, e := range strings.Split(ext, ";") {
			if e != "" {
				names = append(names, name+e)
			}
		}
	}
	for _, raw := range strings.Split(pathEnv, sep) {
		dir := raw
		// Windows accepts a quoted entry ("C:\Program Files\ffmpeg\bin"); cmd.exe and CreateProcess strip the quotes.
		if win && len(raw) >= 2 && strings.HasPrefix(raw, `"`) && strings.HasSuffix(raw, `"`) {
			dir = raw[1 : len(raw)-1]
		}
		if dir == "" {
			continue
		}
		if win && !winAbs.MatchString(dir) || !win && !path.IsAbs(dir) {
			continue
		}
		for _, n := range names {
			var file string
			if win {
				file = winJoin(dir, n)
			} else {
				file = path.Join(dir, n)
			}
			if found(f, file, win) {
				return true
			}
		}
	}
	return false
}

func found(f FS, file string, win bool) (ok bool) {
	defer func() {
		if recover() != nil {
			ok = false
		}
	}()
	st, err := f.Stat(file)
	if err != nil || st == nil || !safe.IsRegular(st) {
		return false
	}
	if !win && f.Executable(file) != nil {
		return false
	}
	return true
}

var nodeMajor = regexp.MustCompile(`^v?([0-9]+)`)

func nodeRow(version string) map[string]any {
	major := 0
	if m := nodeMajor.FindStringSubmatch(version); m != nil {
		major, _ = strconv.Atoi(m[1])
	}
	shown := jsx.Head(strings.TrimPrefix(version, "v"), 24)
	if major >= minNode {
		return row("node", "Node.js", "ok", shown+" (needs >= "+strconv.Itoa(minNode)+")", "")
	}
	if shown == "" {
		shown = "unknown"
	}
	return row("node", "Node.js", "missing", shown+", needs >= "+strconv.Itoa(minNode),
		"Kulis needs Node "+strconv.Itoa(minNode)+" or newer; run doctor.sh in a terminal to check.")
}

// Platform is runtime.GOOS in the JS process.platform naming (win32 for windows).
func Platform() string {
	if runtime.GOOS == "windows" {
		return "win32"
	}
	return runtime.GOOS
}

// Options are readSetup's. Platform "" = this OS (JS names: linux, darwin, win32). NodeVersion is the version string
// the Node row reports (the JS passes process.versions.node). FS nil = OSFS.
type Options struct {
	Home, PathEnv, PathExt, Platform, NodeVersion string
	VaultConnected                                bool
	FS                                            FS
}

// ReadSetup is readSetup(): {rows:[{id,label,state,detail,hint}]} with state ok|missing|optional-missing.
func ReadSetup(o Options) map[string]any {
	f := o.FS
	if f == nil {
		f = OSFS
	}
	platform := o.Platform
	if platform == "" {
		platform = Platform()
	}
	rows := []any{skillsRow(o.Home, f), safeTeamRow(o.Home, f)}
	for _, h := range helpers {
		id, label := h[0], h[1]
		if onPath(id, o.PathEnv, f, platform, o.PathExt) {
			rows = append(rows, row(id, label, "ok", "found on PATH", ""))
		} else {
			rows = append(rows, row(id, label, "optional-missing", "not found on PATH", "Optional helper. Run doctor.sh in a terminal to see how to install "+id+"."))
		}
	}
	rows = append(rows, nodeRow(o.NodeVersion))
	if o.VaultConnected {
		rows = append(rows, row("vault", "Notes vault", "ok", "connected", ""))
	} else {
		rows = append(rows, row("vault", "Notes vault", "optional-missing", "not connected", `Optional. Start Kulis with --vault <folder> (or set "path" in vault.json); run install.sh in a terminal to set up a notes system.`))
	}
	return map[string]any{"rows": rows}
}

func safeTeamRow(home string, f FS) (out map[string]any) {
	defer func() {
		if recover() != nil {
			out = row("team", "Team workflow", "missing", "not linked", "Run install.sh in a terminal to link the team workflow (doctor.sh shows what is wrong).")
		}
	}()
	return teamRow(home, f)
}

// DemoSetup is demoSetup(): fixed synthetic rows for demo mode; reads nothing.
func DemoSetup() map[string]any {
	return map[string]any{"rows": []any{
		row("skills", "Skills plugin", "ok", "installed, version 1.0.0", ""),
		row("team", "Team workflow", "ok", "linked", ""),
		row("agy", "agy (Antigravity CLI)", "ok", "found on PATH", ""),
		row("omp", "omp (oh-my-pi CLI)", "optional-missing", "not found on PATH", "Optional helper. Run doctor.sh in a terminal to see how to install omp."),
		row("ffmpeg", "ffmpeg", "ok", "found on PATH", ""),
		row("node", "Node.js", "ok", "24.0.0 (needs >= 24)", ""),
		row("vault", "Notes vault", "ok", "connected", ""),
	}}
}
