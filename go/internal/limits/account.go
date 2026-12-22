package limits

import (
	"bytes"
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"kulis/internal/adapters"
	"kulis/internal/planning"
	"kulis/internal/safe"
)

// ---------------------------------------------------------------- small JS-like helpers

var nan = math.NaN()

func fin(v float64) bool { return !math.IsNaN(v) && !math.IsInf(v, 0) }

// numOf is JS num(v): the finite number v, else NaN (strings and other types are not numbers).
func numOf(v any) float64 {
	var f float64
	switch x := v.(type) {
	case float64:
		f = x
	case float32:
		f = float64(x)
	case int:
		f = float64(x)
	case int64:
		f = float64(x)
	case int32:
		f = float64(x)
	case *float64:
		if x == nil {
			return nan
		}
		f = *x
	case json.Number:
		g, err := x.Float64()
		if err != nil {
			return nan
		}
		f = g
	default:
		return nan
	}
	if !fin(f) {
		return nan
	}
	return f
}

// truthy reports JS truthiness of num(v) (finite and not 0).
func truthy(f float64) bool { return fin(f) && f != 0 }

func r1(x float64) float64 { return planning.JSRound(float64(x*10)) / 10 }
func r2(x float64) float64 { return planning.JSRound(float64(x*100)) / 100 }
func r4(x float64) float64 { return planning.JSRound(float64(x*1e4)) / 1e4 }

func norm(v any) string {
	s, ok := v.(string)
	if !ok {
		return ""
	}
	return strings.ToLower(strings.TrimSpace(s))
}

// nf is a JSON view of a number that may be null (NaN).
func nf(f float64) any {
	if !fin(f) {
		return nil
	}
	return f
}

func asMap(v any) map[string]any {
	m, _ := v.(map[string]any)
	return m
}

func sortedKeys(m map[string]any) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// parseISO is Date.parse for the ISO strings the readings carry; NaN when unparseable.
func parseISO(s string) float64 {
	if s == "" {
		return nan
	}
	for _, layout := range []string{time.RFC3339Nano, "2006-01-02T15:04:05.999999999", "2006-01-02T15:04:05.999999999Z07:00", "2006-01-02"} {
		if t, err := time.Parse(layout, s); err == nil {
			return float64(t.UnixMilli())
		}
	}
	return nan
}

// ---------------------------------------------------------------- Claude readings

// ClaudeWindow is one window of a Claude plan-usage reading. ResetsAt NaN = null; StartedAt NaN = absent.
type ClaudeWindow struct {
	Pct       float64
	ResetsAt  float64
	StartedAt float64
}

// Map is the JSON view ({pct, resetsAt, startedAt?}).
func (w ClaudeWindow) Map() map[string]any {
	m := map[string]any{"pct": w.Pct, "resetsAt": nf(w.ResetsAt)}
	if fin(w.StartedAt) {
		m["startedAt"] = w.StartedAt
	}
	return m
}

// ClaudeReading is an official Claude reading ({fetchedAtMs, windows, localShare, origin?}). LocalShare NaN =
// absent; Origin "" = absent ("live" for a live reading).
type ClaudeReading struct {
	FetchedAtMs float64
	Windows     map[string]ClaudeWindow
	LocalShare  float64
	Origin      string
}

// Map is the JSON view.
func (r *ClaudeReading) Map() map[string]any {
	if r == nil {
		return nil
	}
	ws := map[string]any{}
	for k, w := range r.Windows {
		ws[k] = w.Map()
	}
	m := map[string]any{"fetchedAtMs": r.FetchedAtMs, "windows": ws}
	if fin(r.LocalShare) {
		m["localShare"] = r.LocalShare
	}
	if r.Origin != "" {
		m["origin"] = r.Origin
	}
	return m
}

// Account is parseClaudeAccount()'s result: the rate-limit tier id ("" = null) and the cached reading.
type Account struct {
	Tier    string
	Reading *ClaudeReading
}

// Map is the JSON view ({tier, reading}).
func (a *Account) Map() map[string]any {
	if a == nil {
		return nil
	}
	m := map[string]any{"tier": nil, "reading": nil}
	if a.Tier != "" {
		m["tier"] = a.Tier
	}
	if a.Reading != nil {
		m["reading"] = a.Reading.Map()
	}
	return m
}

// MarshalJSON encodes the JS shape.
func (a *Account) MarshalJSON() ([]byte, error) { return json.Marshal(a.Map()) }

var tierRe = regexp.MustCompile(`(?i)^[a-z0-9_.-]{1,64}$`)

// ParseClaudeAccount is parseClaudeAccount(j): the parsed ~/.claude.json reduced to the plan-usage reading
// (numbers, timestamps) and the tier id. nil when there is neither.
func ParseClaudeAccount(j any) *Account {
	o := asMap(j)
	if o == nil {
		return nil
	}
	tier := ""
	if oa := asMap(o["oauthAccount"]); oa != nil {
		if s, ok := oa["organizationRateLimitTier"].(string); ok && tierRe.MatchString(s) {
			tier = s
		}
	}
	var reading *ClaudeReading
	c := asMap(o["cachedUsageUtilization"])
	if c != nil && truthy(numOf(c["fetchedAtMs"])) && asMap(c["utilization"]) != nil {
		u := asMap(c["utilization"])
		win := func(v any) *ClaudeWindow {
			w := asMap(v)
			if w == nil {
				return nil
			}
			p := numOf(w["utilization"])
			if !fin(p) {
				return nil
			}
			ra := nan
			if s, ok := w["resets_at"].(string); ok {
				ra = parseISO(s)
			}
			return &ClaudeWindow{Pct: math.Min(100, math.Max(0, p)), ResetsAt: ra, StartedAt: nan}
		}
		windows := map[string]ClaudeWindow{}
		five := win(u["five_hour"])
		seven := win(u["seven_day"])
		if five != nil {
			windows["five_hour"] = *five
		}
		bd := asMap(u["seven_day_breakdown"])
		if seven != nil {
			if bd != nil {
				if s, ok := bd["window_started_at"].(string); ok {
					if st := parseISO(s); fin(st) {
						seven.StartedAt = st
					}
				}
			}
			windows["seven_day"] = *seven
		}
		// Claude Code's share of the weekly usage: only that part can be matched against this machine's transcripts.
		localShare := 1.0
		var cc map[string]any
		if bd != nil {
			if rows, ok := bd["rows"].([]any); ok {
				for _, r := range rows {
					if m := asMap(r); m != nil && m["key"] == "claude_code" {
						cc = m
						break
					}
				}
			}
		}
		if cc != nil && fin(numOf(cc["percent_of_limit"])) && seven != nil && seven.Pct > 0 {
			localShare = math.Min(1, math.Max(0, numOf(cc["percent_of_limit"])/seven.Pct))
		} else if cc != nil && fin(numOf(cc["percent"])) {
			localShare = math.Min(1, math.Max(0, numOf(cc["percent"])/100))
		}
		if len(windows) > 0 {
			reading = &ClaudeReading{FetchedAtMs: numOf(c["fetchedAtMs"]), Windows: windows, LocalShare: r4(localShare)}
		}
	}
	if reading == nil && tier == "" {
		return nil
	}
	return &Account{Tier: tier, Reading: reading}
}

// AccountReaderOptions configure NewClaudeAccountReader.
type AccountReaderOptions struct {
	Home          string
	Env           *adapters.Env  // nil: {Home}
	MinIntervalMs *float64       // nil: 30000
	Now           func() float64 // nil: wall clock
}

const maxAccountBytes = 16 * 1024 * 1024

// NewClaudeAccountReader is createClaudeAccountReader({home, env, minIntervalMs, now}): a reader for
// <home>/.claude.json with an mtime cache. Goes through the path guard; refuses files over 16 MiB. Returns
// ParseClaudeAccount's value or nil; never panics. Only the two needed top-level keys are decoded.
func NewClaudeAccountReader(o AccountReaderOptions) func() *Account {
	home, _ := filepath.Abs(o.Home)
	file := filepath.Join(home, ".claude.json")
	env := adapters.Env{Home: o.Home}
	if o.Env != nil {
		env = *o.Env
	}
	minInterval := 30000.0
	if o.MinIntervalMs != nil {
		minInterval = *o.MinIntervalMs
	}
	now := o.Now
	if now == nil {
		now = func() float64 { return float64(time.Now().UnixMilli()) }
	}
	checkedAt := math.Inf(-1)
	var mtime int64
	hasMtime := false
	var value *Account
	return func() (out *Account) {
		t := now()
		if t-checkedAt < minInterval {
			return value
		}
		checkedAt = t
		defer func() {
			if recover() != nil {
				value = nil
				out = nil
			}
		}()
		if err := safe.AssertReadable("claude-account", file, env); err != nil {
			value = nil
			return nil
		}
		st, err := os.Stat(file)
		if err != nil || !safe.IsRegular(st) || st.Size() > maxAccountBytes {
			value = nil
			return nil
		}
		mt := st.ModTime().UnixNano()
		if hasMtime && mt == mtime {
			return value
		}
		mtime, hasMtime = mt, true
		j, err := readAccountKeys(file)
		if err != nil {
			value = nil
			return nil
		}
		value = ParseClaudeAccount(j)
		return value
	}
}

type skipValue struct{}

func (*skipValue) UnmarshalJSON([]byte) error { return nil }

// readAccountKeys decodes only oauthAccount and cachedUsageUtilization of the top-level object (the rest of the
// file, which holds prompts and project data, is skipped without being kept).
func readAccountKeys(file string) (map[string]any, error) {
	b, err := safe.ReadShared(file)
	if err != nil {
		return nil, err
	}
	dec := json.NewDecoder(bytes.NewReader(b))
	tok, err := dec.Token()
	if err != nil {
		return nil, err
	}
	if d, ok := tok.(json.Delim); !ok || d != '{' {
		// valid JSON but not an object: JS parses it and parseClaudeAccount yields null
		var v any
		if err := json.Unmarshal(b, &v); err != nil {
			return nil, err
		}
		return nil, nil
	}
	out := map[string]any{}
	for dec.More() {
		kt, err := dec.Token()
		if err != nil {
			return nil, err
		}
		k, _ := kt.(string)
		if k == "oauthAccount" || k == "cachedUsageUtilization" {
			var v any
			if err := dec.Decode(&v); err != nil {
				return nil, err
			}
			out[k] = v
		} else if err := dec.Decode(&skipValue{}); err != nil {
			return nil, err
		}
	}
	if _, err := dec.Token(); err != nil {
		return nil, err
	}
	if len(bytes.TrimSpace(b[dec.InputOffset():])) > 0 {
		return nil, errNotObject // trailing data: JSON.parse would throw
	}
	return out, nil
}
