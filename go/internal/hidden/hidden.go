// Package hidden: permanent hidden projects (read-only config, matching filter)
// and pure archive scrubbers.
//
// Invariants:
//   - Config lives in ~/.config/kulis/hidden.json (manual, read-only like budget.json) or a passed OverridePath.
//     LoadConfig requires a regular non-symlink file <= 64 KB, tolerates a BOM, is silent when missing and never
//     panics. Error/warning strings never contain paths or file contents.
//   - Projects match by trimmed, case-insensitive basename (a project key `<name>#<hex6>` matches its name too).
//     Paths must be absolute, contain no NUL, are normalized platform-independently (forward slashes, resolved
//     dots, no trailing slash) and match case-insensitively at a directory boundary only.
//   - Filters never panic; malformed input never unlocks anything (unknown -> not hidden).
//   - FilterArchivedStats/FilterSessionArchive are pure: they never mutate input, always return copies and fail
//     closed on malformed sections. When a hidden project had activity on a day, that day's archived model cells
//     are dropped as a whole (they aggregate across projects). Records naming a hidden project are dropped.
package hidden

import (
	"errors"
	"io/fs"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"kulis/internal/jsx"
	"kulis/internal/nfc"

	"kulis/internal/safe"
)

const (
	maxConfigBytes = 64 * 1024
	maxProjects    = 100
	maxPaths       = 50
	clippedChars   = 100 // the archives keep at least this much of a longer project name (120 or 200 units, then trimmed)
)

// Config is a normalized hidden config ({projects, paths}).
type Config struct {
	Projects []string `json:"projects"`
	Paths    []string `json:"paths"`
}

func emptyConfig() Config { return Config{Projects: []string{}, Paths: []string{}} }

// Map is the JSON view {projects, paths}.
func (c Config) Map() map[string]any {
	p := make([]any, len(c.Projects))
	for i, v := range c.Projects {
		p[i] = v
	}
	q := make([]any, len(c.Paths))
	for i, v := range c.Paths {
		q[i] = v
	}
	return map[string]any{"projects": p, "paths": q}
}

// foldKey is the match key of a name or path: NFC first (macOS file names can be decomposed while the config is typed
// composed, so a hidden project was shown), then case-insensitive; dotted capital I and final sigma fold to their
// plain letters.
func foldKey(s string) string {
	return strings.ReplaceAll(strings.ToLower(nfc.String(s)), "\u03c2", "\u03c3")
}

var keySuffix = regexp.MustCompile(`(?i)#[0-9a-f]{6}$`)

// projectBase is the lowercased project basename; it strips the archive project-key suffix `<name>#<hex6>`.
func projectBase(v string) string {
	s := jsx.Trim(v)
	if s == "" {
		return ""
	}
	s = strings.ReplaceAll(s, `\`, "/")
	parts := strings.Split(s, "/")
	for i := len(parts) - 1; i >= 0; i-- {
		if parts[i] != "" {
			s = parts[i]
			break
		}
	}
	s = jsx.Trim(keySuffix.ReplaceAllString(s, ""))
	return foldKey(s)
}

var (
	driveAbs  = regexp.MustCompile(`^[A-Za-z]:/`)
	driveRoot = regexp.MustCompile(`^[A-Za-z]:/$`)
	absStart  = regexp.MustCompile(`^(/|[A-Za-z]:/)`)
)

func trimTrailingSlashes(s string) string {
	for len(s) > 0 && s[len(s)-1] == '/' {
		s = s[:len(s)-1]
	}
	return s
}

// normalizePath normalizes a filesystem path platform-independently; "" for relative/empty/NUL input. The
// result is never cut: a shortened path matches nothing, so what it hides would be shown.
func normalizePath(p string) string {
	s := jsx.Trim(p)
	if s == "" || strings.Contains(s, "\x00") {
		return ""
	}
	s = strings.ReplaceAll(safe.PlainPath(s), `\`, "/")
	drive := ""
	if driveAbs.MatchString(s) {
		drive = strings.ToUpper(s[:1]) + ":"
		s = s[2:]
		if !strings.HasPrefix(s, "/") {
			s = "/" + s
		}
	} else if !strings.HasPrefix(s, "/") {
		return ""
	}
	norm := path.Clean(s)
	out := norm
	if drive != "" {
		out = drive + norm
	}
	if out != "/" && !driveRoot.MatchString(out) {
		out = trimTrailingSlashes(out)
	}
	if !absStart.MatchString(out) {
		return ""
	}
	return out
}

var lowerDriveRoot = regexp.MustCompile(`^[a-z]:/$`)

func pathCovers(prefix, target string) bool {
	if prefix == "/" {
		return strings.HasPrefix(target, "/")
	}
	if lowerDriveRoot.MatchString(prefix) {
		return target == prefix[:2] || strings.HasPrefix(target, prefix)
	}
	return target == prefix || strings.HasPrefix(target, prefix+"/")
}

// NormalizeConfig is normalizeHiddenConfig(raw): raw is {projects, paths} (map[string]any or Config), a bare
// projects array ([]any), or nil.
func NormalizeConfig(raw any) (config Config, warnings []string) {
	warnings = []string{}
	config = emptyConfig()
	defer func() {
		if recover() != nil {
			config = emptyConfig()
		}
	}()
	if c, ok := raw.(Config); ok {
		raw = c.Map()
	}
	var projectsRaw, pathsRaw any
	switch x := raw.(type) {
	case nil:
		return config, warnings
	case []any:
		projectsRaw = x
	case map[string]any:
		if x == nil {
			return config, warnings
		}
		projectsRaw, pathsRaw = x["projects"], x["paths"]
	default:
		return config, append(warnings, "hidden config must be an object or array; using empty config")
	}

	if projectsRaw != nil {
		list, ok := projectsRaw.([]any)
		if !ok {
			warnings = append(warnings, "projects must be an array; ignored")
		} else {
			seen := map[string]bool{}
			capped := false
			for i, item := range list {
				s, ok := item.(string)
				if !ok {
					warnings = append(warnings, "projects["+strconv.Itoa(i)+"] is not a string; ignored")
					continue
				}
				display := jsx.Trim(s)
				base := projectBase(display)
				if base == "" {
					warnings = append(warnings, "projects["+strconv.Itoa(i)+"] is empty; ignored")
					continue
				}
				if len(config.Projects) >= maxProjects {
					if !capped {
						warnings = append(warnings, "projects is capped at "+strconv.Itoa(maxProjects)+" entries; extra entries ignored")
						capped = true
					}
					continue
				}
				if seen[base] {
					continue
				}
				seen[base] = true
				config.Projects = append(config.Projects, display)
			}
		}
	}

	if pathsRaw != nil {
		list, ok := pathsRaw.([]any)
		if !ok {
			warnings = append(warnings, "paths must be an array; ignored")
		} else {
			seen := map[string]bool{}
			capped := false
			for i, item := range list {
				s, ok := item.(string)
				if !ok {
					warnings = append(warnings, "paths["+strconv.Itoa(i)+"] is not a string; ignored")
					continue
				}
				norm := normalizePath(s)
				if norm == "" {
					warnings = append(warnings, "paths["+strconv.Itoa(i)+"] must be an absolute path; ignored")
					continue
				}
				if len(config.Paths) >= maxPaths {
					if !capped {
						warnings = append(warnings, "paths is capped at "+strconv.Itoa(maxPaths)+" entries; extra entries ignored")
						capped = true
					}
					continue
				}
				key := foldKey(norm)
				if seen[key] {
					continue
				}
				seen[key] = true
				config.Paths = append(config.Paths, norm)
			}
		}
	}
	return config, warnings
}

// LoadResult is loadHiddenConfig()'s {config, warnings, error}; Error "" is JS null.
type LoadResult struct {
	Config   Config
	Warnings []string
	Error    string
}

// LoadOptions: OverridePath wins over Home/.config/kulis/hidden.json.
type LoadOptions struct {
	OverridePath string
	Home         string
}

// LoadConfig is loadHiddenConfig(): read-only bounded loader. Never panics.
func LoadConfig(o LoadOptions) (res LoadResult) {
	fail := func(msg string) LoadResult {
		return LoadResult{Config: emptyConfig(), Warnings: []string{msg}, Error: msg}
	}
	defer func() {
		if recover() != nil {
			res = fail("hidden config could not be loaded; using empty config")
		}
	}()
	file := ""
	if o.OverridePath != "" {
		file = o.OverridePath
	} else if o.Home != "" {
		file = filepath.Join(safe.KulisStateDir(o.Home), "hidden.json")
	}
	if file == "" {
		return LoadResult{Config: emptyConfig(), Warnings: []string{}}
	}
	b, err := safe.ReadConfigFile(file, maxConfigBytes, false)
	switch {
	case errors.Is(err, fs.ErrNotExist):
		return LoadResult{Config: emptyConfig(), Warnings: []string{}}
	case errors.Is(err, safe.ErrNotRegular):
		return fail("hidden config must be a regular file; using empty config")
	case errors.Is(err, safe.ErrTooLarge):
		return fail("hidden config exceeds " + strconv.Itoa(maxConfigBytes/1024) + " KB; using empty config")
	case err != nil:
		return fail("hidden config could not be read; using empty config")
	}
	parsed, err := jsx.ParseJSONText(b)
	if err != nil {
		return fail("hidden config is not valid JSON; using empty config")
	}
	switch x := parsed.(type) {
	case []any:
	case map[string]any:
		if x == nil {
			return fail("hidden config must be a JSON object or array; using empty config")
		}
	default:
		return fail("hidden config must be a JSON object or array; using empty config")
	}
	cfg, warnings := NormalizeConfig(parsed)
	return LoadResult{Config: cfg, Warnings: warnings}
}

// Filter is createHiddenFilter()'s result. Safe for concurrent reads.
type Filter struct {
	projects  map[string]bool
	paths     []string // lowercased normalized prefixes
	pathBases map[string]bool
	// HiddenCount is the number of configured projects plus paths.
	HiddenCount int
}

// NewFilter is createHiddenFilter(config): config is anything NormalizeConfig accepts.
func NewFilter(config any) *Filter {
	normalized, _ := NormalizeConfig(config)
	f := &Filter{projects: map[string]bool{}, pathBases: map[string]bool{}}
	for _, p := range normalized.Projects {
		if b := projectBase(p); b != "" {
			f.projects[b] = true
		}
	}
	for _, p := range normalized.Paths {
		if n := normalizePath(p); n != "" {
			f.paths = append(f.paths, foldKey(n))
		}
		// Pathless archives only carry project names/keys: match their final path component fail-closed so a
		// hidden path also scrubs historical rows for a repo with that basename.
		if b := projectBase(p); b != "" {
			f.pathBases[b] = true
		}
	}
	f.HiddenCount = len(normalized.Projects) + len(normalized.Paths)
	return f
}

// AlsoPath hides one more path: another spelling of a configured one (the target of a symbolic link). It does not count
// in HiddenCount. Not for concurrent use with the queries.
func (f *Filter) AlsoPath(p string) {
	n := normalizePath(p)
	if n == "" || slices.Contains(f.paths, foldKey(n)) {
		return
	}
	f.paths = append(f.paths, foldKey(n))
	if b := projectBase(n); b != "" {
		f.pathBases[b] = true
	}
}

// IsHiddenProject reports whether a project name or key names a hidden project.
func (f *Filter) IsHiddenProject(name string) bool {
	if f == nil {
		return false
	}
	b := projectBase(name)
	return b != "" && f.projects[b]
}

// IsHiddenCwd reports whether an absolute cwd is under a hidden path or has a hidden project basename.
func (f *Filter) IsHiddenCwd(cwd string) bool {
	if f == nil {
		return false
	}
	norm := normalizePath(cwd)
	if norm == "" {
		return false
	}
	lower := foldKey(norm)
	for _, prefix := range f.paths {
		if pathCovers(prefix, lower) {
			return true
		}
	}
	b := projectBase(norm)
	return b != "" && f.projects[b]
}

var cutKeySuffix = regexp.MustCompile(`#[0-9a-f]{0,5}$`)

// IsHiddenArchiveName is IsHiddenProject plus the basenames of hidden paths (for pathless archive rows). A long name
// may be the start of a longer one: it is hidden when a hidden name begins with it.
func (f *Filter) IsHiddenArchiveName(name string) bool {
	if f == nil {
		return false
	}
	b := projectBase(name)
	if b == "" {
		return false
	}
	if f.projects[b] || f.pathBases[b] {
		return true
	}
	if jsx.Len(name) < clippedChars || strings.ContainsAny(name, `/\`) {
		return false
	}
	b = cutKeySuffix.ReplaceAllString(b, "")
	_, last := utf8.DecodeLastRuneInString(b)
	b = b[:len(b)-last] // the cut may have split the last letter
	for _, names := range []map[string]bool{f.projects, f.pathBases} {
		for h := range names {
			if strings.HasPrefix(h, b) {
				return true
			}
		}
	}
	return false
}

// archived is IsHiddenArchiveName for a value read from an archive; anything but a string is not hidden.
func (f *Filter) archived(v any) bool {
	s, _ := v.(string)
	return f.IsHiddenArchiveName(s)
}
