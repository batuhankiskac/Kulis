package app

import (
	"math"
	"net/url"
	"os"
	"runtime"
	"sort"
	"strings"
	"time"

	"kulis/internal/config"
	"kulis/internal/hotspots"
	"kulis/internal/insights"
	"kulis/internal/repocommits"
	"kulis/internal/server"
	"kulis/internal/sessionarchive"
	"kulis/internal/sessionfacts"
	"kulis/internal/setupstatus"
	"kulis/internal/store"
	"kulis/internal/trends"
	"kulis/internal/vault"
	"kulis/internal/workflowruns"
)

const drawerFilesMax = 40

// ---- vault ------------------------------------------------------------------------------------------------------

func (a *App) initVault() {
	if a.o.Demo {
		a.vault = vault.New(vault.Options{Root: vault.DemoVaultRoot, FS: vault.DemoVaultFS()})
		a.vaultRoot = vault.DemoVaultRoot
		return
	}
	flag := ""
	if a.o.VaultPath != nil {
		flag = *a.o.VaultPath
	}
	vc := config.ReadVaultConfig(config.Options{Home: a.o.Home, Flag: flag})
	if vc.Connected {
		a.vaultRoot = vc.Root
		a.vault = vault.New(vault.Options{Root: vc.Root, HidePrivate: vc.HidePrivate})
	} else {
		a.vaultReason = vc.Reason
	}
}

// vaultWriters: which sessions edited these notes (newest first, at most 10), redacted.
func (a *App) vaultWriters(abs []string) []any {
	a.mu.Lock()
	defer a.mu.Unlock()
	type agg struct {
		ts float64
		n  int
	}
	by := map[string]*agg{}
	var order []string
	for _, p := range abs {
		for _, e := range a.x.insights.EditsOf(p) {
			if c := by[e.Sid]; c != nil {
				c.n++
				if e.Ts > c.ts {
					c.ts = e.Ts
				}
			} else {
				by[e.Sid] = &agg{e.Ts, 1}
				order = append(order, e.Sid)
			}
		}
	}
	type row struct {
		m  map[string]any
		ts float64
	}
	var rows []row
	for _, sid := range order {
		s := a.store.Get(sid)
		if s == nil {
			continue
		}
		v := by[sid]
		rows = append(rows, row{map[string]any{"id": sid, "harness": s.Harness, "title": nullStr(s.Title), "project": nullStr(s.Project), "ts": v.ts, "n": v.n}, v.ts})
	}
	sort.SliceStable(rows, func(i, j int) bool { return rows[i].ts > rows[j].ts })
	out := []any{}
	for i, r := range rows {
		if i >= 10 {
			break
		}
		out = append(out, r.m)
	}
	return a.out(out).([]any)
}

// ---- setup ------------------------------------------------------------------------------------------------------

func (a *App) readSetup() map[string]any {
	if a.o.Demo {
		return setupstatus.DemoSetup()
	}
	flag := ""
	if a.o.VaultPath != nil {
		flag = *a.o.VaultPath
	}
	vc := config.ReadVaultConfig(config.Options{Home: a.o.Home, Flag: flag})
	pathEnv := os.Getenv("PATH")
	if pathEnv == "" {
		pathEnv = os.Getenv("Path")
	}
	res := setupstatus.ReadSetup(setupstatus.Options{Home: a.o.Home, PathEnv: pathEnv, PathExt: os.Getenv("PATHEXT"), NodeVersion: "", VaultConnected: vc.Connected})
	// The Go build needs no Node.js: report the runtime instead of a missing Node.
	if rows, ok := res["rows"].([]any); ok {
		for i, r := range rows {
			if m, ok := r.(map[string]any); ok && m["id"] == "node" {
				rows[i] = map[string]any{"id": "node", "label": "Runtime", "state": "ok", "detail": "Go build (" + runtime.Version() + "), no Node.js needed", "hint": ""}
			}
		}
	}
	return res
}

// setupWait bounds how long a request waits for a running setup read.
const setupWait = 2 * time.Second

// setupFresh returns the setup rows, re-read when older than maxAge (nil: nothing read yet). The read runs on its own
// goroutine, one at a time: a PATH folder on a dead network share blocks it for minutes, and the callers (some hold
// a.mu) then go on with the last known rows. They wait only until the read is `wait` old.
func (a *App) setupFresh(maxAge, wait time.Duration) map[string]any {
	a.setupMu.Lock()
	defer a.setupMu.Unlock()
	if a.setupCache != nil && time.Since(a.setupAt) <= maxAge {
		return a.setupCache
	}
	if a.setupRun == nil {
		ch := make(chan struct{})
		a.setupRun, a.setupStart = ch, time.Now()
		go func() {
			defer close(ch)
			var rows map[string]any
			func() {
				defer func() { _ = recover() }()
				rows = a.readSetup()
			}()
			a.setupMu.Lock()
			defer a.setupMu.Unlock()
			if rows != nil {
				a.setupCache = rows
			}
			a.setupAt, a.setupRun = time.Now(), nil
		}()
	}
	if left := wait - time.Since(a.setupStart); left > 0 {
		ch := a.setupRun
		a.setupMu.Unlock()
		t := time.NewTimer(left)
		select {
		case <-ch:
		case <-t.C:
		}
		t.Stop()
		a.setupMu.Lock()
	}
	return a.setupCache
}

// setupForHealth is setupFresh for the health view, which is built under a.mu: it takes the last known rows (the next
// health push has the new ones) and waits, shortly, only when there are none yet.
func (a *App) setupForHealth() map[string]any {
	wait := time.Duration(0)
	a.setupMu.Lock()
	if a.setupCache == nil {
		wait = 100 * time.Millisecond
	}
	a.setupMu.Unlock()
	return a.setupFresh(15*time.Second, wait)
}

// ---- session drawer ---------------------------------------------------------------------------------------------

func (a *App) drawerFacts(id string, f map[string]any) {
	defer func() { _ = recover() }()
	kids := sessionfacts.Descendants(id, func(x string) []string {
		if s := a.store.Get(x); s != nil {
			return s.Children
		}
		return nil
	}, sessionfacts.DefaultMaxDescendants)
	own := a.x.insights.Files(id)
	var lists = make([]*insightsFileList, 0, len(kids))
	for _, k := range kids {
		fl := a.x.insights.Files(k)
		lists = append(lists, &fl)
	}
	merged := sessionfacts.MergeFiles(&own, lists)
	if ls := a.x.insights.LastStuck(id, math.NaN()); ls != nil {
		f["stuckLast"] = ls
	} else {
		f["stuckLast"] = nil
	}
	f["vaultNotes"] = []any{}
	root := a.vaultRoot
	type inv struct {
		i   int
		rel string
	}
	var inVault []inv
	if root != "" {
		for i, x := range merged.Files {
			if rel := sessionfacts.VaultRel(x.Path, root); rel != "" {
				inVault = append(inVault, inv{i, rel})
			}
		}
	}
	hiddenNotes := map[int]bool{}
	if root != "" && a.vault != nil {
		// Released while waiting: the vault build must not hold the app lock.
		pv := func() *vault.PrivacyView {
			a.mu.Unlock()
			defer a.mu.Lock() // also after a panic: the caller's deferred Unlock must find it locked
			return a.vault.PrivacyViewWithin(1500 * time.Millisecond)
		}()
		guard := a.vault.HidesPrivate()
		closed := guard && (pv == nil || pv.Truncated)
		placed := map[int]bool{}
		for _, v := range inVault {
			placed[v.i] = true
			if isNote(v.rel) {
				if pv != nil {
					if !pv.IDs[v.rel] {
						hiddenNotes[v.i] = true
					}
				} else if guard {
					hiddenNotes[v.i] = true
				}
			}
		}
		for i, x := range merged.Files {
			if placed[i] || !isNote(x.Path) {
				continue
			}
			if closed || (pv != nil && pv.HiddenNames[vault.HiddenNameKey(x.Path)]) {
				hiddenNotes[i] = true
			}
		}
		if pv != nil {
			notes := []any{}
			for _, v := range inVault {
				if len(notes) >= drawerFilesMax {
					break
				}
				if pv.IDs[v.rel] && a.red.Str(v.rel) == v.rel {
					notes = append(notes, map[string]any{"path": v.rel, "edits": merged.Files[v.i].Edits})
				}
			}
			f["vaultNotes"] = notes
		}
	}
	files := []any{}
	shown := 0
	for i, x := range merged.Files {
		if hiddenNotes[i] {
			continue
		}
		shown++
		if len(files) < drawerFilesMax {
			files = append(files, map[string]any{"path": a.red.Path(x.Path), "edits": x.Edits, "sub": x.Sub, "lastTs": x.LastTs})
		}
	}
	f["files"] = files
	f["filesMore"] = len(merged.Files) - len(files) + merged.Dropped
}

func isNote(p string) bool {
	l := strings.ToLower(p)
	return strings.HasSuffix(l, ".md") || strings.HasSuffix(l, ".markdown")
}

// ---- routes -----------------------------------------------------------------------------------------------------

func qnum(q url.Values, k string) any {
	if !q.Has(k) {
		return nil
	}
	return q.Get(k)
}

func numArg(v string, def float64) float64 {
	if f, ok := parseNum(v); ok {
		return f
	}
	return def
}

func (a *App) stage2Routes(routes map[string]func(url.Values) (any, error)) {
	lock := func(fn func(q url.Values) any) func(url.Values) (any, error) {
		return func(q url.Values) (any, error) {
			a.mu.Lock()
			defer a.mu.Unlock()
			return fn(q), nil
		}
	}
	routes["/api/search"] = lock(func(q url.Values) any {
		text := strings.TrimSpace(q.Get("q"))
		lim := 50
		if f, ok := parseNum(q.Get("limit")); ok {
			lim = int(math.Min(50, math.Max(1, math.Floor(f))))
		}
		return a.out(a.x.search.Query(text, lim, 150))
	})
	routes["/api/replay"] = lock(func(q url.Values) any {
		t := nowMs()
		b := math.Min(numArg(q.Get("to"), t), t)
		from := math.Max(numArg(q.Get("from"), b-dayMs), b-dayMs)
		if from > b {
			from = b
		}
		st := math.Floor(numArg(q.Get("step"), 60000))
		st = math.Max(math.Max(5000, st), math.Ceil((b-from)/720))
		return a.out(map[string]any{"from": from, "to": b, "step": st, "frames": a.x.insights.Replay(from, b, st)})
	})
	routes["/api/budget"] = lock(func(url.Values) any {
		ev := a.budgetNow()
		m := make(map[string]any, len(ev)+2)
		for k, v := range ev {
			m[k] = v
		}
		if a.o.Demo {
			m["configPath"] = nil
		} else {
			m["configPath"] = "~/.config/kulis/budget.json"
		}
		w := []any{}
		for i, s := range a.x.budgetCfg.Warnings {
			if i >= 20 {
				break
			}
			w = append(w, s)
		}
		m["warnings"] = w
		return a.out(m)
	})
	routes["/api/waiting"] = lock(func(url.Values) any { return a.out(a.x.wait.Snapshot(a.store.List(), nowMs())) })
	routes["/api/tools"] = lock(func(url.Values) any { return a.out(a.x.tools.Snapshot(nowMs())) })
	routes["/api/tests"] = lock(func(url.Values) any { return a.out(a.x.tests.Snapshot(nowMs())) })
	routes["/api/waste"] = lock(func(url.Values) any {
		now := nowMs()
		snap := a.x.waste.Snapshot(now)
		func() {
			defer func() { _ = recover() }()
			type st struct {
				id, reason string
				since      float64
				cost       any
			}
			var list []st
			reasons := map[string]any{"repeat": 0, "error": 0, "burn": 0}
			for _, s := range a.store.List() {
				x := a.x.insights.Stuck(s.ID, now)
				if x == nil {
					continue
				}
				if n, ok := reasons[x.Reason].(int); ok {
					reasons[x.Reason] = n + 1
				}
				list = append(list, st{s.ID, x.Reason, x.Since, a.costView(s.ID)["apiEquivalentUsd"]})
			}
			sort.SliceStable(list, func(i, j int) bool { return list[i].since > list[j].since })
			ss := []any{}
			for i, x := range list {
				if i >= 50 {
					break
				}
				ss = append(ss, map[string]any{"id": x.id, "reason": x.reason, "since": x.since, "cost": x.cost})
			}
			snap["stuck"] = map[string]any{"active": len(list), "reasons": reasons, "sessions": ss}
		}()
		return a.out(snap)
	})
	routes["/api/trends"] = lock(func(url.Values) any {
		at := nowMs()
		return a.out(trends.Build(a.stats.Daily(60.0, at), trends.Options{At: at, SeriesDays: 30.0}))
	})
	routes["/api/today"] = lock(func(url.Values) any {
		at := nowMs()
		func() {
			defer func() { _ = recover() }()
			// The first call decides what is not new, so it must see every session: not during the first scan (R101-C1).
			if a.ready {
				a.x.feed.Observe(a.store.List(), at)
			}
		}()
		snap := a.x.feed.Snapshot(at)
		sv := a.statsNow()
		w, _ := getMap(gm(sv, "windows"), "today")
		bw, _ := getMap(gm(sv, "byWindow"), "today")
		tok, _ := getMap(w, "tokens")
		topOf := func(v any) any {
			rows, ok := v.([]any)
			if !ok {
				return nil
			}
			for _, r := range rows {
				m, _ := r.(map[string]any)
				name, _ := m["name"].(string)
				if name != "" {
					if tk, _ := getMap(m, "tokens"); num(fnum(tk["total"])) > 0 {
						return name
					}
				}
			}
			for _, r := range rows {
				m, _ := r.(map[string]any)
				if name, _ := m["name"].(string); name != "" {
					return name
				}
			}
			return nil
		}
		out := make(map[string]any, len(snap)+2)
		for k, v := range snap {
			out[k] = v
		}
		out["totals"] = map[string]any{
			"sessions": num(fnum(w["sessions"])),
			"tokens": map[string]any{"in": num(fnum(tok["in"])), "out": num(fnum(tok["out"])), "cacheRead": num(fnum(tok["cacheRead"])),
				"cacheWrite": num(fnum(tok["cacheWrite"])), "total": num(fnum(tok["total"]))},
			"apiEquivalentUsd": w["apiEquivalentUsd"], "billedUsd": w["billedUsd"], "partial": w["partial"] == true,
		}
		out["top"] = map[string]any{"model": topOf(bw["model"]), "harness": topOf(bw["harness"]), "project": topOf(bw["project"])}
		return a.out(out)
	})
	routes["/api/commits"] = lock(func(url.Values) any { return a.out(a.commitsView()) })
	routes["/api/archive"] = lock(func(q url.Values) any {
		n := 30.0
		if f, ok := parseNum(q.Get("days")); ok {
			n = math.Min(400, math.Max(1, math.Floor(f)))
		}
		return a.out(map[string]any{"days": n, "sessions": a.x.archive.List(sessionarchive.ListOptions{Days: n, At: nowMs(), Limit: 200})})
	})
	routes["/api/hotspots"] = func(q url.Values) (any, error) {
		key := q.Get("key")
		if key == "" || len([]rune(key)) > 300 {
			return nil, nil
		}
		a.mu.Lock()
		defer a.mu.Unlock()
		var ss []hotspots.Session
		for _, s := range a.store.List() {
			if p := a.projectOfX(s.ID, s); p != nil && p.Key == key {
				ss = append(ss, hotspots.Session{ID: s.ID, Harness: s.Harness})
			}
		}
		if len(ss) == 0 {
			return a.out(map[string]any{"key": key, "files": []any{}, "totalFiles": 0, "truncated": false}), nil
		}
		res := hotspots.Build(hotspots.Options{Sessions: ss, FilesOf: func(sid string) []insightsFileEdit { return a.x.insights.Files(sid).Files },
			Conflicts: a.x.insights.RawConflicts(nowMs()), Shorten: a.red.Path})
		m := map[string]any{"key": key}
		for k, v := range res {
			m[k] = v
		}
		return a.out(m), nil
	}
	routes["/api/runs"] = lock(func(url.Values) any { return a.out(a.runsView()) })
	routes["/api/setup"] = func(url.Values) (any, error) {
		if v := a.setupFresh(0, setupWait); v != nil {
			return a.out(v), nil
		}
		return map[string]any{"rows": []any{}}, nil
	}
}

func getMap(v any, k string) (map[string]any, bool) {
	m, ok := v.(map[string]any)
	if !ok {
		return nil, false
	}
	r, ok := m[k].(map[string]any)
	return r, ok
}

func fnum(v any) float64 {
	switch x := v.(type) {
	case float64:
		return x
	case int:
		return float64(x)
	case int64:
		return float64(x)
	}
	return 0
}

func (a *App) runsView() map[string]any {
	now := nowMs()
	runs := []any{}
	for _, r := range a.x.runs.List() {
		s := a.store.Get(r.SessionID)
		if s == nil {
			continue
		}
		done := r.Done || s.Status == "finished"
		rs := r
		rs.Done = done
		f := map[string]any{}
		a.insightFields(r.SessionID, f)
		agents := make([]any, len(r.Agents))
		for i, ag := range r.Agents {
			label := ag.Label
			if label == "" && ag.ID != nil {
				label = *ag.ID
			}
			if label == "" {
				label = "agent"
			}
			agents[i] = map[string]any{"label": label, "phase": ptrAny(ag.Phase), "active": ag.Active, "startedAt": ag.StartedAt, "resultAt": ptrAny(ag.ResultAt)}
		}
		end := now
		if r.EndedAt != nil {
			end = *r.EndedAt
		} else if s.Status == "finished" {
			end = s.LastActivityAt
		}
		cc := 0
		if c, ok := f["conflicts"].([]any); ok {
			cc = len(c)
		}
		runs = append(runs, map[string]any{
			"phaseEconomics": workflowruns.PhaseEconomics(&rs, a.usage.List(r.SessionID)),
			"key":            r.Key, "sessionId": r.SessionID, "harness": s.Harness, "runId": r.RunID,
			"label": a.label(r.SessionID), "title": nullStr(s.Title), "project": nullStr(s.Project), "model": nullStr(s.Model),
			"sessionStatus": s.Status, "done": done, "current": ptrAny(r.Current), "phases": workflowruns.DerivePhases(&rs),
			"agents": agents, "agentsTotal": len(r.Agents), "startedAt": r.StartedAt, "lastTs": r.LastTs, "endedAt": ptrAny(r.EndedAt),
			"durationMs": math.Max(0, end-r.StartedAt), "cost": a.costView(r.SessionID), "stuck": f["stuck"], "conflictCount": cc,
		})
	}
	return map[string]any{"generatedAt": now, "runs": runs}
}

func (a *App) commitsView() map[string]any {
	at := nowMs()
	projMap := map[string]repocommits.ProjectIn{}
	var projOrder []string
	activity := map[string]float64{}
	var sessions []repocommits.SessionIn
	touch := func(key string, ts float64) {
		if old, ok := activity[key]; !ok || ts > old {
			activity[key] = ts
		}
	}
	for _, s := range a.store.List() {
		p := a.projectOfX(s.ID, s)
		if p == nil || a.x.hidden.IsHiddenProject(p.Name) {
			continue
		}
		sessions = append(sessions, repocommits.SessionIn{ID: s.ID, Harness: s.Harness, ProjectKey: p.Key, StartedAt: s.StartedAt, LastActivityAt: s.LastActivityAt})
		touch(p.Key, math.Max(nz(s.LastActivityAt), nz(s.StartedAt)))
		root := p.Root
		if root == "" && a.o.Demo {
			root = "/demo/" + p.Name
		}
		if _, ok := projMap[p.Key]; !ok && root != "" && !a.x.hidden.IsHiddenCwd(root) {
			b, _ := a.branchOf(s.ID, p)
			projMap[p.Key] = repocommits.ProjectIn{Key: p.Key, Name: p.Name, Root: root, Branch: b}
			projOrder = append(projOrder, p.Key)
		}
	}
	for _, sid := range sortedKeys(a.x.projectBySid) {
		ent := a.x.projectBySid[sid]
		p := ent.proj
		if p == nil || p.Root == "" {
			continue
		}
		if _, ok := projMap[p.Key]; ok || a.x.hidden.IsHiddenProject(p.Name) || a.x.hidden.IsHiddenCwd(p.Root) {
			continue
		}
		ts := 0.0
		if s := a.store.Get(sid); s != nil {
			ts = math.Max(nz(s.LastActivityAt), nz(s.StartedAt))
		}
		touch(p.Key, ts)
		b, _ := a.branchOf("", p)
		projMap[p.Key] = repocommits.ProjectIn{Key: p.Key, Name: p.Name, Root: p.Root, Branch: b}
		projOrder = append(projOrder, p.Key)
	}
	projects := make([]repocommits.ProjectIn, 0, len(projOrder))
	for _, k := range projOrder {
		p := projMap[k]
		p.LastTs = activity[k]
		projects = append(projects, p)
	}
	sort.SliceStable(projects, func(i, j int) bool {
		if projects[i].LastTs != projects[j].LastTs {
			return projects[i].LastTs > projects[j].LastTs
		}
		return projects[i].Key < projects[j].Key
	})
	if len(projects) > 20 {
		projects = projects[:20]
	}
	read := a.x.resolver.ReadReflog
	if a.o.Demo {
		read = func(root string) (string, bool) { s := a.demoRun.Reflog(root); return s, s != "" }
	}
	return a.x.commits.Snapshot(repocommits.SnapshotInput{At: at, Projects: projects, Sessions: sessions, ReadReflog: read})
}

func nz(v float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return 0
	}
	return v
}

const dayMs = 86_400_000.0

var _ = store.DefaultCfg
var _ = server.Patch{}

type insightsFileList = insights.FileList
type insightsFileEdit = insights.FileEdit

func gm(m map[string]any, k string) any { return m[k] }
