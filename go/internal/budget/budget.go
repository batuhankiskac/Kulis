// Package budget is the port of src/core/budget.js: pure spending-budget evaluation and the stateful budget
// alert tracker.
//
// Invariants (same as the JS):
//   - No app imports, no panics on malformed input. Unknown stays null, never 0: a missing/unpriced
//     apiEquivalentUsd yields spentUsd null and level 'none' (unknown is not "ok").
//   - NormalizeConfig is pure and bounded (at most 100 project entries). 0 or invalid budgets become null with a
//     warning; invalid percentages fall back to defaults; critPct >= warnPct.
//   - LoadConfig is the only I/O: read-only, regular files only (symlinks rejected via lstat), size <= 64 KB, BOM
//     tolerated, missing file silent. Error strings never contain paths.
//   - Alerts key instances on the local calendar period (day / ISO Monday week / month). warnPct and critPct fire
//     once per instance/level. A level is recorded only after the injected alert reported delivery (a panic counts
//     as not delivered so the alert can retry). Crossing both levels at once fires only the highest and marks the
//     lower fired. State is JSON-safe and pruned to the 200 most recent instances; restoring never re-fires.
//   - Evaluate adds a pure `projection` block. Projections fail closed: an unpriced/partial window, a day fraction
//     under 5% or a missing budget yields null rather than 0 or a made-up number. Budgets never block.
//
// Local calendar maths use time.Local (the JS uses the process time zone).
package budget

import (
	"errors"
	"io/fs"
	"maps"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"time"

	"kulis/internal/jsx"

	"kulis/internal/safe"
)

// Defaults (BUDGET_DEFAULTS).
const (
	DefaultWarnPct       = 80.0
	DefaultCritPct       = 100.0
	DefaultAnomalyFactor = 2.0
)

const (
	maxProjects       = 100
	maxConfigBytes    = 64 * 1024
	maxAlertInstances = 200
	dayMs             = 24 * 60 * 60 * 1000.0
	minDayFraction    = 0.05
)

// Config is a normalized budget config. Nil budgets are JS null.
type Config struct {
	DailyUsd, WeeklyUsd, MonthlyUsd *float64
	Projects                        map[string]float64
	WarnPct, CritPct, AnomalyFactor float64
}

// DefaultConfig is defaults(): no budgets, warn 80, crit 100, anomaly factor 2.
func DefaultConfig() Config {
	return Config{Projects: map[string]float64{}, WarnPct: DefaultWarnPct, CritPct: DefaultCritPct, AnomalyFactor: DefaultAnomalyFactor}
}

func optAny(p *float64) any {
	if p == nil {
		return nil
	}
	return *p
}

// Map is the JSON view of the config ({dailyUsd, weeklyUsd, monthlyUsd, projects, warnPct, critPct, anomalyFactor}).
func (c Config) Map() map[string]any {
	projects := make(map[string]any, len(c.Projects))
	for k, v := range c.Projects {
		projects[k] = v
	}
	return map[string]any{
		"dailyUsd": optAny(c.DailyUsd), "weeklyUsd": optAny(c.WeeklyUsd), "monthlyUsd": optAny(c.MonthlyUsd),
		"projects": projects, "warnPct": c.WarnPct, "critPct": c.CritPct, "anomalyFactor": c.AnomalyFactor,
	}
}

// LoadResult is loadBudgetConfig()'s {config, warnings, error}; Error "" is JS null.
type LoadResult struct {
	Config   Config
	Warnings []string
	Error    string
}

func parseJSONText(b []byte) (any, error) {
	if len(b) >= 3 && b[0] == 0xEF && b[1] == 0xBB && b[2] == 0xBF {
		b = b[3:]
	}
	var v any
	if err := jsx.ParseJSON(b, &v); err != nil {
		return nil, err
	}
	return v, nil
}

// NormalizeConfig is normalizeBudgetConfig(raw): raw is a config object (map[string]any, Config, *Config), a JSON
// string / []byte, or nil. It returns a clean config plus warnings. Project entries beyond the cap are chosen in
// key order (a decoded JSON object has no insertion order in Go).
func NormalizeConfig(raw any) (config Config, warnings []string) {
	warnings = []string{}
	config = DefaultConfig()
	defer func() {
		if recover() != nil {
			config = DefaultConfig()
		}
	}()
	input := raw
	switch x := raw.(type) {
	case string:
		v, err := parseJSONText([]byte(x))
		if err != nil {
			return config, append(warnings, "budget config is not valid JSON; using defaults")
		}
		input = v
	case []byte:
		v, err := parseJSONText(x)
		if err != nil {
			return config, append(warnings, "budget config is not valid JSON; using defaults")
		}
		input = v
	case Config:
		input = x.Map()
	case *Config:
		if x == nil {
			return config, warnings
		}
		input = x.Map()
	}
	if input == nil {
		return config, warnings
	}
	in, ok := obj(input)
	if !ok {
		return config, append(warnings, "budget config must be an object; using defaults")
	}

	for _, k := range []string{"dailyUsd", "weeklyUsd", "monthlyUsd"} {
		v, present := in[k]
		if !present || v == nil {
			continue
		}
		n, ok := num(v)
		if !ok || n <= 0 {
			warnings = append(warnings, k+" must be a finite number > 0; ignored")
			continue
		}
		nn := n
		switch k {
		case "dailyUsd":
			config.DailyUsd = &nn
		case "weeklyUsd":
			config.WeeklyUsd = &nn
		default:
			config.MonthlyUsd = &nn
		}
	}

	pct := func(k string, dflt float64) float64 {
		v, present := in[k]
		if !present || v == nil {
			return dflt
		}
		n, ok := num(v)
		if !ok || n < 1 || n > 1000 {
			warnings = append(warnings, k+" must be a finite number in 1..1000; using "+jsNumber(dflt))
			return dflt
		}
		return n
	}
	config.WarnPct = pct("warnPct", DefaultWarnPct)
	config.CritPct = pct("critPct", DefaultCritPct)
	if config.CritPct < config.WarnPct {
		warnings = append(warnings, "critPct must be >= warnPct; using warnPct")
		config.CritPct = config.WarnPct
	}

	if v, present := in["anomalyFactor"]; present && v != nil {
		n, ok := num(v)
		if !ok || n <= 1 {
			warnings = append(warnings, "anomalyFactor must be a finite number > 1; using "+jsNumber(DefaultAnomalyFactor))
		} else {
			config.AnomalyFactor = n
		}
	}

	if v, present := in["projects"]; present && v != nil {
		projects, ok := obj(v)
		if !ok {
			warnings = append(warnings, "projects must be an object; ignored")
		} else {
			names := make([]string, 0, len(projects))
			for k := range projects {
				names = append(names, k)
			}
			sort.Strings(names)
			if len(names) > maxProjects {
				warnings = append(warnings, "projects is capped at "+strconv.Itoa(maxProjects)+" entries; extra entries ignored")
				names = names[:maxProjects]
			}
			for _, name := range names {
				if jsTrim(name) == "" {
					continue
				}
				n, ok := num(projects[name])
				if !ok || n <= 0 {
					warnings = append(warnings, `project "`+jsx.Head(name, 80)+`" budget must be a finite number > 0; ignored`)
					continue
				}
				config.Projects[name] = n
			}
		}
	}
	return config, warnings
}

// LoadOptions are loadBudgetConfig's options: OverridePath wins over Home/.config/kulis/budget.json.
type LoadOptions struct {
	OverridePath string
	Home         string
	// Hidden names the projects that must not appear anywhere (hidden.json): their entries are read past, without a
	// warning that would name them.
	Hidden func(project string) bool
}

// LoadConfig is loadBudgetConfig(): read-only bounded loader for the budget override file. Never panics.
func LoadConfig(o LoadOptions) (res LoadResult) {
	fail := func(msg string) LoadResult {
		return LoadResult{Config: DefaultConfig(), Warnings: []string{msg}, Error: msg}
	}
	defer func() {
		if recover() != nil {
			res = fail("budget config could not be loaded; using defaults")
		}
	}()
	path := ""
	if o.OverridePath != "" {
		path = o.OverridePath
	} else if o.Home != "" {
		path = filepath.Join(o.Home, ".config", "kulis", "budget.json")
	}
	if path == "" {
		return LoadResult{Config: DefaultConfig(), Warnings: []string{}}
	}
	st, err := os.Lstat(path)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return LoadResult{Config: DefaultConfig(), Warnings: []string{}}
		}
		return fail("budget config could not be read; using defaults")
	}
	if st.Mode()&fs.ModeSymlink != 0 || !safe.IsRegular(st) {
		return fail("budget config must be a regular file; using defaults")
	}
	if st.Size() > maxConfigBytes {
		return fail("budget config exceeds " + strconv.Itoa(maxConfigBytes/1024) + " KB; using defaults")
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return fail("budget config could not be read; using defaults")
	}
	parsed, err := parseJSONText(b)
	if err != nil {
		return fail("budget config is not valid JSON; using defaults")
	}
	top, ok := obj(parsed)
	if !ok {
		return fail("budget config must be a JSON object; using defaults")
	}
	if projects, ok := obj(top["projects"]); ok && o.Hidden != nil {
		maps.DeleteFunc(projects, func(name string, _ any) bool { return o.Hidden(name) })
	}
	cfg, warnings := NormalizeConfig(parsed)
	return LoadResult{Config: cfg, Warnings: warnings}
}

// ---------------------------------------------------------------- evaluation

func levelFor(pct, warnPct, critPct float64) string {
	switch {
	case pct >= critPct:
		return "over"
	case pct >= warnPct:
		return "warn"
	}
	return "ok"
}

// localDayFraction is the local fraction of the current day elapsed, 0..1 (DST-aware); invalid times yield 0.
func localDayFraction(t float64) float64 {
	if !finite(t) || math.Abs(t) > 8.64e15 {
		return 0
	}
	t = math.Trunc(t) // new Date(t) keeps whole milliseconds
	d := time.UnixMilli(int64(t)).In(time.Local)
	start := jsx.LocalMidnight(d.Year(), d.Month(), d.Day())
	end := jsx.LocalMidnight(d.Year(), d.Month(), d.Day()+1)
	if !(end > start) {
		return 0
	}
	return math.Min(1, math.Max(0, (t-start)/(end-start)))
}

type opt struct {
	v  float64
	ok bool
}

func some(v float64) opt { return opt{v, true} }

func (o opt) json() any {
	if !o.ok {
		return nil
	}
	return o.v
}

func fin(v any) opt {
	n, ok := num(v)
	return opt{n, ok}
}

func field(m map[string]any, k string) any {
	if m == nil {
		return nil
	}
	return m[k]
}

type windowEval struct {
	spent, budget, remaining, usedPct opt
	partial                           bool
	level                             string
}

func (w windowEval) view() map[string]any {
	return map[string]any{
		"spentUsd": w.spent.json(), "partial": w.partial, "budgetUsd": w.budget.json(),
		"remainingUsd": w.remaining.json(), "usedPct": w.usedPct.json(), "level": w.level,
	}
}

func evalWindow(w map[string]any, budget opt, warnPct, critPct float64) windowEval {
	spent := fin(field(w, "apiEquivalentUsd"))
	partial := field(w, "partial") == true
	if !budget.ok {
		return windowEval{spent: spent, partial: partial, level: "none"}
	}
	if !spent.ok {
		return windowEval{partial: partial, budget: budget, level: "none"}
	}
	usedPct := r2(float64((spent.v / budget.v) * 100))
	remaining := r6(budget.v - spent.v)
	// Compare the rounded percentage so the displayed level matches the displayed number.
	return windowEval{spent: spent, partial: partial, budget: budget, remaining: some(remaining), usedPct: some(usedPct), level: levelFor(usedPct, warnPct, critPct)}
}

// EvalOptions are evaluateBudget's options. Config is a Config, *Config, a generic config object or nil. Windows
// is the stats windows object ({today, d7, d30} with apiEquivalentUsd/partial); Projects the stats.projects('30d')
// rows ({name, usd, partial}). Now is epoch ms; NaN/Inf = the current time.
type EvalOptions struct {
	Config   any
	Windows  any
	Projects any
	Now      float64
}

func configMap(c any) map[string]any {
	switch x := c.(type) {
	case Config:
		return x.Map()
	case *Config:
		if x == nil {
			return nil
		}
		return x.Map()
	case map[string]any:
		return x
	}
	return nil
}

type projectBudget struct {
	name   string
	budget float64
}

type projectEval struct {
	name                      string
	spent, remaining, usedPct opt
	partial                   bool
	budget                    float64
	level                     string
}

// Evaluate is evaluateBudget(): pure evaluation of spend windows, project budgets, the today-vs-baseline anomaly and
// the additive projection. The result is the JSON view (map[string]any).
func Evaluate(o EvalOptions) (out map[string]any) {
	cfg := configMap(o.Config)
	budgetOf := func(v any) opt {
		n := fin(v)
		if n.ok && n.v > 0 {
			return n
		}
		return opt{}
	}
	warnPct := fin(field(cfg, "warnPct"))
	if !warnPct.ok || warnPct.v < 1 || warnPct.v > 1000 {
		warnPct = some(DefaultWarnPct)
	}
	critPct := fin(field(cfg, "critPct"))
	if !critPct.ok || critPct.v < 1 || critPct.v > 1000 {
		critPct = some(DefaultCritPct)
	}
	if critPct.v < warnPct.v {
		critPct = warnPct
	}
	af := fin(field(cfg, "anomalyFactor"))
	anomalyFactor := opt{}
	if af.ok && af.v > 1 {
		anomalyFactor = af
	}

	daily := budgetOf(field(cfg, "dailyUsd"))
	weekly := budgetOf(field(cfg, "weeklyUsd"))
	monthly := budgetOf(field(cfg, "monthlyUsd"))
	var projectBudgets []projectBudget
	if pm, ok := obj(field(cfg, "projects")); ok {
		names := make([]string, 0, len(pm))
		for k := range pm {
			names = append(names, k)
		}
		sort.Strings(names)
		for _, name := range names {
			if name == "" {
				continue
			}
			if b := budgetOf(pm[name]); b.ok {
				projectBudgets = append(projectBudgets, projectBudget{name, b.v})
			}
		}
	}

	w, _ := obj(o.Windows)
	today, _ := obj(field(w, "today"))
	d7w, _ := obj(field(w, "d7"))
	d30w, _ := obj(field(w, "d30"))
	evToday := evalWindow(today, daily, warnPct.v, critPct.v)
	ev7 := evalWindow(d7w, weekly, warnPct.v, critPct.v)
	ev30 := evalWindow(d30w, monthly, warnPct.v, critPct.v)

	rows := map[string]map[string]any{}
	if list, ok := o.Projects.([]any); ok {
		for _, p := range list {
			pm, ok := obj(p)
			if !ok {
				continue
			}
			name, ok := pm["name"].(string)
			if !ok {
				continue
			}
			if _, seen := rows[name]; !seen {
				rows[name] = pm
			}
		}
	}
	projectOut := make([]projectEval, 0, len(projectBudgets))
	for _, pb := range projectBudgets {
		row := rows[pb.name]
		spent := fin(field(row, "usd"))
		pe := projectEval{name: pb.name, spent: spent, partial: field(row, "partial") == true, budget: pb.budget, level: "none"}
		if spent.ok {
			pe.usedPct = some(r2(float64((spent.v / pb.budget) * 100)))
			pe.remaining = some(r6(pb.budget - spent.v))
			pe.level = levelFor(pe.usedPct.v, warnPct.v, critPct.v)
		}
		projectOut = append(projectOut, pe)
	}
	sort.SliceStable(projectOut, func(i, j int) bool {
		a, b := projectOut[i], projectOut[j]
		if !a.usedPct.ok && !b.usedPct.ok {
			return a.name < b.name
		}
		if !a.usedPct.ok {
			return false
		}
		if !b.usedPct.ok {
			return true
		}
		if a.usedPct.v != b.usedPct.v {
			return a.usedPct.v > b.usedPct.v
		}
		return a.name < b.name
	})
	projects := make([]any, len(projectOut))
	for i, p := range projectOut {
		projects[i] = map[string]any{
			"name": p.name, "spentUsd": p.spent.json(), "partial": p.partial, "budgetUsd": p.budget,
			"remainingUsd": p.remaining.json(), "usedPct": p.usedPct.json(), "level": p.level,
		}
	}

	todayUsd := fin(field(today, "apiEquivalentUsd"))
	d7Usd := fin(field(d7w, "apiEquivalentUsd"))
	d30 := fin(field(d30w, "apiEquivalentUsd"))
	todayPartial := field(today, "partial") == true
	d7Partial := field(d7w, "partial") == true
	d30Partial := field(d30w, "partial") == true
	baseline, factor := opt{}, opt{}
	flagged := false
	if todayUsd.ok && d30.ok && d30.v >= todayUsd.v {
		baseline = some((d30.v - todayUsd.v) / 29)
		if baseline.v > 0 {
			factor = some(todayUsd.v / baseline.v)
		}
		if anomalyFactor.ok && baseline.v > 0 && todayUsd.v > 0 && todayUsd.v >= float64(anomalyFactor.v*baseline.v) {
			flagged = true
		}
	}

	nowMs := o.Now
	if !finite(nowMs) {
		nowMs = jsx.NowMs()
	}
	dayFraction := localDayFraction(nowMs)
	projectedEod := opt{}
	if todayUsd.ok && !todayPartial && dayFraction >= minDayFraction {
		projectedEod = some(r6(todayUsd.v / dayFraction))
	}
	overOf := func(p, b opt) any {
		if p.ok && b.ok {
			return p.v > b.v
		}
		return nil
	}
	dailyProjection := map[string]any{
		"spentUsd": todayUsd.json(), "projectedEodUsd": projectedEod.json(), "budgetUsd": daily.json(),
		"projectedOverBudget": overOf(projectedEod, daily), "remainingUsd": evToday.remaining.json(),
	}

	paceRaw := opt{}
	if d7Usd.ok && !d7Partial {
		paceRaw = some(d7Usd.v / 7)
	}
	pace, p7, p30 := opt{}, opt{}, opt{}
	if paceRaw.ok {
		pace, p7, p30 = some(r6(paceRaw.v)), some(r6(float64(paceRaw.v*7))), some(r6(float64(paceRaw.v*30)))
	}
	next7d := map[string]any{
		"paceUsd": pace.json(), "projectedUsd": p7.json(), "budgetUsd": weekly.json(),
		"projectedOverBudget": overOf(p7, weekly), "remainingUsd": ev7.remaining.json(),
	}
	daysToBudget := opt{}
	if monthly.ok && d30.ok {
		remaining := monthly.v - d30.v
		if remaining <= 0 {
			// A partial d30 sum is a lower bound, so at/over is still certain.
			daysToBudget = some(0)
		} else if paceRaw.ok && paceRaw.v > 0 && !d30Partial {
			if days := remaining / paceRaw.v; finite(days) {
				daysToBudget = some(r6(days))
			}
		}
	}
	hits := opt{}
	if daysToBudget.ok {
		hits = some(nowMs + float64(daysToBudget.v*dayMs))
	}
	next30d := map[string]any{
		"paceUsd": pace.json(), "projectedUsd": p30.json(), "budgetUsd": monthly.json(),
		"projectedOverBudget": overOf(p30, monthly), "remainingUsd": ev30.remaining.json(),
		"daysToBudget": daysToBudget.json(), "hitsBudgetAt": hits.json(),
	}
	afOut := DefaultAnomalyFactor
	if anomalyFactor.ok {
		afOut = anomalyFactor.v
	}
	return map[string]any{
		"configured":    daily.ok || weekly.ok || monthly.ok || len(projectBudgets) > 0,
		"warnPct":       warnPct.v,
		"critPct":       critPct.v,
		"anomalyFactor": afOut,
		"windows":       map[string]any{"today": evToday.view(), "d7": ev7.view(), "d30": ev30.view()},
		"projects":      projects,
		"anomaly":       map[string]any{"todayUsd": todayUsd.json(), "baselineUsd": baseline.json(), "factor": factor.json(), "flagged": flagged},
		"projection": map[string]any{
			"generatedAt": nowMs,
			"dayFraction": dayFraction,
			"daily":       dailyProjection,
			"next7d":      next7d,
			"next30d":     next30d,
		},
	}
}
