package adaptertest_test

import (
	"compress/gzip"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"testing"

	"kulis/internal/adapters"
	"kulis/internal/adapters/adaptertest"
	"kulis/internal/adapters/claude"
	"kulis/internal/adapters/codex"
	"kulis/internal/adapters/omp"
	"kulis/internal/event"
	"kulis/internal/harness"
	"kulis/internal/jsx"
	"kulis/internal/jv"
	"kulis/internal/kit"
	"kulis/internal/safe"
)

// golden.json.gz was recorded from the original JS test suite (frozen): every adapter parse() call the tests
// make (inputs + the JS events) and every call into the safe/kit helpers.
type golden struct {
	GenNow float64 `json:"genNow"`
	Cases  []struct {
		adaptertest.Case
		Expect adaptertest.Result `json:"expect"`
	} `json:"cases"`
	Calls []struct {
		Fn     string   `json:"fn"`
		Args   []string `json:"args"`
		Result *string  `json:"result"`
		Throws *string  `json:"throws"`
		Now    float64  `json:"now"`
	} `json:"calls"`
}

func loadGolden(t *testing.T) *golden {
	t.Helper()
	f, err := os.Open(filepath.Join("testdata", "golden.json.gz"))
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	zr, err := gzip.NewReader(f)
	if err != nil {
		t.Fatal(err)
	}
	var g golden
	if err := json.NewDecoder(zr).Decode(&g); err != nil {
		t.Fatal(err)
	}
	return &g
}

var adapterByID = map[string]adapters.Adapter{"claude": claude.New(), "codex": codex.New(), "omp": omp.New()}

func TestGoldenParse(t *testing.T) {
	g := loadGolden(t)
	if len(g.Cases) < 100 {
		t.Fatalf("golden has only %d cases", len(g.Cases))
	}
	bad := 0
	for i, c := range g.Cases {
		got := adaptertest.RunGo(adapterByID[c.Adapter], c.Case)
		if d := adaptertest.Diff(c.Expect, got); d != "" {
			bad++
			if bad <= 8 {
				t.Errorf("case %d (%s, %s %s):\n%s", i, c.Name, c.Adapter, c.Ref.SessionHint, d)
			}
		}
	}
	if bad > 0 {
		t.Errorf("%d of %d cases differ", bad, len(g.Cases))
	}
	if adaptertest.RedactStub() {
		t.Log("redact is still a stub: clip-produced fields (text/title/branch/summary) are not compared yet")
	}
}

func raw(a string) jv.Raw {
	if a == "undefined" {
		return nil
	}
	return jv.Raw(a)
}

func str(a string) (string, bool) { return raw(a).Str() }

func canonJSON(s string) any {
	var v any
	if err := json.Unmarshal([]byte(s), &v); err != nil {
		return s
	}
	return v
}

func planView(p *event.Plan) any {
	if p == nil {
		return nil
	}
	return adaptertest.Canon(adaptertest.View(event.Event{Plan: p})).(map[string]any)["plan"]
}

func TestGoldenHelpers(t *testing.T) {
	g := loadGolden(t)
	counts := map[string][2]int{}
	stubClip := adaptertest.RedactStub()
	for _, c := range g.Calls {
		var want any = "undefined"
		if c.Result != nil {
			want = canonJSON(*c.Result)
			if *c.Result == "undefined" {
				want = "undefined"
			}
		}
		arg := func(i int) string {
			if i < len(c.Args) {
				return c.Args[i]
			}
			return "undefined"
		}
		var got any
		skip := false
		switch c.Fn {
		case "safe.safeCount":
			got = float64(safe.CountRaw(raw(arg(0))))
		case "safe.safeCost":
			if p := safe.CostRaw(raw(arg(0))); p != nil {
				got = *p
			} else {
				got = "undefined"
			}
		case "safe.toMs":
			ahead := safe.MaxFutureMs
			if f, ok := raw(arg(1)).Num(); ok {
				ahead = f
			} else if raw(arg(1)).Defined() {
				skip = true
			}
			// The JS cap was now+ahead at recording time: keep the same absolute cutoff.
			ahead = c.Now + ahead - jsx.NowMs()
			v := raw(arg(0))
			if v.Kind() != jv.Num && v.Kind() != jv.Str {
				if v.Truthy() {
					skip = true
				}
			}
			if t, ok := safe.ToMs(v, ahead); ok {
				got = t
			} else {
				got = nil
			}
		case "safe.clip":
			if stubClip {
				skip = true
				break
			}
			n := 160
			if f, ok := raw(arg(1)).Num(); ok {
				n = int(f)
			}
			got = safe.ClipRaw(raw(arg(0)), n)
		case "safe.spawnedHarnesses":
			s, ok := str(arg(0))
			if !ok {
				skip = true
				break
			}
			out := []any{}
			for _, h := range safe.SpawnedHarnesses(s) {
				out = append(out, h)
			}
			got = out
		case "safe.isInjectedWrapper":
			s, ok := str(arg(0))
			got = ok && safe.IsInjectedWrapper(s)
		case "safe.isDeniedPath":
			s, ok := str(arg(0))
			got = !ok || safe.IsDeniedPath(s)
		case "safe.cutoffMs":
			now, ok := raw(arg(1)).Num()
			if !ok {
				skip = true
				break
			}
			since, ok := raw(arg(0)).Finite()
			if !ok {
				got = 0.0
				break
			}
			got = safe.CutoffMs(since, now)
		case "safe.guardTable":
			name, ok := str(arg(0))
			if !ok {
				skip = true
				break
			}
			id := raw(arg(1)).S()
			if id == "" && c.Throws == nil {
				skip = true // the JS had tables every adapter may read; now each one belongs to a harness
				break
			}
			if err := safe.GuardTable(name, id); err != nil {
				if c.Throws == nil || *c.Throws != "KULIS_DENIED" {
					t.Errorf("guardTable(%s) denied, JS allowed", name)
				}
				counts[c.Fn] = [2]int{counts[c.Fn][0] + 1, counts[c.Fn][1]}
				continue
			}
			got = name
		case "safe.kulisStateDir":
			h, ok := str(arg(0))
			if !ok || runtime.GOOS == "windows" {
				skip = true
				break
			}
			got = safe.KulisStateDir(h)
		case "safe.adapterRoots":
			id, ok := str(arg(0))
			if !ok || runtime.GOOS == "windows" {
				skip = true
				break
			}
			e := raw(arg(1))
			env := harness.Env{Home: e.Get("home").S(), Platform: e.Get("platform").S(), Vars: map[string]string{}}
			e.Get("vars").Fields(func(k string, v jv.Raw) bool {
				if s, ok := v.Str(); ok {
					env.Vars[k] = s
				}
				return true
			})
			if env.Home == "" {
				skip = true
				break
			}
			out := []any{}
			for _, r := range safe.AdapterRoots(id, env) {
				out = append(out, r)
			}
			got = out
		case "kit.normalizePlan":
			name, ok := str(arg(0))
			if !ok {
				skip = true
				break
			}
			if p := kit.NormalizePlan(name, raw(arg(1))); p != nil {
				got = planView(p)
			} else {
				got = nil
			}
		case "kit.toolSig":
			name, ok := str(arg(0))
			if !ok {
				skip = true
				break
			}
			got = kit.ToolSig(name, raw(arg(1)))
		case "kit.errorSig":
			name := raw(arg(0)).JSString()
			e := raw(arg(1))
			et := ""
			if !e.Nullish() {
				et = e.JSString()
			}
			got = kit.ErrorSig(name, et)
		case "kit.filesFromToolInput":
			name, ok := str(arg(0))
			if !ok {
				got = []any{}
				break
			}
			out := []any{}
			for _, f := range kit.FilesFromToolInput(name, raw(arg(1)), raw(arg(2)).S()) {
				out = append(out, f)
			}
			got = out
		case "kit.parseApplyPatchFiles":
			s, _ := str(arg(0))
			out := []any{}
			for _, f := range kit.ParseApplyPatchFiles(s, raw(arg(1)).S()) {
				out = append(out, f)
			}
			got = out
		case "kit.cleanPlanText":
			s, _ := str(arg(0))
			n := 0
			if f, ok := raw(arg(1)).Num(); ok {
				n = int(f)
				if n <= 0 {
					skip = true
				}
			}
			got = kit.CleanPlanText(s, n)
		case "kit.parseWorkflowMeta":
			s, _ := str(arg(0))
			if ts := kit.ParseWorkflowMeta(s); ts != nil {
				out := []any{}
				for _, x := range ts {
					out = append(out, x)
				}
				got = out
			} else {
				got = nil
			}
		case "kit.uriToPath":
			s, _ := str(arg(0))
			if p, ok := kit.URIToPath(s); ok {
				got = p
			} else {
				got = "undefined"
			}
		case "codex.codexUserText":
			s, ok := str(arg(0))
			if !ok {
				skip = true
				break
			}
			if v, ok := codex.CodexUserText(s); ok {
				got = v
			} else {
				got = nil
			}
		default:
			skip = true // filesystem-dependent or internal helpers (dirExists, assertReadable, detectRoots, ...)
		}
		n := counts[c.Fn]
		if skip {
			n[1]++
			counts[c.Fn] = n
			continue
		}
		n[0]++
		counts[c.Fn] = n
		if c.Throws != nil {
			t.Errorf("%s(%v): JS threw %s, Go returned %v", c.Fn, short(c.Args), *c.Throws, got)
			continue
		}
		if !reflect.DeepEqual(adaptertest.Canon(want), adaptertest.Canon(got)) {
			t.Errorf("%s(%v):\n  want %v\n  got  %v", c.Fn, short(c.Args), want, got)
		}
	}
	for _, fn := range sortedFns(counts) {
		t.Logf("%-32s checked %5d skipped %5d", fn, counts[fn][0], counts[fn][1])
	}
}

func short(args []string) []string {
	out := make([]string, len(args))
	for i, a := range args {
		if len(a) > 160 {
			a = a[:160] + "..."
		}
		out[i] = a
	}
	return out
}

func sortedFns(m map[string][2]int) []string {
	keys := map[string]bool{}
	for k := range m {
		keys[k] = true
	}
	return adaptertest.SortedKeys(keys)
}
