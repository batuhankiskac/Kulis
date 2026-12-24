// Package harness is the one table of the agent harnesses Kulis knows: name, colour, the files that may be read, the
// folders Kulis must never write to, and what else differs per harness (see All in table.go).
//
// The table only opens paths. Everything that closes them stays in internal/safe and cannot be expressed here: the
// denied names, the check of what a symlink leads to, the denied sqlite tables and columns, and the few ids that may
// read one credential file. A leaf package: safe, the store and the adapters all import it.
package harness

import (
	"path/filepath"

	"kulis/internal/jsx"
)

// Env is the environment paths are resolved in. Platform uses these names: darwin | linux | win32.
type Env struct {
	Home     string
	Platform string
	Vars     map[string]string // only the variables of EnvVarNames
	Now      float64           // epoch ms at the time of the call
}

// Var returns a non-empty path variable or "".
func (e Env) Var(name string) string { return e.Vars[name] }

// path is the variable when it is an absolute path, else "".
func (e Env) path(name string) string {
	if v := e.Var(name); jsx.IsAbs(v) {
		return v
	}
	return ""
}

// pathOr is the variable when it is an absolute path, else a folder below the home folder.
func (e Env) pathOr(name string, fallback ...string) string {
	if v := e.path(name); v != "" {
		return v
	}
	return filepath.Join(append([]string{e.Home}, fallback...)...)
}

// Area is a set of folders and which files below them may be read.
type Area struct {
	Dirs func(Env) []string
	// Accept gets the path below the folder, split into its parts (at least one).
	Accept func(rel []string) bool
	// Flat: only files directly in the folder, whose path must be spelled exactly like it (safe compares strings then,
	// where Windows would otherwise ignore case).
	Flat bool
	// Aux marks files read on demand. The other areas hold sessions: they are walked and watched.
	Aux bool
}

// Spec is one harness.
type Spec struct {
	ID         string // lowercase; also the harness field of its events
	Label      string
	Color      string // #rrggbb
	Confidence string // "verified" | "from docs" | ..., shown in health
	Areas      []Area
	EnvVars    []string // the variables Areas reads, besides sharedEnvVars
	HomeDirs   []string // slash paths below the home folder that belong to the agent: Kulis never writes there
	Tables     []string // sqlite tables that may be read, besides the ones safe allows everybody
	Commands   []string // command names that start it (spawn detection)
	// StartMarkers: its "tool started" records prove that a call began, so an unstarted call means "awaiting approval".
	StartMarkers bool
}

// Dirs lists the folders that hold sessions.
func (s Spec) Dirs(env Env) []string { return s.dirs(env, false) }

// AllDirs lists every folder that is read from.
func (s Spec) AllDirs(env Env) []string { return s.dirs(env, true) }

func (s Spec) dirs(env Env, aux bool) []string {
	var out []string
	for _, a := range s.Areas {
		if aux || !a.Aux {
			out = append(out, a.Dirs(env)...)
		}
	}
	return out
}

var byID = func() map[string]Spec {
	m := make(map[string]Spec, len(All))
	for _, s := range All {
		m[s.ID] = s
	}
	return m
}()

// Get returns the harness with that id.
func Get(id string) (Spec, bool) {
	s, ok := byID[id]
	return s, ok
}

// EnvVarNames lists every environment variable that may change where a harness is looked for.
func EnvVarNames() []string {
	out := append([]string(nil), sharedEnvVars...)
	for _, s := range All {
		out = append(out, s.EnvVars...)
	}
	return out
}
