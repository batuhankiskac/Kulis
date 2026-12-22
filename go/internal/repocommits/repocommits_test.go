package repocommits

// Ports of the parseReflog/createRepoCommits cases of the original JS test repo-commits. Object ids are built at runtime
// (strings.Repeat), never written out.

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"sort"
	"strings"
	"testing"
)

const baseS = 1700000000
const baseMs = float64(baseS) * 1000

var NaN = math.NaN()

func sha(ch string) string { return strings.Repeat(ch, 40) }

type L struct {
	old, neu, name, email string
	sec                   int64
	tz, msg               string
}

func (l L) String() string {
	if l.old == "" {
		l.old = sha("0")
	}
	if l.name == "" {
		l.name = "Alice Example"
	}
	if l.email == "" {
		l.email = "alice@example.test"
	}
	if l.tz == "" {
		l.tz = "+0000"
	}
	return fmt.Sprintf("%s %s %s <%s> %d %s\t%s", l.old, l.neu, l.name, l.email, l.sec, l.tz, l.msg)
}

func reflogText(ls []L) string {
	s := append([]L(nil), ls...)
	sort.SliceStable(s, func(i, j int) bool { return s[i].sec < s[j].sec })
	var parts []string
	for _, l := range s {
		parts = append(parts, l.String())
	}
	return strings.Join(parts, "\n") + "\n"
}

func lines(ls ...L) string {
	var parts []string
	for _, l := range ls {
		parts = append(parts, l.String())
	}
	return strings.Join(parts, "\n")
}

func js(v any) string { b, _ := json.Marshal(v); return string(b) }

func ip(n int) *int { return &n }

func TestParseKindsAndIdentity(t *testing.T) {
	now := baseMs + 3600*1000
	text := lines(
		L{neu: sha("a"), sec: baseS, name: "Alice One", email: "alice1@example.test", msg: "commit (initial): first"},
		L{neu: sha("b"), sec: baseS + 600, name: "Bob Two", email: "bob2@example.test", msg: "checkout: moving from main to feature/x"},
		L{neu: sha("c"), sec: baseS + 1200, name: "Carol Three", email: "carol3@example.test", msg: "commit: second"},
		L{neu: sha("d"), sec: baseS + 1800, msg: "merge feature/x: Fast-forward"},
		L{neu: sha("e"), sec: baseS + 2400, msg: "reset: moving to HEAD~1"},
		L{neu: sha("f"), sec: baseS + 3000, msg: "pull origin main: Fast-forward"},
	) + "\n"
	out := ParseReflog(text, DefaultLimit, now)
	var kinds []string
	for _, e := range out {
		kinds = append(kinds, e.Kind)
	}
	if strings.Join(kinds, ",") != "other,reset,merge,commit,checkout,commit" {
		t.Fatal(kinds)
	}
	want := Entry{Sha: sha("a"), Short: "aaaaaaa", Ts: baseS * 1000, Message: "commit (initial): first", Kind: "commit"}
	if out[5] != want {
		t.Fatal(out[5])
	}
	if out[0].Sha != sha("f") || out[0].Short != "fffffff" || out[0].Ts != (baseS+3000)*1000 || out[0].Message != "pull origin main: Fast-forward" {
		t.Fatal(out[0])
	}
	blob := js(out)
	for _, s := range []string{"Alice", "Bob", "Carol", "example.test"} {
		if strings.Contains(blob, s) {
			t.Fatal("identity leaked", s)
		}
	}
}

func TestParseMergeCRLFOrder(t *testing.T) {
	text := strings.Join([]string{
		L{neu: sha("1"), sec: baseS + 300, msg: "commit (merge): merge branch"}.String(),
		L{neu: sha("2"), sec: baseS + 100, msg: "commit: oldest"}.String(),
		L{neu: sha("3"), sec: baseS + 200, msg: "commit: middle"}.String(),
		L{neu: sha("4"), sec: baseS + 400, msg: "reset: moving to abc"}.String() + "\r\n",
	}, "\n")
	out := ParseReflog(text, DefaultLimit, baseMs+600000)
	var ts []float64
	for _, e := range out {
		ts = append(ts, e.Ts)
	}
	if js(ts) != js([]float64{(baseS + 400) * 1000, (baseS + 300) * 1000, (baseS + 200) * 1000, (baseS + 100) * 1000}) || out[1].Kind != "merge" || out[0].Kind != "reset" {
		t.Fatal(js(out))
	}
}

func TestParseSkipsBad(t *testing.T) {
	now := baseMs + 1000
	good := L{neu: sha("a"), sec: baseS, msg: "commit: ok"}.String()
	bad := []string{
		"",
		"not a reflog line",
		L{neu: "abc", sec: baseS, msg: "commit: bad sha"}.String(),
		strings.Replace(L{neu: sha("b"), sec: baseS, msg: "commit: bad identity"}.String(), " <alice@example.test>", " alice@example.test", 1),
		strings.Replace(L{neu: sha("c"), sec: baseS, msg: "commit: bad tz"}.String(), " +0000\t", " +9999\t", 1),
		L{neu: sha("d"), sec: baseS + 3600, msg: "commit: future"}.String(),
		L{neu: sha("e"), sec: 10, msg: "commit: absurd"}.String(),
		strings.Replace(good, "\t", " ", 1),
	}
	if len(ParseReflog(strings.Join(bad, "\n"), DefaultLimit, now)) != 0 {
		t.Fatal("bad accepted")
	}
	if len(ParseReflog(strings.Join(append([]string{good}, bad...), "\n"), DefaultLimit, now)) != 1 {
		t.Fatal("good lost")
	}
	for _, g := range []string{"", strings.Repeat("x", 2_000_000), strings.Repeat("garbage\n", 6000)} {
		if len(ParseReflog(g, DefaultLimit, now)) != 0 {
			t.Fatal("garbage")
		}
	}
}

func TestParseDedupeLimitClip(t *testing.T) {
	now := baseMs + 3600*1000
	l1 := L{neu: sha("a"), sec: baseS + 100, msg: "commit: one"}.String()
	l2 := L{neu: sha("b"), sec: baseS + 200, msg: "commit: two"}.String()
	l3 := L{neu: sha("c"), sec: baseS + 300, msg: "commit: three"}.String()
	msgs := func(es []Entry) string {
		var m []string
		for _, e := range es {
			m = append(m, e.Message)
		}
		return strings.Join(m, "|")
	}
	if got := msgs(ParseReflog(strings.Join([]string{l1, l1, l2, l2, l3}, "\n"), DefaultLimit, now)); got != "commit: three|commit: two|commit: one" {
		t.Fatal(got)
	}
	if got := msgs(ParseReflog(strings.Join([]string{l1, l2, l3}, "\n"), 2, now)); got != "commit: three|commit: two" {
		t.Fatal(got)
	}
	if len(ParseReflog(strings.Join([]string{l1, l2, l3}, "\n"), 0, now)) != 0 {
		t.Fatal("limit 0")
	}
	long := ParseReflog(L{neu: sha("d"), sec: baseS + 400, msg: "commit: " + strings.Repeat("x", 400)}.String(), DefaultLimit, now)
	if len(long) != 1 || len([]rune(long[0].Message)) > 120 || !strings.HasPrefix(long[0].Message, "commit: xxx") {
		t.Fatal(long)
	}
	// An uppercase object id is accepted and lower-cased.
	up := ParseReflog(L{neu: strings.Repeat("A", 40), sec: baseS, msg: "commit: up"}.String(), DefaultLimit, now)
	if len(up) != 1 || up[0].Sha != sha("a") {
		t.Fatal(up)
	}
}

type snapArgs struct {
	sessions []SessionIn
	lines    []L
	projects []ProjectIn
	at       float64
	opts     Options
	read     func(string) (string, bool)
}

func snap(a snapArgs) map[string]any {
	if a.opts.Now == nil {
		a.opts.Now = func() float64 { return baseMs }
	}
	if a.at == 0 {
		a.at = baseMs + 3600*1000
	}
	if a.projects == nil {
		a.projects = []ProjectIn{{Key: "p#1", Name: "p", Root: "/repo/p", Branch: "main", LastTs: NaN}}
	}
	if a.read == nil {
		text := reflogText(a.lines)
		a.read = func(string) (string, bool) { return text, true }
	}
	return New(a.opts).Snapshot(SnapshotInput{At: a.at, Projects: a.projects, Sessions: a.sessions, ReadReflog: a.read})
}

func projects(r map[string]any) []map[string]any {
	var out []map[string]any
	for _, p := range r["projects"].([]any) {
		out = append(out, p.(map[string]any))
	}
	return out
}

func commits(p map[string]any) []map[string]any {
	var out []map[string]any
	for _, c := range p["commits"].([]any) {
		out = append(out, c.(map[string]any))
	}
	return out
}

func TestSnapshotMatchAndNoLeak(t *testing.T) {
	root := "/private/demo/app-repo"
	appKey := "app#abc123"
	ls := []L{
		{neu: sha("a"), sec: baseS, msg: "commit (initial): init"},
		{neu: sha("b"), sec: baseS + 600, msg: "checkout: moving from main to feature/x"},
		{neu: sha("c"), sec: baseS + 1200, msg: "commit: work"},
		{neu: sha("d"), sec: baseS + 1800, msg: "merge feature/x: Fast-forward"},
	}
	sessions := []SessionIn{
		{ID: "sess-1", Harness: "claude", ProjectKey: appKey, StartedAt: baseMs, LastActivityAt: baseMs + 900_000},
		{ID: "sess-other", Harness: "omp", ProjectKey: "other#111111", StartedAt: baseMs, LastActivityAt: baseMs + 3600_000},
	}
	res := New(Options{Now: func() float64 { return baseMs + 3600_000 }}).Snapshot(SnapshotInput{
		At: baseMs + 3600_000,
		Projects: []ProjectIn{
			{Key: appKey, Name: "app", Root: root, Branch: "feature/x", LastTs: NaN},
			{Key: "empty#222222", Name: "empty", Root: "/private/demo/empty", LastTs: NaN},
		},
		Sessions: sessions,
		ReadReflog: func(r string) (string, bool) {
			if r == root {
				return reflogText(ls), true
			}
			return "", false
		},
	})
	if res["generatedAt"] != baseMs+3600_000 || res["total"] != 4 || len(projects(res)) != 1 {
		t.Fatal(js(res))
	}
	p := projects(res)[0]
	if p["key"] != appKey || p["name"] != "app" || p["branch"] != "feature/x" {
		t.Fatal(js(p))
	}
	cs := commits(p)
	var kinds []string
	for _, c := range cs {
		kinds = append(kinds, c["kind"].(string))
	}
	if strings.Join(kinds, ",") != "merge,commit,checkout,commit" {
		t.Fatal(kinds)
	}
	if js(cs[0]["matched"]) != `{"distanceMs":900000,"harness":"claude","id":"sess-1"}` || js(cs[1]["matched"]) != `{"distanceMs":300000,"harness":"claude","id":"sess-1"}` {
		t.Fatal(js(cs))
	}
	if cs[3]["matched"].(map[string]any)["distanceMs"] != 0.0 || cs[2]["matched"] != nil || cs[2]["ref"] != "feature/x" {
		t.Fatal(js(cs))
	}
	if _, ok := cs[1]["ref"]; ok {
		t.Fatal("ref on commit")
	}
	blob := js(res)
	for _, leak := range []string{root, "/private/demo/empty", "Alice", "example.test"} {
		if strings.Contains(blob, leak) {
			t.Fatal("leaked", leak)
		}
	}
}

func TestSnapshotBoundaryAndTies(t *testing.T) {
	sessions := []SessionIn{{ID: "A", Harness: "claude", ProjectKey: "p#1", StartedAt: baseMs, LastActivityAt: baseMs + 60_000}}
	b := snap(snapArgs{sessions: sessions, lines: []L{
		{neu: sha("1"), sec: baseS - 1860, msg: "commit: too early"},
		{neu: sha("2"), sec: baseS - 1800, msg: "commit: exact before"},
		{neu: sha("3"), sec: baseS + 1860, msg: "commit: exact after"},
		{neu: sha("4"), sec: baseS + 1861, msg: "commit: too late"},
	}})
	by := map[string]map[string]any{}
	for _, c := range commits(projects(b)[0]) {
		by[c["message"].(string)] = c
	}
	if by["commit: too early"]["matched"] != nil || by["commit: too late"]["matched"] != nil {
		t.Fatal(js(by))
	}
	w := `{"distanceMs":1800000,"harness":"claude","id":"A"}`
	if js(by["commit: exact before"]["matched"]) != w || js(by["commit: exact after"]["matched"]) != w {
		t.Fatal(js(by))
	}
	tie := snap(snapArgs{sessions: []SessionIn{
		{ID: "A", Harness: "claude", ProjectKey: "p#1", StartedAt: baseMs, LastActivityAt: baseMs + 600_000},
		{ID: "B", Harness: "omp", ProjectKey: "p#1", StartedAt: baseMs + 120_000, LastActivityAt: baseMs + 600_000},
	}, lines: []L{{neu: sha("5"), sec: baseS + 300, msg: "commit: inside both"}}})
	if js(commits(projects(tie)[0])[0]["matched"]) != `{"distanceMs":0,"harness":"omp","id":"B"}` {
		t.Fatal(js(tie))
	}
}

func TestSnapshotKindsAndMalformedSessions(t *testing.T) {
	res := snap(snapArgs{sessions: []SessionIn{
		{ID: "A", ProjectKey: "p#1", StartedAt: baseMs, LastActivityAt: baseMs + 600_000},
		{ID: "bad", StartedAt: NaN, LastActivityAt: NaN},
		{ID: "no-key", StartedAt: baseMs, LastActivityAt: baseMs + 1},
		{ID: "no-ts", ProjectKey: "p#1", StartedAt: NaN, LastActivityAt: NaN},
	}, lines: []L{
		{neu: sha("a"), sec: baseS + 60, msg: "commit: subject"},
		{neu: sha("b"), sec: baseS + 120, msg: "merge topic: done"},
		{neu: sha("c"), sec: baseS + 180, msg: "checkout: moving from main to topic"},
		{neu: sha("d"), sec: baseS + 240, msg: "reset: moving to HEAD~1"},
		{neu: sha("e"), sec: baseS + 300, msg: "pull origin main: Fast-forward"},
	}})
	byKind := map[string]map[string]any{}
	for _, c := range commits(projects(res)[0]) {
		byKind[c["kind"].(string)] = c
	}
	m := byKind["commit"]["matched"].(map[string]any)
	if m["id"] != "A" || m["harness"] != nil || byKind["merge"]["matched"].(map[string]any)["id"] != "A" {
		t.Fatal(js(byKind))
	}
	for _, k := range []string{"checkout", "reset", "other"} {
		if byKind[k]["matched"] != nil {
			t.Fatal(k)
		}
	}
	if byKind["merge"]["ref"] != "topic" || byKind["reset"]["ref"] != "HEAD~1" {
		t.Fatal(js(byKind))
	}
}

func TestSnapshotPrefersNewerProjects(t *testing.T) {
	var ps []ProjectIn
	for i := 0; i < 5; i++ {
		lt := float64(i)
		if i == 4 {
			lt = baseMs + 60*60_000
		}
		ps = append(ps, ProjectIn{Key: fmt.Sprintf("p%d#x", i), Name: fmt.Sprintf("p%d", i), Root: fmt.Sprintf("/r/p%d", i), Branch: "main", LastTs: lt})
	}
	res := New(Options{Now: func() float64 { return baseMs }, MaxProjects: ip(1)}).Snapshot(SnapshotInput{At: baseMs + 3600*1000, Projects: ps,
		ReadReflog: func(root string) (string, bool) {
			sec := int64(baseS + 100)
			if strings.HasSuffix(root, "p4") {
				sec = baseS + 500
			}
			return reflogText([]L{{neu: sha("a"), sec: sec, msg: "commit: " + root[len(root)-2:]}}), true
		}})
	if p := projects(res); len(p) != 1 || p[0]["key"] != "p4#x" {
		t.Fatal(js(res))
	}
}

func TestSnapshotBoundsAndSort(t *testing.T) {
	two := snap(snapArgs{projects: []ProjectIn{
		{Key: "older#1", Name: "older", Root: "/r/older", Branch: "main", LastTs: NaN},
		{Key: "newer#2", Name: "newer", Root: "/r/newer", Branch: "main", LastTs: NaN},
	}, read: func(root string) (string, bool) {
		if root == "/r/older" {
			return reflogText([]L{{neu: sha("a"), sec: baseS + 100, msg: "commit: old"}}), true
		}
		return reflogText([]L{{neu: sha("b"), sec: baseS + 500, msg: "commit: new"}}), true
	}})
	if p := projects(two); p[0]["key"] != "newer#2" || p[1]["key"] != "older#1" || two["total"] != 2 {
		t.Fatal(js(two))
	}
	capped := snap(snapArgs{opts: Options{MaxProjects: ip(2), MaxPerProject: ip(2)}, projects: []ProjectIn{
		{Key: "p1#1", Name: "p1", Root: "/r/1", Branch: "main", LastTs: NaN},
		{Key: "p2#2", Name: "p2", Root: "/r/2", Branch: "main", LastTs: NaN},
		{Key: "p3#3", Name: "p3", Root: "/r/3", Branch: "main", LastTs: NaN},
	}, read: func(root string) (string, bool) {
		idx := int64(root[len(root)-1] - '0')
		names := []string{"one", "two", "three", "four", "five"}
		var ls []L
		for i, off := range []int64{100, 200, 300, 400, 500} {
			ls = append(ls, L{neu: sha(string(rune('a' + i))), sec: baseS + idx*1000 + off, msg: "commit: " + names[i]})
		}
		return reflogText(ls), true
	}})
	ps := projects(capped)
	if len(ps) != 2 || ps[0]["key"] != "p3#3" || ps[1]["key"] != "p2#2" || capped["total"] != 4 {
		t.Fatal(js(capped))
	}
	for _, p := range ps {
		cs := commits(p)
		if len(cs) != 2 || cs[0]["message"] != "commit: five" || cs[1]["message"] != "commit: four" {
			t.Fatal(js(p))
		}
	}
	// Name falls back to the key's basename part; a blank branch is null.
	nb := snap(snapArgs{projects: []ProjectIn{{Key: "solo#9", Root: "/r/solo", Branch: "  ", LastTs: NaN}}, lines: []L{{neu: sha("a"), sec: baseS, msg: "commit: x"}}})
	if p := projects(nb)[0]; p["name"] != "solo" || p["branch"] != nil {
		t.Fatal(js(nb))
	}
}

func TestSnapshotCache(t *testing.T) {
	tt := baseMs + 3600_000
	project := ProjectIn{Key: "p#1", Name: "p", Root: "/r/p", Branch: "main", LastTs: NaN}
	var calls []string
	text := reflogText([]L{{neu: sha("a"), sec: baseS + 100, msg: "commit: first"}})
	read := func(root string) (string, bool) { calls = append(calls, root); return text, true }
	reader := New(Options{Now: func() float64 { return tt }, CacheMs: ip(15000)})
	first := reader.Snapshot(SnapshotInput{At: tt, Projects: []ProjectIn{project}, ReadReflog: read})
	if commits(projects(first)[0])[0]["message"] != "commit: first" || len(calls) != 1 {
		t.Fatal(js(first))
	}
	text = reflogText([]L{{neu: sha("b"), sec: baseS + 200, msg: "commit: second"}})
	cached := reader.Snapshot(SnapshotInput{At: tt + 14999, Projects: []ProjectIn{project}, ReadReflog: read})
	if commits(projects(cached)[0])[0]["message"] != "commit: first" || len(calls) != 1 {
		t.Fatal(js(cached))
	}
	refreshed := reader.Snapshot(SnapshotInput{At: tt + 15001, Projects: []ProjectIn{project}, ReadReflog: read})
	if commits(projects(refreshed)[0])[0]["message"] != "commit: second" || len(calls) != 2 {
		t.Fatal(js(refreshed))
	}
	dev := project
	dev.Branch = "dev"
	reader.Snapshot(SnapshotInput{At: tt + 15001, Projects: []ProjectIn{dev}, ReadReflog: read})
	if len(calls) != 3 {
		t.Fatal(len(calls))
	}
	nocache := New(Options{Now: func() float64 { return tt }, CacheMs: ip(0)})
	nocache.Snapshot(SnapshotInput{At: tt, Projects: []ProjectIn{project}, ReadReflog: read})
	nocache.Snapshot(SnapshotInput{At: tt, Projects: []ProjectIn{project}, ReadReflog: read})
	if len(calls) != 5 {
		t.Fatal(len(calls))
	}
	broken := New(Options{Now: func() float64 { return tt }})
	thrown := broken.Snapshot(SnapshotInput{At: tt, Projects: []ProjectIn{project}, ReadReflog: func(string) (string, bool) { panic(errors.New("boom")) }})
	if js(thrown) != js(map[string]any{"generatedAt": tt, "total": 0, "projects": []any{}}) {
		t.Fatal(js(thrown))
	}
	garbage := broken.Snapshot(SnapshotInput{At: tt, Projects: []ProjectIn{project}, ReadReflog: func(string) (string, bool) { return "garbage\nwithout\tformat", true }})
	if garbage["total"] != 0 {
		t.Fatal(js(garbage))
	}
	if r := broken.Snapshot(SnapshotInput{At: NaN}); r["generatedAt"] != tt {
		t.Fatal(js(r))
	}
	broken.Snapshot(SnapshotInput{At: tt, Projects: []ProjectIn{project}})
}

func TestSnapshotCacheBounded(t *testing.T) {
	tt := baseMs + 3600_000
	counts := map[string]int{}
	reader := New(Options{Now: func() float64 { return tt }, MaxProjects: ip(1), CacheMs: ip(60000)})
	read := func(r string) (string, bool) {
		counts[r]++
		return reflogText([]L{{neu: sha("a"), sec: baseS + 100, msg: "commit: x"}}), true
	}
	for i := 0; i < 10; i++ {
		reader.Snapshot(SnapshotInput{At: tt, Projects: []ProjectIn{{Key: fmt.Sprintf("repo%d#1", i), Name: fmt.Sprintf("repo%d", i), Root: fmt.Sprintf("/r/repo%d", i), Branch: "main", LastTs: NaN}}, ReadReflog: read})
	}
	if counts["/r/repo0"] != 1 {
		t.Fatal(counts)
	}
	reader.Snapshot(SnapshotInput{At: tt, Projects: []ProjectIn{{Key: "repo0#1", Name: "repo0", Root: "/r/repo0", Branch: "main", LastTs: NaN}}, ReadReflog: read})
	if counts["/r/repo0"] != 2 {
		t.Fatal("oldest root must have been evicted", counts)
	}
}
