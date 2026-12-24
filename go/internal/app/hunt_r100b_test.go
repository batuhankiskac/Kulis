package app

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"kulis/internal/adapters"
	"kulis/internal/event"
	kextras "kulis/internal/extras"
	"kulis/internal/jsx"
	knet "kulis/internal/net"
)

func cwdEvent(id, cwd string) event.Event {
	return event.Event{Key: id, Harness: "claude", SessionID: id, Ts: jsx.NowMs(), Type: "message", Role: "user", Text: "zzmarker", Cwd: cwd}
}

func realTemp(t *testing.T) string {
	t.Helper()
	d, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return d
}

func mkdirs(t *testing.T, dirs ...string) {
	t.Helper()
	for _, d := range dirs {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
}

func putFile(t *testing.T, p, body string) {
	t.Helper()
	mkdirs(t, filepath.Dir(p))
	if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
}

func assertShown(t *testing.T, a *App, want map[string]bool) {
	t.Helper()
	a.mu.Lock()
	defer a.mu.Unlock()
	for id, shown := range want {
		if (a.store.Get(id) != nil) != shown {
			t.Errorf("%s: shown = %v, want %v", id, !shown, shown)
		}
	}
}

// R100-B1: a git worktree or submodule of a hidden project belongs to that project, wherever its folder is and whatever
// it is called.
func TestWorktreeOfAHiddenProjectIsHidden(t *testing.T) {
	a := startHidden(t, `{"projects":["secretproj"]}`)
	w := realTemp(t)
	main := filepath.Join(w, "secretproj")
	inner, outer, sub := filepath.Join(main, ".agent", "worktrees", "fix-login"), filepath.Join(w, "wt", "fix-menu"), filepath.Join(main, "libs", "core")
	bare, layout := filepath.Join(w, "wt", "from-bare"), filepath.Join(w, "wt", "from-layout")
	other, own := filepath.Join(w, "wt", "other"), filepath.Join(main, "worktrees")
	mkdirs(t, filepath.Join(own, ".git"), filepath.Join(main, ".git"), filepath.Join(inner, "src"), filepath.Join(w, "open", ".git"))
	link := func(dir, gitdir string) {
		putFile(t, filepath.Join(dir, ".git"), "gitdir: "+filepath.ToSlash(gitdir)+"\n")
	}
	link(inner, filepath.Join(main, ".git", "worktrees", "fix-login"))
	link(outer, filepath.Join(main, ".git", "worktrees", "fix-menu"))
	link(sub, filepath.Join("..", "..", ".git", "modules", "libs", "core"))
	link(bare, filepath.Join(w, "repos", "secretproj.git", "worktrees", "from-bare"))
	link(layout, filepath.Join(main, ".bare", "worktrees", "from-layout"))
	link(other, filepath.Join(w, "open", ".git", "worktrees", "other"))
	a.ingestLocked([]event.Event{cwdEvent("hid-inner", inner), cwdEvent("hid-src", filepath.Join(inner, "src")), cwdEvent("hid-outer", outer),
		cwdEvent("hid-sub", sub), cwdEvent("hid-bare", bare), cwdEvent("hid-layout", layout), cwdEvent("vis-other", other), cwdEvent("vis-own-repo", own)})
	assertShown(t, a, map[string]bool{"hid-inner": false, "hid-src": false, "hid-outer": false, "hid-sub": false, "hid-bare": false, "hid-layout": false, "vis-other": true, "vis-own-repo": true})
}

// R100-B2: a hidden folder can be reached under another name through a symbolic link, in hidden.json or in the session.
func TestHiddenFolderBehindALink(t *testing.T) {
	w := realTemp(t)
	real := filepath.Join(w, "disk", "secretproj")
	mkdirs(t, filepath.Join(real, "src"), filepath.Join(w, "disk", "open"), filepath.Join(w, "disk", "vaulted", "one"))
	for l, to := range map[string]string{"alias": real, "code": filepath.Join(w, "disk"), "ok": filepath.Join(w, "disk", "open")} {
		if err := os.Symlink(to, filepath.Join(w, l)); err != nil {
			t.Skip("no symbolic links here")
		}
	}
	p := func(parts ...string) string { return filepath.ToSlash(filepath.Join(append([]string{w}, parts...)...)) }
	a := startHidden(t, `{"projects":["secretproj"],"paths":["`+p("code", "vaulted")+`"]}`)
	a.ingestLocked([]event.Event{cwdEvent("hid-alias", filepath.Join(w, "alias")), cwdEvent("hid-real", filepath.Join(w, "disk", "vaulted", "one")),
		cwdEvent("hid-linked", filepath.Join(w, "code", "vaulted", "one")), cwdEvent("vis", filepath.Join(w, "ok"))})
	assertShown(t, a, map[string]bool{"hid-alias": false, "hid-real": false, "hid-linked": false, "vis": true})
}

// R100-B3: a session that moves into a hidden project after it was listed takes everything derived from it along.
func TestSessionMovingIntoAHiddenProjectLeavesNoTrace(t *testing.T) {
	a := startHidden(t, `{"projects":["secretproj"]}`)
	now := jsx.NowMs()
	ok, st := false, 500
	mk := func(ev event.Event, key string, back float64) event.Event {
		ev.Key, ev.Harness, ev.SessionID, ev.Ts = "hid-c1:"+key, "claude", "hid-c1", now-back
		return ev
	}
	a.ingestLocked([]event.Event{
		mk(event.Event{Type: "session", Cwd: "/w/other", Branch: "zzmarker-branch", Title: "zzmarker"}, "s", 90000),
		mk(event.Event{Type: "message", Role: "user", Text: "zzmarker please"}, "m", 89000),
		mk(event.Event{Type: "tool", CallID: "c1", Tool: &event.Tool{Name: "mcp__zzmarker__query", Summary: "zzmarker", Files: []string{"/w/other/zzmarker.go"}}}, "t1", 80000),
		mk(event.Event{Type: "tool_result", CallID: "c1", OK: &ok}, "r1", 79000),
		mk(event.Event{Type: "tool", CallID: "c2", Tool: &event.Tool{Name: "Bash", Summary: "npm test zzmarker"}}, "t2", 70000),
		mk(event.Event{Type: "tool_result", CallID: "c2", OK: &ok}, "r2", 69000),
		mk(event.Event{Type: "tool_error", Text: "zzmarker failed", Sig: "abc"}, "e", 68000),
		mk(event.Event{Type: "usage", Model: "zzmarker-model", Provider: "zzmarker-prov", Tokens: &event.Tokens{In: 10, Out: 5}, ErrorStatus: &st, ErrorText: "zzmarker overloaded", StopReason: "error"}, "u", 60000),
	})
	a.mu.Lock()
	a.x.feed.Observe(a.store.List(), jsx.NowMs())
	a.refreshInsightFlags()
	a.mu.Unlock()
	a.ingestLocked([]event.Event{mk(event.Event{Type: "message", Role: "user", Text: "zzmarker", Cwd: "/w/secretproj"}, "m2", 1000)})
	assertNoTrace(t, a, "zzmarker", "secretproj", "hid-c1")
}

// R100-B4: hidden.json is often written after Kulis has run for a while. What earlier runs saved about the project (the
// archive, the budget notices already given) must not come back.
func TestHidingAProjectLaterScrubsTheSavedState(t *testing.T) {
	home := realTemp(t)
	dir := filepath.Join(home, ".config", "kulis")
	putFile(t, filepath.Join(dir, "budget.json"), `{"projects":{"SecretProj":0.000001,"open":0.000001,"secretproj ":-1}}`)
	start := func() *App {
		a, err := Start(Options{Home: home, RepoRoot: repoRoot(t), NoNetwork: true, History: true, Adapters: []adapters.Adapter{}})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(a.Close)
		return a
	}
	a := start()
	now := jsx.NowMs()
	for _, p := range []string{"SecretProj", "open"} {
		a.ingestLocked([]event.Event{
			{Key: p + ":s", Harness: "claude", SessionID: "s-" + p, Ts: now - 5000, Type: "session", Cwd: "/w/" + p, Branch: "b"},
			{Key: p + ":u", Harness: "claude", SessionID: "s-" + p, Ts: now - 4000, Type: "usage", Model: "claude-sonnet-4-5", Tokens: &event.Tokens{In: 1000, Out: 5000}},
		})
	}
	a.mu.Lock()
	a.x.budgetAl.Observe(a.budgetNow(), jsx.NowMs())
	a.mu.Unlock()
	a.Close()
	b, err := os.ReadFile(filepath.Join(dir, "history.json"))
	if err != nil || !strings.Contains(string(b), "proj:SecretProj:") {
		t.Fatalf("the first run saved no notice: %v %s", err, b)
	}
	putFile(t, filepath.Join(dir, "hidden.json"), `{"projects":["secretproj"]}`)
	a = start()
	assertNoTrace(t, a, "ecretProj", "ecretproj")
	if b, _ := os.ReadFile(filepath.Join(dir, "history.json")); !strings.Contains(string(b), "proj:open:") {
		t.Error("the notice of a visible project is gone")
	}
}

// R100-B8: the list of models with an outside price names what a session used; it must go with the last session behind it.
func TestHiddenSessionLeavesNoFallbackPricedModel(t *testing.T) {
	a := startHidden(t, `{"projects":["secretproj"]}`)
	price := map[string]any{"prompt": "0.000001", "completion": "0.000002"}
	list := map[string]any{"data": []any{map[string]any{"id": "acme/zzmarker", "pricing": price}, map[string]any{"id": "acme/shared-model", "pricing": price}}}
	a.mu.Lock()
	a.lw.openrouter = kextras.NewOpenRouterPrices(func(string, knet.Options) knet.Result {
		return knet.Result{OK: true, Status: 200, JSON: list}
	}, jsx.NowMs, nil)
	a.mu.Unlock()
	a.lw.openrouter.Refresh()
	now := jsx.NowMs()
	use := func(sid, model string) event.Event {
		return event.Event{Key: sid + model, Harness: "omp", SessionID: sid, Ts: now - 2000, Type: "usage", Model: model, Provider: "acme", Cwd: "/w/other", Tokens: &event.Tokens{In: 1000, Out: 500}}
	}
	a.ingestLocked([]event.Event{use("hid-c1", "zzmarker"), use("hid-c1", "shared-model"), use("vis", "shared-model")})
	a.mu.Lock()
	before := jsonStr(a.fallbackPricedView())
	a.mu.Unlock()
	if !strings.Contains(before, "zzmarker") {
		t.Fatalf("the model is not listed: %s", before)
	}
	a.ingestLocked([]event.Event{cwdEvent("hid-c1", "/w/secretproj")})
	assertNoTrace(t, a, "zzmarker", "hid-c1", "secretproj")
	a.mu.Lock()
	defer a.mu.Unlock()
	if after := jsonStr(a.fallbackPricedView()); !strings.Contains(after, "shared-model") {
		t.Errorf("the model of a visible session is gone: %s", after)
	}
}

// R100-B5: texts are cut to size before the home folder is taken out. A home path cut in the middle must not show the
// first letters of the user's name.
func TestCutHomePathIsNotShown(t *testing.T) {
	home := filepath.Join(realTemp(t), "homedemo")
	mkdirs(t, home)
	a, err := Start(Options{Home: home, RepoRoot: repoRoot(t), NoNetwork: true, Adapters: []adapters.Adapter{}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(a.Close)
	now := jsx.NowMs()
	var evs []event.Event
	for i := 0; i < 8; i++ { // the cut falls on every letter of the folder name
		id := "s" + string(rune('0'+i))
		title := strings.Repeat("a", max(1, 120-len(home)+i)-1) + " " + home + "/work" // cut at 120 by the day feed
		evs = append(evs, event.Event{Key: id, Harness: "claude", SessionID: id, Ts: now - 1000, Type: "session", Title: title, Cwd: "/w/other"})
	}
	a.ingestLocked(evs)
	today := jsonStr(getJSON(t, a.Port(), "/api/today"))
	if !strings.Contains(today, `"s7"`) || strings.Contains(today, "homed") || strings.Contains(today, string(filepath.Separator)+"ho") {
		t.Errorf("a cut home path is shown: %s", today)
	}
}
