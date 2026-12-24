package limits

import (
	"bytes"
	"encoding/json"
	"errors"
	"io/fs"
	"maps"
	"os"
	"regexp"
	"slices"
	"strings"

	"kulis/internal/jsx"
)

// Config is loadLimitsConfig()'s result: the bundled limits.json merged with the user override.
// Providers holds the generic JSON provider objects by id; ProviderIDs is their key order (JS Object.entries).
type Config struct {
	Providers   map[string]any
	ProviderIDs []string
	Rates       []map[string]any
	Warnings    []string
	// Live is the merged network.live switch (nil = not set); Network the merged network switches (booleans only).
	Live    *bool
	Network map[string]bool
}

// LoadOptions are loadLimitsConfig's options ("" = no file).
type LoadOptions struct {
	BundledPath  string
	OverridePath string
}

// orderedObject decodes a JSON object keeping its key order. Values are generic encoding/json values.
func orderedObject(b []byte) ([]string, map[string]any, error) {
	dec := json.NewDecoder(bytes.NewReader(b))
	tok, err := dec.Token()
	if err != nil {
		return nil, nil, err
	}
	if d, ok := tok.(json.Delim); !ok || d != '{' {
		return nil, nil, errNotObject
	}
	var keys []string
	m := map[string]any{}
	for dec.More() {
		kt, err := dec.Token()
		if err != nil {
			return nil, nil, err
		}
		k, _ := kt.(string)
		var v any
		if err := dec.Decode(&v); err != nil {
			return nil, nil, err
		}
		if _, dup := m[k]; !dup {
			keys = append(keys, k)
		}
		m[k] = v
	}
	if _, err := dec.Token(); err != nil {
		return nil, nil, err
	}
	if dec.More() {
		return nil, nil, errors.New("trailing data")
	}
	return keys, m, nil
}

var errNotObject = errors.New("not a JSON object")

type fileCfg struct {
	top          map[string]any
	providerIDs  []string
	providers    map[string]any
	hasProviders bool
}

// LoadConfig is loadLimitsConfig({bundledPath, overridePath}). Never panics.
func LoadConfig(o LoadOptions) *Config {
	var warnings []string
	read := func(p, label string) fileCfg {
		if p == "" {
			return fileCfg{}
		}
		b, err := os.ReadFile(p)
		if err != nil {
			if !(errors.Is(err, fs.ErrNotExist) && label == "override") {
				warnings = append(warnings, label+" limits unreadable: "+errText(err))
			}
			return fileCfg{}
		}
		b = bytes.TrimPrefix(b, []byte("\uFEFF")) // a BOM (Notepad's UTF-8) is not a syntax error
		var v any
		if err := jsx.ParseJSON(b, &v); err != nil {
			warnings = append(warnings, label+" limits unreadable: "+errText(err))
			return fileCfg{}
		}
		top, ok := v.(map[string]any)
		if !ok {
			warnings = append(warnings, label+" limits ignored: not a JSON object")
			return fileCfg{}
		}
		f := fileCfg{top: top}
		if pv, ok := top["providers"].(map[string]any); ok {
			f.providers = pv
			f.hasProviders = true
			// key order of the providers object
			var raw struct {
				Providers json.RawMessage `json:"providers"`
			}
			if json.Unmarshal(b, &raw) == nil && len(raw.Providers) > 0 {
				if keys, _, err := orderedObject(raw.Providers); err == nil {
					f.providerIDs = keys
				}
			}
			if len(f.providerIDs) != len(pv) {
				f.providerIDs = slices.Sorted(maps.Keys(pv))
			}
		}
		return f
	}
	b := read(o.BundledPath, "bundled")
	ov := read(o.OverridePath, "override")

	c := &Config{Providers: map[string]any{}, Network: map[string]bool{}}
	add := func(id string, v any) {
		if _, ok := c.Providers[id]; !ok {
			c.ProviderIDs = append(c.ProviderIDs, id)
		}
		c.Providers[id] = v
	}
	for _, id := range b.providerIDs {
		add(id, b.providers[id])
	}
	for _, id := range ov.providerIDs {
		v, ok := ov.providers[id].(map[string]any)
		if !ok {
			continue
		}
		prev, _ := c.Providers[id].(map[string]any)
		merged := map[string]any{}
		for k, x := range prev {
			merged[k] = x
		}
		for k, x := range v {
			merged[k] = x
		}
		plans := map[string]any{}
		if pp, ok := prev["plans"].(map[string]any); ok {
			for k, x := range pp {
				plans[k] = x
			}
		}
		if vp, ok := v["plans"].(map[string]any); ok {
			for k, x := range vp {
				plans[k] = x
			}
		}
		merged["plans"] = plans
		add(id, merged)
	}

	rateIdx := map[string]int{}
	for _, f := range []fileCfg{b, ov} {
		list, _ := f.top["rates"].([]any)
		for _, x := range list {
			r, ok := x.(map[string]any)
			if !ok {
				continue
			}
			id, ok := r["id"].(string)
			pm := numOf(r["perMinute"])
			if !ok || !jsx.IsFinite(pm) || !(pm > 0) {
				continue
			}
			if i, seen := rateIdx[id]; seen {
				c.Rates[i] = r
			} else {
				rateIdx[id] = len(c.Rates)
				c.Rates = append(c.Rates, r)
			}
		}
	}

	// Network switches: per file network:{live,prices,status,claudeTokenRefresh} plus the shorthand top-level live;
	// the override file wins key by key. Only booleans count.
	netOf := func(f fileCfg) map[string]bool {
		out := map[string]bool{}
		n, _ := f.top["network"].(map[string]any)
		for _, k := range []string{"live", "prices", "status", "claudeTokenRefresh"} {
			if v, ok := n[k].(bool); ok {
				out[k] = v
			}
		}
		if _, ok := out["live"]; !ok {
			if v, ok := f.top["live"].(bool); ok {
				out["live"] = v
			}
		}
		return out
	}
	for _, f := range []fileCfg{b, ov} {
		for k, v := range netOf(f) {
			c.Network[k] = v
		}
	}
	if v, ok := c.Network["live"]; ok {
		c.Live = &v
	}
	c.Warnings = warnings
	if c.Warnings == nil {
		c.Warnings = []string{}
	}
	return c
}

func errText(err error) string {
	var pe *fs.PathError
	if errors.As(err, &pe) {
		return pe.Err.Error() // no path in the message
	}
	return err.Error()
}

// Switches is resolveNetworkSwitches()'s result.
type Switches struct {
	Live   bool `json:"live"`
	Prices bool `json:"prices"`
	Status bool `json:"status"`
}

var envOffRe = regexp.MustCompile(`(?i)^(0|false|off|no)$`)

func envOff(env map[string]string, k string) bool {
	if env == nil {
		return false
	}
	v, ok := env[k]
	return ok && envOffRe.MatchString(strings.TrimSpace(v))
}

// ResolveNetworkSwitches is resolveNetworkSwitches({config, env, demo}): which network features are on, all true by
// default. demo and KULIS_NET=0 turn all three off; KULIS_LIVE_LIMITS=0 turns live limits off; config
// network:{...} / live set each one. config may be nil. Pure.
func ResolveNetworkSwitches(config *Config, env map[string]string, demo bool) Switches {
	if demo || envOff(env, "KULIS_NET") {
		return Switches{}
	}
	var n map[string]bool
	var live *bool
	if config != nil {
		n = config.Network
		live = config.Live
	}
	pick := func(k string, shorthand *bool) bool {
		if v, ok := n[k]; ok {
			return v
		}
		if shorthand != nil {
			return *shorthand
		}
		return true
	}
	return Switches{
		Live:   pick("live", live) && !envOff(env, "KULIS_LIVE_LIMITS"),
		Prices: pick("prices", nil),
		Status: pick("status", nil),
	}
}

// ResolveClaudeTokenRefresh is resolveClaudeTokenRefresh({config, env, demo}): whether Kulis may renew an expired
// Claude Code login. On by default, but never without live limits; off with config network.claudeTokenRefresh:false
// or env KULIS_CLAUDE_TOKEN_REFRESH=0. Pure.
func ResolveClaudeTokenRefresh(config *Config, env map[string]string, demo bool) bool {
	if !ResolveNetworkSwitches(config, env, demo).Live {
		return false
	}
	if config != nil {
		if v, ok := config.Network["claudeTokenRefresh"]; ok && !v {
			return false
		}
	}
	return !envOff(env, "KULIS_CLAUDE_TOKEN_REFRESH")
}
