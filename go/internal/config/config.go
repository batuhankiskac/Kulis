// Package config is the port of src/core/config.js: it resolves which notes folder (the "vault") Kulis may show in
// the Brain view.
//
// Sources, in order of precedence: the `--vault <path>` CLI flag, then ~/.config/kulis/vault.json
// ({"path": "...", "hidePrivate": false}). The server is GET-only, so no endpoint can choose or change the vault.
//
// Invariants: read-only (stat/lstat/realpath/read only); never panics; the file is capped at 64 KB; the flag is
// never persisted; a leading `~` expands against the injected home directory. `hidePrivate` is read from the file
// even when the flag names the path (it is a display preference). A config file that exists but cannot be read
// fails closed: private notes stay hidden.
package config

import (
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"unicode"

	"kulis/internal/jsx"
	"kulis/internal/safe"
)

// MaxBytes is CONFIG_MAX_BYTES.
const MaxBytes = 64 * 1024

// Failure reasons.
const (
	ReasonNone        = "none"
	ReasonBadJSON     = "bad_json"
	ReasonUnreadable  = "unreadable"
	ReasonNotAbsolute = "not_absolute"
	ReasonNotFound    = "not_found"
	ReasonNotDir      = "not_dir"
	ReasonTooLarge    = "too_large"
)

// VaultConfig is readVaultConfig()'s result: {connected:true, root, hidePrivate} or {connected:false, reason}.
type VaultConfig struct {
	Connected   bool
	Root        string
	HidePrivate bool
	Reason      string
}

// Map is the JS object shape (only the keys the JS sets).
func (v VaultConfig) Map() map[string]any {
	if v.Connected {
		return map[string]any{"connected": true, "root": v.Root, "hidePrivate": v.HidePrivate}
	}
	return map[string]any{"connected": false, "reason": v.Reason}
}

// MarshalJSON writes the JS object shape.
func (v VaultConfig) MarshalJSON() ([]byte, error) { return json.Marshal(v.Map()) }

func isJSSpace(r rune) bool  { return r != 0x85 && (r == 0xFEFF || unicode.IsSpace(r)) }
func jsTrim(s string) string { return strings.TrimFunc(s, isJSSpace) }

func expandHome(p, home string) string {
	if p == "~" {
		if home != "" {
			return home
		}
		return p
	}
	if home != "" && (strings.HasPrefix(p, "~/") || strings.HasPrefix(p, `~\`)) {
		return filepath.Join(home, p[2:])
	}
	return p
}

// resolveRoot validates a configured path: the realpath of a directory, or a failure reason.
func resolveRoot(raw any, home string) (root, reason string) {
	s, ok := raw.(string)
	if !ok || jsTrim(s) == "" {
		return "", ReasonNone
	}
	p := expandHome(jsTrim(s), home)
	if !safe.IsAbs(p) {
		return "", ReasonNotAbsolute
	}
	real, err := filepath.EvalSymlinks(p)
	if err != nil {
		return "", ReasonNotFound
	}
	if abs, err := filepath.Abs(real); err == nil {
		real = abs
	}
	st, err := os.Stat(real)
	if err != nil {
		return "", ReasonNotFound
	}
	if !st.IsDir() {
		return "", ReasonNotDir
	}
	return real, ""
}

// danglingOnPath: the deepest existing component of file (itself or an ancestor) is a symlink whose target is
// gone. The user set a config up there; it is just not reachable now.
func danglingOnPath(file string) bool {
	for p := file; ; p = filepath.Dir(p) {
		if st, err := os.Lstat(p); err == nil {
			if st.Mode()&fs.ModeSymlink == 0 {
				return false
			}
			_, err := os.Stat(p)
			return err != nil
		}
		if filepath.Dir(p) == p {
			return false
		}
	}
}

// readFile reads and parses the config file: the object, or a reason ("none" for a missing file).
func readFile(file string) (map[string]any, string) {
	st, err := os.Stat(file)
	if err != nil {
		// Only a file that is not there counts as no config; anything else (EACCES, ELOOP, a link whose target is
		// gone) is a config the user set up but Kulis cannot read: it fails closed.
		if !errors.Is(err, fs.ErrNotExist) && !errors.Is(err, syscall.ENOTDIR) {
			return nil, ReasonUnreadable
		}
		if danglingOnPath(file) {
			return nil, ReasonUnreadable
		}
		return nil, ReasonNone
	}
	if !st.Mode().IsRegular() {
		return nil, ReasonUnreadable
	}
	if st.Size() > MaxBytes {
		return nil, ReasonTooLarge
	}
	b, err := os.ReadFile(file)
	if err != nil {
		return nil, ReasonBadJSON
	}
	if len(b) >= 3 && b[0] == 0xEF && b[1] == 0xBB && b[2] == 0xBF { // tolerate a UTF-8 BOM
		b = b[3:]
	}
	var v any
	if jsx.ParseJSON(b, &v) != nil {
		return nil, ReasonBadJSON
	}
	m, ok := v.(map[string]any)
	if !ok || m == nil {
		return nil, ReasonBadJSON
	}
	return m, ""
}

// Options are readVaultConfig's: Home, OverridePath (replaces Home/.config/kulis/vault.json) and Flag (--vault).
type Options struct {
	Home, OverridePath, Flag string
}

var truthy = regexp.MustCompile(`(?i)^(true|yes|on|1)$`)

// ReadVaultConfig is readVaultConfig({home, overridePath, flag}). Never panics.
func ReadVaultConfig(o Options) (res VaultConfig) {
	defer func() {
		if recover() != nil {
			res = VaultConfig{Reason: ReasonBadJSON}
		}
	}()
	file := o.OverridePath
	if file == "" && o.Home != "" {
		file = filepath.Join(o.Home, ".config", "kulis", "vault.json")
	}
	var data map[string]any
	reason := ReasonNone
	if file != "" {
		data, reason = readFile(file)
	}
	// A config file that exists but cannot be read fails closed: private notes stay hidden. "true"/"yes"/1 typed
	// instead of true still mean hide: a typo must not show private notes.
	var hidePrivate bool
	if data != nil {
		switch hp := data["hidePrivate"].(type) {
		case bool:
			hidePrivate = hp
		case float64:
			hidePrivate = hp == 1
		case string:
			hidePrivate = truthy.MatchString(jsTrim(hp))
		}
	} else {
		hidePrivate = reason != ReasonNone
	}
	if jsTrim(o.Flag) != "" {
		if root, why := resolveRoot(o.Flag, o.Home); root != "" {
			return VaultConfig{Connected: true, Root: root, HidePrivate: hidePrivate}
		} else {
			return VaultConfig{Reason: why}
		}
	}
	if data == nil {
		return VaultConfig{Reason: reason}
	}
	if root, why := resolveRoot(data["path"], o.Home); root != "" {
		return VaultConfig{Connected: true, Root: root, HidePrivate: hidePrivate}
	} else {
		return VaultConfig{Reason: why}
	}
}
