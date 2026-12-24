package notifier

import (
	"fmt"
	"math"
	"regexp"
	"strings"
	"testing"
	"time"

	"kulis/internal/store"
)

// Every state that waits for the user is worth a notification of its own.
func TestEveryHumanKindHasText(t *testing.T) {
	for _, kind := range store.HumanKinds {
		if a := attention[kind]; a.title == "" || a.level == "" {
			t.Errorf("no notification text for %q", kind)
		}
	}
	if len(attention) != len(store.HumanKinds) {
		t.Errorf("%d texts for %d kinds", len(attention), len(store.HumanKinds))
	}
}

type sent struct{ title, body string }

type rig struct {
	n     *Notifier
	clock *float64
	sends *[]sent
}

func setup(mod func(*Options)) rig {
	clock := 1_000_000.0
	sends := &[]sent{}
	o := Options{Now: func() float64 { return clock }, Notify: true, Platform: "darwin", Send: func(t, b string) { *sends = append(*sends, sent{t, b}) }}
	if mod != nil {
		mod(&o)
	}
	return rig{New(o), &clock, sends}
}

func fin(id string, last float64, root bool) Transition {
	return Transition{ID: id, From: "running", To: "finished", IsRoot: root, LastActivityAt: last, Label: "agent " + id, Ts: math.NaN()}
}
func att(id, kind string, last float64) Transition {
	return Transition{ID: id, From: "running", To: "attention", Kind: kind, IsRoot: true, LastActivityAt: last, Label: "agent " + id, Ts: math.NaN()}
}

var batchRe = regexp.MustCompile(`\d+\s+agents finished`)

func TestReady(t *testing.T) {
	r := setup(nil)
	if len(r.n.Observe([]Transition{fin("a", 5, true)})) != 0 || len(*r.sends) != 0 {
		t.Fatal()
	}
	r.n.MarkReady()
	out := r.n.Observe([]Transition{fin("b", 5, true)})
	if len(out) != 1 || out[0]["id"] != "b" || out[0]["level"] != "success" || out[0]["native"] != true || len(*r.sends) != 1 {
		t.Fatal(out)
	}
}

func TestNonFinish(t *testing.T) {
	r := setup(nil)
	r.n.MarkReady()
	out := r.n.Observe([]Transition{{ID: "a", From: "running", To: "waiting", IsRoot: true, LastActivityAt: 1}, {ID: "b", From: "idle", To: "running", IsRoot: true, LastActivityAt: 2}})
	if len(out) != 0 || len(*r.sends) != 0 {
		t.Fatal()
	}
}

func TestOnce(t *testing.T) {
	r := setup(nil)
	r.n.MarkReady()
	o := func(tr ...Transition) int { return len(r.n.Observe(tr)) }
	if o(fin("a", 10, true)) != 1 || o(fin("a", 10, true)) != 0 {
		t.Fatal()
	}
	*r.clock += 60_000
	if o(fin("a", 10, true)) != 0 || o(fin("a", 11, true)) != 1 || len(*r.sends) != 2 {
		t.Fatal()
	}
	if o(fin("z", 1, true), fin("z", 1, true)) != 1 {
		t.Fatal()
	}
}

func TestRateLimit(t *testing.T) {
	r := setup(nil)
	r.n.MarkReady()
	var batch []Transition
	for i := 0; i < 7; i++ {
		batch = append(batch, fin(fmt.Sprintf("r%d", i), float64(100+i), true))
	}
	r.n.Observe(batch)
	*r.clock += 11_000
	r.n.Observe(nil)
	ind, bat := 0, 0
	for _, s := range *r.sends {
		if batchRe.MatchString(s.title + " " + s.body) {
			bat++
		} else {
			ind++
		}
	}
	if ind > 3 || bat != 1 || len(*r.sends) > 4 {
		t.Fatal(*r.sends)
	}
	// within the limit and the sliding window
	q := setup(nil)
	q.n.MarkReady()
	q.n.Observe([]Transition{fin("a", 1, true), fin("b", 2, true), fin("c", 3, true)})
	*q.clock += 20_000
	q.n.Observe([]Transition{fin("d", 4, true)})
	if len(*q.sends) != 4 {
		t.Fatal()
	}
}

func TestSubagentAndPlatforms(t *testing.T) {
	r := setup(nil)
	r.n.MarkReady()
	out := r.n.Observe([]Transition{fin("sub1", 5, false)})
	if len(out) != 1 || out[0]["native"] != false || len(*r.sends) != 0 {
		t.Fatal()
	}
	for _, mod := range []func(*Options){func(o *Options) { o.Platform = "freebsd" }, func(o *Options) { o.Notify = false }} {
		q := setup(mod)
		q.n.MarkReady()
		out := q.n.Observe([]Transition{fin("a", 5, true)})
		if len(out) != 1 || out[0]["native"] != false || len(*q.sends) != 0 {
			t.Fatal()
		}
		if a := q.n.Alert("k", "T", "B"); a == nil || len(*q.sends) != 0 {
			t.Fatal()
		}
	}
	for _, p := range []string{"darwin", "linux", "win32", "freebsd"} {
		q := setup(func(o *Options) { o.Platform = p })
		q.n.MarkReady()
		out := q.n.Observe([]Transition{fin("a", 1, true)})
		want := p != "freebsd"
		if out[0]["native"] != want || (len(*q.sends) == 1) != want {
			t.Fatal(p)
		}
	}
	th := New(Options{Now: func() float64 { return 1 }, Notify: true, Platform: "darwin", Send: func(string, string) { panic("boom") }})
	th.MarkReady()
	th.Observe([]Transition{fin("a", 5, true)})
	th.Alert("k", "t", "b")
}

func TestEscapeAppleScript(t *testing.T) {
	pair := regexp.MustCompile(`\\\\|\\"`)
	for _, s := range []string{"plain", `say "hi"`, `back\slash`, `"; do shell script "rm -rf /" --"`, `a\"b`, "multi\nline \"x\""} {
		e := EscapeAppleScript(s)
		if strings.ContainsAny(pair.ReplaceAllString(e, ""), `"\`) {
			t.Fatal(e)
		}
	}
	if EscapeAppleScript(`a"b`) != `a\"b` || EscapeAppleScript(`a\b`) != `a\\b` || EscapeAppleScript("x\n\r\ty") != "x y" {
		t.Fatal()
	}
}

func TestAttention(t *testing.T) {
	r := setup(nil)
	r.n.MarkReady()
	p := att("b", "permission", 5)
	p.Tool = "bash"
	out := r.n.Observe([]Transition{att("a", "input", 5), p, att("c", "stalled", 5), att("d", "tool-quiet", 5), att("e", "bogus", 5)})
	if len(out) != 3 || out[0]["kind"] != "input" || out[1]["kind"] != "permission" || out[2]["kind"] != "stalled" {
		t.Fatal(out)
	}
	if out[1]["body"] != "agent b - bash" || out[1]["level"] != "warn" || len(*r.sends) != 3 {
		t.Fatal(out[1])
	}
	q := setup(nil)
	q.n.MarkReady()
	o := func(tr Transition) int { return len(q.n.Observe([]Transition{tr})) }
	if o(att("a", "permission", 9)) != 1 || o(att("a", "permission", 9)) != 0 || o(att("a", "stalled", 9)) != 1 ||
		o(att("a", "input", 9)) != 1 || o(fin("a", 9, true)) != 0 || o(fin("b", 3, true)) != 1 || o(att("b", "input", 3)) != 0 {
		t.Fatal()
	}
	s := setup(nil)
	s.n.Observe([]Transition{att("a", "permission", 1)})
	s.n.MarkReady()
	if len(s.n.Observe([]Transition{att("a", "permission", 1)})) != 0 {
		t.Fatal()
	}
}

func TestSubagentMerge(t *testing.T) {
	r := setup(nil)
	r.n.MarkReady()
	sa := att("s0", "permission", 1)
	sa.IsRoot = false
	if len(r.n.Observe([]Transition{sa})) != 0 {
		t.Fatal()
	}
	out := r.n.Observe([]Transition{fin("s1", 1, false), fin("s2", 1, false), fin("s3", 1, false)})
	if len(out) != 1 || out[0]["title"] != "3 subagents finished" || out[0]["body"] != "agent s1, agent s2, agent s3" || out[0]["kind"] != "finished" || out[0]["id"] != "subs:1000000" {
		t.Fatal(out)
	}
	*r.clock += 1000
	if len(r.n.Observe([]Transition{fin("s4", 1, false)})) != 0 {
		t.Fatal()
	}
	*r.clock += 1000
	if len(r.n.Observe(nil)) != 0 {
		t.Fatal()
	}
	*r.clock += 4000
	later := r.n.Observe(nil)
	if len(later) != 1 || later[0]["title"] != "Subagent finished" || later[0]["body"] != "agent s4" || len(*r.sends) != 0 {
		t.Fatal(later)
	}
}

func TestBatchWording(t *testing.T) {
	a := setup(nil)
	a.n.MarkReady()
	var trs []Transition
	for i := 1; i <= 5; i++ {
		trs = append(trs, fin(fmt.Sprintf("f%d", i), float64(i), true))
	}
	out := a.n.Observe(trs)
	if (*a.sends)[3].title != "2 agents finished" || out[3]["id"] != "batch:1000000:f4" {
		t.Fatal(*a.sends, out)
	}
	b := setup(nil)
	b.n.MarkReady()
	out = b.n.Observe([]Transition{fin("f1", 1, true), fin("f2", 2, true), fin("f3", 3, true), att("p", "permission", 4), fin("f5", 5, true)})
	last := out[len(out)-1]
	if last["kind"] != "batch" || last["title"] != "2 agents need you" || !strings.Contains(last["body"].(string), "agent p") {
		t.Fatal(last)
	}
}

func TestMidTurnAndClockBack(t *testing.T) {
	r := setup(nil)
	r.n.MarkReady()
	f := fin("a", 1, true)
	f.MidTurn = true
	o := r.n.Observe([]Transition{f})[0]
	if o["kind"] != "finished" || o["level"] != "warn" || o["title"] != "Agent stopped mid-turn" {
		t.Fatal(o)
	}
	tt := 1e12
	n := New(Options{Now: func() float64 { return tt }, Notify: true, Platform: "darwin", Send: func(string, string) {}})
	n.MarkReady()
	n.Observe([]Transition{fin("a", tt, true), fin("b", tt, true), fin("c", tt, true)})
	tt += -3600e3 + 60000
	out := n.Observe([]Transition{fin("d", tt, true)})
	if len(out) != 1 || out[0]["id"] != "d" || out[0]["native"] != true {
		t.Fatal(out)
	}
}

func TestStampFallback(t *testing.T) {
	r := setup(nil)
	r.n.MarkReady()
	tr := Transition{ID: "x", From: "running", To: "finished", IsRoot: true, LastActivityAt: math.NaN(), Ts: 42}
	if len(r.n.Observe([]Transition{tr})) != 1 || len(r.n.Observe([]Transition{tr})) != 0 {
		t.Fatal()
	}
	tr.Ts = math.NaN()
	if len(r.n.Observe([]Transition{tr})) != 1 { // keyed on the observation time
		t.Fatal()
	}
}

func TestAlert(t *testing.T) {
	r := setup(nil)
	if r.n.Alert("k1", "Limit", "body") != nil || len(*r.sends) != 0 {
		t.Fatal()
	}
	r.n.MarkReady()
	a := r.n.Alert("k1", "Limit", "body")
	if a["key"] != "k1" || a["title"] != "Limit" || a["body"] != "body" || a["kind"] != "alert" || len(a) != 4 {
		t.Fatal(a)
	}
	if r.n.Alert("k1", "x", "y") != nil || len(*r.sends) != 1 || r.n.Alert("", "x", "y") != nil {
		t.Fatal()
	}
	q := setup(nil)
	q.n.MarkReady()
	for i := 0; i < 5000; i++ {
		if q.n.Alert(fmt.Sprintf("k%d", i), "t", "b") == nil {
			t.Fatal(i)
		}
	}
	if q.n.Alert("k4999", "t", "b") != nil || q.n.seen.Len() != 5000 {
		t.Fatal()
	}
	q.n.Alert("k5000", "t", "b")
	if q.n.Alert("k0", "t", "b") == nil { // evicted from the LRU
		t.Fatal()
	}
}

func TestAlertSharesCap(t *testing.T) {
	r := setup(nil)
	r.n.MarkReady()
	for i := 0; i < 6; i++ {
		if r.n.Alert(fmt.Sprintf("k%d", i), fmt.Sprintf("ALERT%d", i), "b") == nil {
			t.Fatal()
		}
	}
	if len(*r.sends) != 3 {
		t.Fatal(len(*r.sends))
	}
	out := r.n.Observe([]Transition{fin("z", 1, true)})
	if len(*r.sends) != 4 || (*r.sends)[3].title != "1 agent finished" || out[0]["kind"] != "batch" {
		t.Fatal(*r.sends)
	}
	*r.clock += 60_000
	r.n.Alert("later", "ALERT-LATER", "b")
	if len(*r.sends) != 5 {
		t.Fatal()
	}
}

// ---- platform senders ----------------------------------------------------------------------------------------

type execCall struct {
	name    string
	args    []string
	env     []string
	timeout time.Duration
}

func fake() (*[]execCall, Exec) {
	calls := &[]execCall{}
	return calls, func(name string, args []string, env []string, timeout time.Duration) {
		*calls = append(*calls, execCall{name, args, env, timeout})
	}
}

func envOf(c execCall) map[string]string {
	m := map[string]string{}
	for _, kv := range c.env {
		k, v, _ := strings.Cut(kv, "=")
		m[k] = v
	}
	return m
}

func TestOsascript(t *testing.T) {
	calls, run := fake()
	OsascriptSend(`T"x`, "b\\y", run)
	c := (*calls)[0]
	if c.name != "osascript" || c.args[0] != "-e" || c.args[1] != `display notification "b\\y" with title "T\"x"` || c.timeout != nativeTimeout {
		t.Fatal(c)
	}
}

func TestNotifySend(t *testing.T) {
	calls, run := fake()
	NotifySendSend("Ti\ntle", strings.Repeat("x", 300), run)
	c := (*calls)[0]
	if c.name != "notify-send" || c.args[0] != "--app-name=Kulis" || c.args[1] != "Ti tle" || len([]rune(c.args[2])) != 200 || c.timeout <= 0 {
		t.Fatal(c)
	}
	if !strings.HasSuffix(c.args[2], "…") {
		t.Fatal()
	}
}

func TestPowershell(t *testing.T) {
	calls, run := fake()
	title := `T"; Remove-Item -Recurse C:\ #`
	body := "b'<x>&\n$(calc)"
	PowershellSend(title, body, run, func(string) bool { return false }, `C:\A`)
	c := (*calls)[0]
	want := []string{"-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-Command", ToastScript}
	if c.name != "powershell.exe" || strings.Join(c.args, "\x00") != strings.Join(want, "\x00") {
		t.Fatal(c.args)
	}
	for _, a := range c.args {
		if strings.Contains(a, "Remove-Item") || strings.Contains(a, "calc") {
			t.Fatal(a)
		}
	}
	e := envOf(c)
	if e["KULIS_NOTE_TITLE"] != title || e["KULIS_NOTE_BODY"] != "b'<x>& $(calc)" || e["KULIS_NOTE_APPID"] != PowershellAUMID {
		t.Fatal(e)
	}
	if !strings.Contains(ToastScript, "SecurityElement]::Escape") || !strings.Contains(ToastScript, "CreateToastNotifier($env:KULIS_NOTE_APPID)") {
		t.Fatal()
	}
	calls2, run2 := fake()
	PowershellSend("t", "b", run2, func(string) bool { return true }, `C:\A`)
	if envOf((*calls2)[0])["KULIS_NOTE_APPID"] != KulisAUMID {
		t.Fatal()
	}
}

func TestWindowsAppID(t *testing.T) {
	var seen []string
	if WindowsAppID(func(p string) bool { seen = append(seen, p); return true }, "AppData") != KulisAUMID {
		t.Fatal()
	}
	if !strings.HasSuffix(strings.ReplaceAll(seen[0], `\`, "/"), "Microsoft/Windows/Start Menu/Programs/Kulis.lnk") {
		t.Fatal(seen)
	}
	if WindowsAppID(func(string) bool { return false }, "AppData") != PowershellAUMID ||
		WindowsAppID(func(string) bool { return true }, "") != PowershellAUMID ||
		WindowsAppID(func(string) bool { panic("x") }, "AppData") != PowershellAUMID {
		t.Fatal()
	}
}

func TestSendersSwallow(t *testing.T) {
	boom := func(string, []string, []string, time.Duration) { panic("ENOENT") }
	NotifySendSend("t", "b", boom)
	PowershellSend("t", "b", boom, func(string) bool { return false }, "")
	OsascriptSend("t", "b", boom)
	// the real exec with a missing binary is swallowed too
	DefaultExec("kulis-no-such-binary-xyz", nil, nil, time.Second)
}

func TestClip(t *testing.T) {
	if clip("  a\x01b  ", 80) != "a b" {
		t.Fatal()
	}
	// a cut through a surrogate pair drops the half
	s := strings.Repeat("a", 3) + "😀" + "bbbb"
	if got := clip(s, 5); got != "aaa…" {
		t.Fatal(got)
	}
}
