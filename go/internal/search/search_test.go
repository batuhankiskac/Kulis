package search

// Ports of the original JS test search plus the search cases of bughunt-r2-core, bughunt-r5-core and bughunt-r25.

import (
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"strings"
	"testing"
	"unicode/utf16"
	"unicode/utf8"

	"kulis/internal/event"
	"kulis/internal/redact"
)

var NaN = math.NaN()

func msg(sid string, ts float64, text, role, key string) *event.Event {
	if role == "" {
		role = "user"
	}
	if key == "" {
		key = fmt.Sprintf("%s:%v:%s", sid, ts, text)
	}
	return &event.Event{Key: key, Harness: "claude", SessionID: sid, Ts: ts, Type: "message", Role: role, Text: text}
}

func results(r map[string]any) []map[string]any {
	var out []map[string]any
	for _, x := range r["results"].([]any) {
		out = append(out, x.(map[string]any))
	}
	return out
}

func js(v any) string { b, _ := json.Marshal(v); return string(b) }

// sliceUnits is snippet.slice(a, b) in UTF-16 units.
func sliceUnits(s string, a, b int) string {
	u := utf16.Encode([]rune(s))
	return string(utf16.Decode(u[a:b]))
}

func TestANDCaseNewestRanges(t *testing.T) {
	s := New(Options{})
	s.Index(msg("a", 100, "Fix the Login bug", "", ""), Meta{Harness: "claude", Project: "acme"})
	s.Index(msg("b", 300, "login page styling", "assistant", ""), Meta{Harness: "omp", Project: "web"})
	s.Index(msg("c", 200, "unrelated", "", ""), Meta{Harness: "claude", Project: "acme"})
	r := results(s.Query("LOGIN fix", 50, NaN))
	if len(r) != 1 || r[0]["sid"] != "a" || r[0]["project"] != "acme" || r[0]["kind"] != "user" {
		t.Fatal(js(r))
	}
	if js(r[0]["ranges"]) != "[[0,3],[8,13]]" {
		t.Fatal(js(r[0]["ranges"]))
	}
	r2 := results(s.Query("login", 50, NaN))
	if len(r2) != 2 || r2[0]["sid"] != "b" || r2[1]["sid"] != "a" || r2[0]["kind"] != "assistant" || r2[0]["harness"] != "omp" {
		t.Fatal(js(r2))
	}
}

func TestToolsAndFiles(t *testing.T) {
	s := New(Options{})
	s.Index(&event.Event{Key: "t", Harness: "claude", SessionID: "a", Ts: 1, Type: "tool", Tool: &event.Tool{Name: "Edit", Summary: "/w/p/app.js", Files: []string{"/w/p/app.js"}}}, Meta{Harness: "claude", Project: "p"})
	r := results(s.Query("app.js", 50, NaN))
	kinds := map[string]bool{}
	for _, x := range r {
		kinds[x["kind"].(string)] = true
	}
	if len(r) != 2 || !kinds["file"] || !kinds["tool"] {
		t.Fatal(js(r))
	}
}

func TestRedacts(t *testing.T) {
	re := regexp.MustCompile(`sk-[A-Za-z0-9]+`)
	s := New(Options{Redact: func(t string) string { return re.ReplaceAllString(t, "[redacted]") }})
	key := "sk-" + "SECRET12345"
	s.Index(msg("a", 1, "my key is "+key+" ok", "", ""), Meta{})
	if len(results(s.Query("sk-secret", 50, NaN))) != 0 {
		t.Fatal("secret indexed")
	}
	r := s.Query("key is", 50, NaN)
	if strings.Contains(js(r), "SECRET12345") || !strings.Contains(results(r)[0]["snippet"].(string), "[redacted]") {
		t.Fatal(js(r))
	}
}

func TestClipAndWindow(t *testing.T) {
	s := New(Options{})
	s.Index(msg("a", 1, strings.Repeat("x", 1000), "", ""), Meta{})
	if sn := results(s.Query("xx", 50, NaN))[0]["snippet"].(string); utf8.RuneCountInString(sn) != 160 {
		t.Fatal(len(sn))
	}
	s.Index(msg("a", 2, strings.Repeat("x", 390)+"hit"+strings.Repeat("x", 600), "", ""), Meta{})
	if len(results(s.Query("hit", 50, NaN))) != 1 {
		t.Fatal("hit")
	}
	s.Index(msg("a", 3, strings.Repeat("x", 400)+"late", "", ""), Meta{})
	if len(results(s.Query("late", 50, NaN))) != 0 {
		t.Fatal("late")
	}
}

func TestCaps(t *testing.T) {
	s := capped(3, 5, Options{})
	for i := 0; i < 6; i++ {
		s.Index(msg("a", float64(i), fmt.Sprintf("alpha %d", i), "", ""), Meta{})
	}
	if s.live != 3 {
		t.Fatal(s.live)
	}
	var ts []float64
	for _, r := range results(s.Query("alpha", 50, NaN)) {
		ts = append(ts, r["ts"].(float64))
	}
	if js(ts) != "[5,4,3]" {
		t.Fatal(ts)
	}
	for i := 0; i < 3; i++ {
		s.Index(msg("b", float64(10+i), fmt.Sprintf("beta %d", i), "", ""), Meta{})
	}
	for i := 0; i < 3; i++ {
		s.Index(msg("c", float64(20+i), fmt.Sprintf("gamma %d", i), "", ""), Meta{})
	}
	if s.live != 5 || len(results(s.Query("alpha", 50, NaN))) != 0 {
		t.Fatal(s.live)
	}
}

func TestDuplicateKeys(t *testing.T) {
	s := New(Options{})
	s.Index(msg("a", 1, "same", "user", "k1"), Meta{})
	s.Index(msg("a", 1, "same", "user", "k1"), Meta{})
	if s.live != 1 {
		t.Fatal(s.live)
	}
}

func TestLimitClampTruncated(t *testing.T) {
	s := New(Options{})
	for i := 0; i < 80; i++ {
		s.Index(msg(fmt.Sprintf("s%d", i), float64(i), fmt.Sprintf("needle %d", i), "", ""), Meta{})
	}
	r := s.Query("needle", 500, NaN)
	if len(results(r)) != 50 || r["truncated"] != true {
		t.Fatal(len(results(r)))
	}
	if len(results(s.Query("needle", 0, NaN))) != 1 {
		t.Fatal("limit 0")
	}
	if s.Query("needle 7", 50, NaN)["truncated"] != false {
		t.Fatal("truncated")
	}
}

func TestBudget(t *testing.T) {
	tt := 0.0
	s := New(Options{Now: func() float64 { return tt }})
	for i := 0; i < 1000; i++ {
		s.Index(msg(fmt.Sprintf("s%d", i), float64(i), fmt.Sprintf("hay %d", i), "", ""), Meta{})
	}
	if len(results(s.Query("hay", 50, 1000))) != 50 {
		t.Fatal("full")
	}
	cut := s.Query("hay", 50, 0)
	if cut["truncated"] != true || len(results(cut)) > 50 {
		t.Fatal(js(cut))
	}
}

func TestGarbage(t *testing.T) {
	s := New(Options{})
	if js(s.Query("", 50, NaN)) != `{"results":[],"truncated":false}` || js(s.Query("  \t ", 50, NaN)) != `{"results":[],"truncated":false}` {
		t.Fatal("empty")
	}
	for _, j := range []*event.Event{nil, {}, {SessionID: "a", Type: "message"}, {SessionID: "a", Type: "tool"}} {
		s.Index(j, Meta{})
	}
	s2 := New(Options{Redact: func(string) string { panic("x") }, Now: func() float64 { panic("y") }})
	s2.Index(msg("a", NaN, "text", "", ""), Meta{})
	_ = s2.Query("text", 50, NaN)
	s.ForgetSession("")
	s.ForgetSession("nobody")
}

func TestPerSessionEvictionNoDeadRetained(t *testing.T) {
	s := capped(5, 1000, Options{})
	for i := 0; i < 20000; i++ {
		s.Index(msg("a", float64(i), fmt.Sprintf("needle %d", i), "user", fmt.Sprintf("k%d", i)), Meta{})
	}
	if s.live != 5 {
		t.Fatal(s.live)
	}
	calls := 0
	s2 := capped(5, 1000, Options{Now: func() float64 { calls++; return float64(calls) }})
	for i := 0; i < 20000; i++ {
		s2.Index(msg("a", float64(i), fmt.Sprintf("needle %d", i), "user", fmt.Sprintf("k%d", i)), Meta{})
	}
	calls = 0
	r := s2.Query("needle", 50, 1e9)
	if len(results(r)) != 5 || calls > 10 {
		t.Fatal(len(results(r)), calls)
	}
}

func TestGlobalEviction(t *testing.T) {
	s := capped(500, 100, Options{})
	for i := 0; i < 20000; i++ {
		s.Index(msg("a", float64(i), fmt.Sprintf("needle %d", i), "user", fmt.Sprintf("k%d", i)), Meta{})
	}
	if s.live != 100 || len(results(s.Query("needle", 50, NaN))) != 50 {
		t.Fatal(s.live)
	}
	if l := s.bySid["a"]; len(l.list)-l.head > 2*l.count+64 {
		t.Fatal("session list grew", len(l.list), l.head)
	}
}

func TestR6NoHalfSurrogate(t *testing.T) {
	s := New(Options{})
	s.Index(msg("a", 1, strings.Repeat("x", 399)+"\U0001F600tail", "user", "k"), Meta{Harness: "claude", Project: "p"})
	r := results(s.Query("xxx", 50, NaN))
	if len(r) != 1 || !utf8.ValidString(r[0]["snippet"].(string)) || strings.ContainsRune(r[0]["snippet"].(string), utf8.RuneError) {
		t.Fatal(js(r))
	}
}

func TestC2TurkishRanges(t *testing.T) {
	s := New(Options{})
	s.Index(&event.Event{SessionID: "a", Type: "message", Role: "user", Text: "İİİİ merhaba dünya", Key: "1", Ts: 1}, Meta{})
	r := results(s.Query("merhaba", 50, NaN))[0]
	if js(r["ranges"]) != "[[5,12]]" || sliceUnits(r["snippet"].(string), 5, 12) != "merhaba" {
		t.Fatal(js(r))
	}
	r2 := results(s.Query("İİ", 50, NaN))[0]
	if js(r2["ranges"]) != "[[0,4]]" {
		t.Fatal(js(r2))
	}
}

func TestR25SnippetFitsClip(t *testing.T) {
	rd := redact.New("/home/demo", "demo", false)
	s := New(Options{Redact: func(t string) string { return rd.StrN(t, 400) }})
	s.Index(&event.Event{SessionID: "a", Type: "message", Role: "user", Text: strings.Repeat("y", 300) + " needle " + strings.Repeat("z", 80)}, Meta{})
	o := rd.Deep(s.Query("needle", 50, NaN)).(map[string]any)["results"].([]any)[0].(map[string]any)
	sn := o["snippet"].(string)
	if len(utf16.Encode([]rune(sn))) > 160 {
		t.Fatal(len(sn))
	}
	rg := o["ranges"].([]any)
	if len(rg) != 1 {
		t.Fatal(js(rg))
	}
	ab := rg[0].([]any)
	a, b := toInt(ab[0]), toInt(ab[1])
	if sliceUnits(sn, a, b) != "needle" {
		t.Fatal(sn, a, b)
	}
}

func toInt(v any) int {
	switch x := v.(type) {
	case int:
		return x
	case float64:
		return int(x)
	case int64:
		return int(x)
	}
	panic(fmt.Sprintf("%T", v))
}

func TestR57NewestAndNFD(t *testing.T) {
	s := New(Options{})
	s.Index(&event.Event{SessionID: "new", Type: "message", Role: "user", Text: "needle here", Ts: 9e12, Key: "n"}, Meta{})
	for i := 1; i <= 6000; i++ {
		s.Index(&event.Event{SessionID: fmt.Sprintf("old%d", i%50), Type: "message", Role: "user", Text: fmt.Sprintf("needle %d", i), Ts: float64(i), Key: fmt.Sprintf("o%d", i)}, Meta{})
	}
	r := s.Query("needle", 50, 1e9)
	if results(r)[0]["ts"] != 9e12 || r["truncated"] != true {
		t.Fatal(js(results(r)[0]))
	}
	s.Index(&event.Event{SessionID: "x", Type: "message", Role: "user", Text: "re\u0301sume\u0301.md updated", Ts: 1e13, Key: "nfd"}, Meta{})
	if len(results(s.Query("résumé", 50, 1e9))) != 1 {
		t.Fatal("nfd")
	}
}

func TestR89AllTokensFilter(t *testing.T) {
	s := New(Options{})
	s.Index(&event.Event{SessionID: "a", Type: "message", Role: "user", Text: "one two three four five six seven eight nine", Ts: 1}, Meta{})
	if len(results(s.Query("one two three four five six seven eight NOPE", 50, NaN))) != 0 {
		t.Fatal("NOPE matched")
	}
	if len(results(s.Query("one two three four five six seven eight nine", 50, NaN))) != 1 {
		t.Fatal("no match")
	}
}

func TestForgetSession(t *testing.T) {
	s := New(Options{})
	s.Index(msg("a", 1, "alpha one", "", ""), Meta{})
	s.Index(msg("b", 2, "alpha two", "", ""), Meta{})
	s.ForgetSession("a")
	if s.live != 1 {
		t.Fatal(s.live)
	}
	r := results(s.Query("alpha", 50, NaN))
	if len(r) != 1 || r[0]["sid"] != "b" {
		t.Fatal(js(r))
	}
}

func TestWindowAstral(t *testing.T) {
	// A hit after astral characters: ranges count UTF-16 units and the window never splits a pair.
	s := New(Options{})
	s.Index(msg("a", 1, strings.Repeat("\U0001F600", 150)+" needle "+strings.Repeat("z", 50), "", ""), Meta{})
	r := results(s.Query("needle", 50, NaN))[0]
	sn := r["snippet"].(string)
	ab := r["ranges"].([]any)[0].([]any)
	if sliceUnits(sn, ab[0].(int), ab[1].(int)) != "needle" || strings.ContainsRune(sn, utf8.RuneError) || len(utf16.Encode([]rune(sn))) > 160 {
		t.Fatal(sn, ab)
	}
}

func capped(perSession, global int, o Options) *Search {
	s := New(o)
	s.perSession, s.global = perSession, global
	return s
}
