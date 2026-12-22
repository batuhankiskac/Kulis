package demo

import (
	"math"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"kulis/internal/event"
	"kulis/internal/perf"
)

const (
	minMs  = 60000.0
	hourMs = 3600000.0
	dayMs  = 86400000.0
)

var (
	projects = []string{"acme-api", "moon-cafe", "pixel-forge", "orbit-notes", "tidepool", "paper-lantern", "nimbus-dash"}
	topics   = []string{
		"Add pagination to orders endpoint", "Fix flaky checkout test", "Migrate auth to session tokens", "Refactor menu card component",
		"Write onboarding docs", "Optimise image pipeline", "Add dark mode toggle", "Investigate memory leak in worker",
		"Implement CSV export", "Harden input validation", "Upgrade build tooling", "Draft release notes",
	}
	files    = []string{"src/routes/orders.ts", "src/components/MenuCard.tsx", "tests/checkout.spec.ts", "lib/session.js", "docs/ONBOARDING.md", "src/worker/queue.ts", "package.json"}
	cmds     = []string{"npm test", "npm run build", "git status", "git diff --stat", "npm run lint", "node scripts/seed.js"}
	snippets = []string{
		"Tests pass, moving on to the next step.", "I found the root cause in the queue handler.", "Let me read the failing spec first.",
		"Applying the fix and re-running the suite.", "The refactor keeps the public API unchanged.", "Summarising findings for the orchestrator.",
	}
	tools = map[string][]string{
		"claude": {"Read", "Edit", "Bash", "Grep", "Write", "Glob"},
		"omp":    {"read", "edit", "bash", "search"},
		"codex":  {"shell", "apply_patch", "read_file"},
		"vibe":   {"read_file", "write_file", "bash"},
	}
	liveTools = map[string][]string{
		"claude": {"Read", "Read", "Edit", "Edit", "Bash", "Grep", "Write", "Glob", "WebFetch", "WebSearch", "TodoWrite"},
		"omp":    {"read", "read", "edit", "bash", "search", "fetch"},
		"codex":  {"shell", "shell", "apply_patch", "read_file", "web_search"},
		"vibe":   {"read_file", "write_file", "bash", "grep"},
	}
	patterns = []string{"parseOrder", "TODO", "refundPath", "useMenuCard", "retryCount", "sessionToken"}
	globs    = []string{"src/**/*.ts", "tests/**/*.spec.ts", "docs/*.md"}
	urls     = []string{"https://docs.example.dev/api/pagination", "https://developer.example.org/guides/session-tokens", "https://docs.example.dev/testing/flaky"}
	queries  = []string{"cursor pagination best practice", "vitest flaky retry", "csv export streaming node"}
)

func liveSummary(r *rng, name string) string {
	switch strings.ToLower(name) {
	case "bash", "shell":
		return pick(r, cmds)
	case "grep", "search":
		return pick(r, patterns)
	case "glob":
		return pick(r, globs)
	case "webfetch", "fetch":
		return pick(r, urls)
	case "websearch", "web_search":
		return pick(r, queries)
	case "todowrite":
		return ""
	case "apply_patch":
		return "*** Begin Patch *** Update File: " + pick(r, files) + " @@ -12,7 +12,9 @@"
	}
	return pick(r, files)
}

// LiveCap is DEMO_LIVE_CAP: the upper bound on demo-managed live sessions (the 3 attention-scene ones come on top).
const LiveCap = 12

const lingerMax = 1

type profile struct{ in, out, cr, cw [2]int }

var profiles = map[string]profile{
	"claude": {[2]int{200, 6000}, [2]int{300, 3500}, [2]int{15000, 160000}, [2]int{0, 9000}},
	"omp":    {[2]int{800, 9000}, [2]int{200, 2500}, [2]int{0, 40000}, [2]int{0, 3000}},
	"codex":  {[2]int{1000, 12000}, [2]int{300, 4000}, [2]int{5000, 90000}, [2]int{0, 0}},
	"vibe":   {[2]int{1000, 8000}, [2]int{200, 2000}, [2]int{0, 0}, [2]int{0, 0}},
	"local":  {[2]int{4000, 70000}, [2]int{150, 1500}, [2]int{0, 0}, [2]int{0, 0}},
	"flaky":  {[2]int{600, 7000}, [2]int{200, 2000}, [2]int{0, 0}, [2]int{0, 0}},
}

var maxPrompt = map[string]int64{"claude-opus-4-5": 192000, "claude-sonnet-4-5": 70000, "claude-haiku-4-5": 70000, "qwen4-35b-a3b": 107400}

type speed struct {
	basis   string
	tps     [2]float64
	ttft    [2]float64
	errRate float64
}

var speeds = map[string]speed{
	"omp:anthropic":   {"measured", [2]float64{45, 85}, [2]float64{500, 2000}, 0},
	"omp:nvidia-nim":  {"measured", [2]float64{22, 60}, [2]float64{400, 3000}, 0},
	"omp:llama-local": {"measured", [2]float64{14, 32}, [2]float64{1500, 7000}, 0},
	"omp:flaky-cloud": {"measured", [2]float64{30, 70}, [2]float64{600, 2500}, 0.3},
	"claude":          {"estimated", [2]float64{40, 85}, [2]float64{}, 0},
	"codex":           {"estimated", [2]float64{50, 110}, [2]float64{}, 0},
}

var flakyErrors = []struct {
	status int
	body   string
}{
	{429, "Rate limit exceeded, retry after 20s"},
	{530, "<!DOCTYPE html><html><head><title>Error 530</title></head><body><h1>Tunnel unreachable</h1></body></html>"},
	{503, "Service temporarily unavailable"},
	{530, "<html><body>Error 1033 Argo Tunnel error</body></html>"},
}

// ---- insight fields (sig / files / branch): pure hashing, never the rng -------------------------------------

var (
	editTool        = regexp.MustCompile(`(?i)^(edit|multiedit|write|write_file|notebookedit|apply_patch|str_replace\w*)$`)
	patchRe         = regexp.MustCompile(`(?:Update|Add|Delete) File:\s*(.+?)(?:\s+@@.*)?$`)
	plainFile       = regexp.MustCompile(`(?i)^[\w./-]+\.[a-z]+$`)
	featureBranches = []string{"feature/csv-export", "fix/flaky-checkout", "chore/build-tooling", "feature/dark-mode"}
)

func sigOf(name, summary string) string {
	return hexPad(math.Floor(float64(h01(name+"\x00"+summary, 99)*0xffffffff)), 8)
}

type spec struct {
	project, cwd, title, parentID string
	harness, id, model, provider  string
	scale                         float64
	profile                       string
	fill                          int64
	fillKind                      string
	branch                        string
}

func branchFor(s *spec) string {
	if s.branch != "" {
		return s.branch
	}
	k := s.id
	if s.parentID != "" {
		k = s.parentID
	}
	if h01(k, 3) < 0.35 {
		return "main"
	}
	return featureBranches[int(math.Floor(float64(h01(s.project, 5)*float64(len(featureBranches)))))]
}

func patchTarget(summary string) string {
	if m := patchRe.FindStringSubmatch(summary); m != nil {
		return m[1]
	}
	return summary
}

func toolFields(s *spec, name, summary string, fs []string) *event.Tool {
	t := &event.Tool{Name: name, Summary: summary, Sig: sigOf(name, summary)}
	if fs != nil {
		t.Files = fs
	} else if editTool.MatchString(name) {
		f := patchTarget(summary)
		if plainFile.MatchString(f) {
			id := s.id
			if len(id) > 4 {
				id = id[len(id)-4:]
			}
			t.Files = []string{s.cwd + "/.worktrees/" + id + "/" + f}
		}
	}
	return t
}

func projectKeyOf(cwd string) string {
	return lastSegment(cwd) + "#" + hexPad(math.Floor(float64(h01(cwd, 7)*0xffffff)), 6)
}

func lastSegment(p string) string {
	parts := strings.Split(p, "/")
	for i := len(parts) - 1; i >= 0; i-- {
		if parts[i] != "" {
			return parts[i]
		}
	}
	return "project"
}

type perfFields struct {
	failed          bool
	stopReason      string
	errorStatus     *int
	errorText       string
	durationMs      *float64
	ttftMs          *float64
	speedBasis      string
	reasoningTokens *int64
}

func perfFor(s *spec, key string, tok event.Tokens) perfFields {
	k := s.harness
	if s.harness == "omp" {
		k = "omp:" + s.provider
	}
	prof, ok := speeds[k]
	if !ok {
		return perfFields{}
	}
	u := func(i uint32) float64 { return h01(key, i) }
	if prof.errRate != 0 && s.fill == 0 && u(1) < prof.errRate {
		e := flakyErrors[int(math.Floor(float64(u(2)*float64(len(flakyErrors)))))]
		st := e.status
		return perfFields{failed: true, stopReason: "error", errorStatus: event.I(st), errorText: perf.SanitizeError(e.body, &st),
			durationMs: event.F(jsRound(lerp([2]float64{300, 4000}, u(3))))}
	}
	tps := lerp(prof.tps, u(4))
	if prof.basis == "measured" {
		ttft := jsRound(lerp(prof.ttft, u(5)))
		p := perfFields{durationMs: event.F(ttft + jsRound(float64((float64(tok.Out)/tps)*1000))), ttftMs: event.F(ttft), speedBasis: "measured"}
		if s.harness == "omp" {
			rt := int64(jsRound(float64(float64(float64(tok.Out)*0.2) * u(6))))
			p.reasoningTokens = &rt
		}
		return p
	}
	if u(7) < 0.2 {
		return perfFields{}
	}
	dur := jsRound(float64((float64(tok.Out)/tps)*1000) + 800 + float64(u(6)*2500))
	if tok.Out >= 20 && dur < 9*minMs {
		return perfFields{durationMs: event.F(dur), speedBasis: "estimated"}
	}
	return perfFields{}
}

func makeSpec(r *rng, kind string, project string, parent *spec) *spec {
	proj := project
	if proj == "" {
		proj = pick(r, projects)
	}
	s := &spec{project: proj, cwd: "/home/demo/" + proj, title: pick(r, topics)}
	if parent != nil {
		s.parentID = parent.id
	}
	set := func(h, prefix, model, provider string, scale float64) {
		s.harness, s.id, s.model, s.provider, s.scale = h, prefix+r.id(), model, provider, scale
	}
	switch kind {
	case "claude":
		set("claude", "demo-claude-", "claude-opus-4-5", "anthropic", 1)
	case "claude-sub":
		s.harness, s.id = "claude", "demo-claude-"+r.id()
		s.model = pick(r, []string{"claude-sonnet-4-5", "claude-haiku-4-5"})
		s.provider, s.scale, s.project, s.cwd = "anthropic", 0.5, parent.project, parent.cwd
	case "omp":
		set("omp", "demo-omp-", "claude-sonnet-4-5", "anthropic", 0.7)
	case "omp-nim":
		set("omp", "demo-omp-", "moonshotai/kimi-k2-instruct", "nvidia-nim", 0.8)
	case "codex":
		set("codex", "demo-codex-", "gpt-5-codex", "openai", 0.8)
	case "omp-local":
		set("omp", "demo-omp-", "qwen4-35b-a3b", "llama-local", 0.8)
		s.profile = "local"
	case "omp-flaky":
		set("omp", "demo-omp-", "cirrus-2-large", "flaky-cloud", 0.8)
		s.profile = "flaky"
	case "ctx35":
		set("claude", "demo-claude-", "claude-opus-4-5", "anthropic", 1)
		s.fill, s.fillKind = 70000, kind
	case "ctx82":
		set("omp", "demo-omp-", "qwen4-35b-a3b", "llama-local", 0.8)
		s.profile, s.fill, s.fillKind = "local", 107400, kind
	case "ctx96":
		set("claude", "demo-claude-", "claude-opus-4-5", "anthropic", 1)
		s.fill, s.fillKind = 192000, kind
	case "ctxunk":
		set("omp", "demo-omp-", "cirrus-2-large", "flaky-cloud", 0.8)
		s.profile, s.fill, s.fillKind = "flaky", 84000, kind
	default:
		set("vibe", "demo-vibe-", "devstral-medium", "mistral", 0.7)
	}
	return s
}

func makeTokens(r *rng, s *spec) event.Tokens {
	pk := s.profile
	if pk == "" {
		pk = s.harness
	}
	p := profiles[pk]
	k := s.scale
	if r.chance(0.02) {
		k = float64(s.scale * 6)
	}
	rr := func(lh [2]int) int64 { return int64(jsRound(float64(float64(r.intn(lh[0], lh[1])) * k))) }
	t := event.Tokens{}
	t.In = rr(p.in)
	t.Out = rr(p.out)
	t.CacheRead = rr(p.cr)
	t.CacheWrite = rr(p.cw)
	if cp, ok := maxPrompt[s.model]; ok {
		excess := t.In + t.CacheRead + t.CacheWrite - cp
		if excess > 0 {
			cut := func(v *int64) {
				d := min(*v, excess)
				*v -= d
				excess -= d
			}
			cut(&t.CacheRead)
			cut(&t.CacheWrite)
			cut(&t.In)
		}
	}
	if s.fill != 0 {
		t.In = 300
		t.CacheWrite = 1000
		t.CacheRead = s.fill - 1300
		t.Out = min(t.Out, 2500)
	}
	return t
}

func reportedCostFor(s *spec, t event.Tokens) *float64 {
	if s.harness != "omp" {
		return nil
	}
	if s.provider == "nvidia-nim" || s.provider == "llama-local" {
		return event.F(0)
	}
	// Each product is converted so no FMA fusion can change the sum (JS evaluates left to right, unfused).
	v := float64(float64(t.In)*3) + float64(float64(t.Out)*15)
	v = v + float64(float64(t.CacheRead)*0.3)
	v = v + float64(float64(t.CacheWrite)*3.75)
	return event.F(v / 1e6)
}

// emitter is sessionEmitter: deterministic per-session key counter.
type emitter struct {
	s *spec
	n int
}

func (em *emitter) common(typ string, ts float64) event.Event {
	key := em.s.harness + ":" + em.s.id + ":" + typ + ":" + itoa(em.n)
	em.n++
	return event.Event{Key: key, Harness: em.s.harness, SessionID: em.s.id, ParentSessionID: em.s.parentID, Ts: ts, Type: typ}
}

func (em *emitter) session(ts float64) event.Event {
	e := em.common("session", ts)
	e.Cwd, e.Model, e.Provider, e.Title, e.Branch = em.s.cwd, em.s.model, em.s.provider, em.s.title, branchFor(em.s)
	return e
}

func (em *emitter) titleEv(ts float64) event.Event {
	e := em.common("title", ts)
	e.Title = em.s.title
	return e
}

func (em *emitter) usage(ts float64, tok event.Tokens) event.Event {
	e := em.common("usage", ts)
	e.Model, e.Provider = em.s.model, em.s.provider
	pf := perfFor(em.s, e.Key, tok)
	if pf.failed {
		tok = event.Tokens{} // failed calls bill nothing
	}
	e.Tokens = &tok
	e.StopReason, e.ErrorStatus, e.ErrorText = pf.stopReason, pf.errorStatus, pf.errorText
	e.DurationMs, e.TtftMs, e.SpeedBasis, e.ReasoningTokens = pf.durationMs, pf.ttftMs, pf.speedBasis, pf.reasoningTokens
	e.ReportedCost = reportedCostFor(em.s, tok)
	return e
}

func (em *emitter) tool(ts float64, r *rng) event.Event {
	name := pick(r, tools[em.s.harness])
	var summary string
	if strings.Contains(strings.ToLower(name), "bash") || name == "shell" {
		summary = pick(r, cmds)
	} else {
		summary = pick(r, files)
	}
	e := em.common("tool", ts)
	e.Tool = toolFields(em.s, name, summary, nil)
	return e
}

func (em *emitter) message(ts float64, r *rng) event.Event {
	e := em.common("message", ts)
	e.Text = pick(r, snippets)
	return e
}

func (em *emitter) say(ts float64, text, role string) event.Event {
	e := em.common("message", ts)
	e.Role, e.Text = role, text
	return e
}

func (em *emitter) call(ts float64, name, summary string, fs []string) event.Event {
	e := em.common("tool", ts)
	e.Tool = toolFields(em.s, name, summary, fs)
	return e
}

func (em *emitter) liveTool(ts float64, r *rng) event.Event {
	name := pick(r, liveTools[em.s.harness])
	e := em.common("tool", ts)
	e.Tool = toolFields(em.s, name, liveSummary(r, name), nil)
	return e
}

func (em *emitter) exit(ts float64) event.Event { return em.common("exit", ts) }

// plan uses its own key namespace (does not advance the shared counter).
func (em *emitter) plan(ts float64, p *event.Plan, k int) event.Event {
	return event.Event{Key: em.s.harness + ":" + em.s.id + ":plan:" + itoa(k), Harness: em.s.harness, SessionID: em.s.id,
		ParentSessionID: em.s.parentID, Ts: ts, Type: "plan", Plan: p}
}

func (em *emitter) progress(ts float64, started bool) event.Event {
	e := em.common("progress", ts)
	e.ToolStarted = started
	return e
}

func (em *emitter) end(ts float64) event.Event {
	e := em.common("end", ts)
	e.StopReason = "end_turn"
	return e
}

func itoa(i int) string { return strconv.Itoa(i) }

// sortStableByTs is the JS stable sort by ts (ties keep emission order).
func sortStableByTs(evs []event.Event) {
	sort.SliceStable(evs, func(i, j int) bool { return evs[i].Ts < evs[j].Ts })
}

// genHistory is the pure 30-day history for (seed, t0) in the given time zone (calendar days, like JS local time).
func genHistory(seed int, t0 float64, loc *time.Location) []event.Event {
	r := makeRng(seed)
	var out []event.Event
	latestEnd := t0 - 6*minMs

	lifecycle := func(s *spec, start, end float64, calls int) {
		em := &emitter{s: s}
		out = append(out, em.session(start), em.titleEv(start+2000))
		for i := 0; i < calls; i++ {
			frac := float64(i) + float64(r.f()*0.9)
			ts := start + 5000 + math.Floor(float64((end-start-10000)*frac)/float64(calls))
			out = append(out, em.usage(ts, makeTokens(r, s)))
			if r.chance(0.75) {
				out = append(out, em.tool(ts+800, r))
			}
			if r.chance(0.2) {
				out = append(out, em.message(ts+1500, r))
			}
		}
		out = append(out, em.end(end))
	}

	hours := []int{9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23}
	base := time.UnixMilli(int64(t0)).In(loc)
	y, m, d := base.Date()
	for day := 29; day >= 0; day-- {
		dayMid := time.Date(y, m, d-day, 0, 0, 0, 0, loc)
		dow := dayMid.Weekday()
		weekend := dow == time.Sunday || dow == time.Saturday
		gap := day == 17 || day == 18 || (day > 9 && weekend && r.chance(0.5))
		if gap {
			continue
		}
		var count int
		if weekend {
			count = r.intn(1, 3)
		} else {
			count = r.intn(3, 7)
		}
		dayMs0 := float64(dayMid.UnixMilli())
		for si := 0; si < count; si++ {
			var hour int
			if r.chance(0.08) {
				hour = r.intn(0, 4)
			} else {
				hour = pick(r, hours)
			}
			start := dayMs0 + float64(float64(hour)*hourMs)
			start += float64(float64(r.intn(0, 59)) * minMs)
			roll := r.f()
			var kind string
			switch {
			case roll < 0.4:
				kind = "claude"
			case roll < 0.52:
				kind = "omp"
			case roll < 0.6:
				kind = "omp-nim"
			case roll < 0.68:
				kind = "omp-local"
			case roll < 0.75:
				kind = "omp-flaky"
			case roll < 0.89:
				kind = "codex"
			default:
				kind = "vibe"
			}
			marathon := r.chance(0.07)
			var dur float64
			if marathon {
				dur = float64(float64(r.intn(120, 300)) * minMs)
			} else {
				dur = float64(float64(r.intn(6, 70)) * minMs)
			}
			s := makeSpec(r, kind, "", nil)
			var calls int
			if marathon {
				calls = r.intn(40, 70)
			} else {
				calls = r.intn(5, 18)
			}
			if kind == "claude" && r.chance(0.5) {
				subs := r.intn(3, 6)
				lastEnd := start + dur
				type planned struct {
					s          *spec
					start, end float64
				}
				var pl []planned
				for i := 0; i < subs; i++ {
					ss := makeSpec(r, "claude-sub", "", s)
					sStart := start + float64(float64(r.intn(30, 180))*1000)
					sStart += float64(float64(float64(i)*float64(r.intn(10, 90))) * 1000)
					sEnd := sStart + float64(float64(r.intn(2, 15))*minMs)
					pl = append(pl, planned{ss, sStart, sEnd})
					lastEnd = math.Max(lastEnd, sEnd+20000)
				}
				if lastEnd > latestEnd {
					continue
				}
				lifecycle(s, start, lastEnd, calls)
				for _, p := range pl {
					lifecycle(p.s, p.start, p.end, r.intn(3, 9))
				}
			} else {
				if start+dur > latestEnd {
					continue
				}
				lifecycle(s, start, start+dur, calls)
			}
		}
	}
	sortStableByTs(out)
	return out
}
