package app

import (
	"maps"
	"math"
	"net/url"
	"slices"
	"sort"

	"kulis/internal/event"
	"kulis/internal/hotspots"
	"kulis/internal/jsx"
	"kulis/internal/project"
	"kulis/internal/repocommits"
	"kulis/internal/store"
	"kulis/internal/workflowruns"
)

type projCache struct {
	cwd  string
	proj *project.Project
}

func (a *App) projectOf(sid string, s *store.Session) *project.Project {
	if s == nil || s.Cwd == "" {
		return nil
	}
	if c, ok := a.projectBySid[sid]; ok && c.cwd == s.Cwd {
		return c.proj
	}
	p := a.src.project(s.Cwd)
	if p != nil && p.Unsure {
		return p // the resolver asks again in a few minutes
	}
	a.projectBySid[sid] = projCache{cwd: s.Cwd, proj: p}
	return p
}

func (a *App) branchOf(sid string, proj *project.Project) (string, bool) {
	hint, has := a.branchHints.Get(sid)
	return a.branchFor(proj, hint, has)
}

// branchFor is the hint, else the branch the repository is on now.
func (a *App) branchFor(proj *project.Project, hint string, has bool) (string, bool) {
	if proj == nil || proj.Root == "" {
		return hint, has
	}
	if b, ok := a.resolver.ResolveBranch(proj.Root, hint); ok {
		return b, true
	}
	return hint, has
}

// projectOfUsage is the project of the folder the session was in when it made the call (see places.follow).
func (a *App) projectOfUsage(ev *event.Event, s *store.Session) *project.Project {
	if ev.Cwd == "" || s == nil || ev.Cwd == s.Cwd {
		return a.projectOf(ev.SessionID, s)
	}
	return a.src.project(ev.Cwd)
}

func (a *App) branchOfUsage(ev *event.Event, proj *project.Project) (string, bool) {
	if ev.Branch != "" {
		return a.branchFor(proj, ev.Branch, true)
	}
	return a.branchOf(ev.SessionID, proj)
}

// maxBranchHints is more than the sessions of any scan: the first scan reads the newest sessions first, so a cap within
// reach would drop the branches of the sessions in use (R100-A4).
const maxBranchHints = 100_000

func (a *App) projectsView(q url.Values) any {
	r := q.Get("range")
	if r != "all" {
		r = windowOf(r)
	}
	return map[string]any{"range": r, "projects": a.stats.Projects(r, jsx.NowMs())}
}

func (a *App) hotspotsView(q url.Values) any {
	key := q.Get("key")
	if key == "" || len([]rune(key)) > 300 {
		return nil
	}
	var ss []hotspots.Session
	for _, s := range a.store.List() {
		if p := a.projectOf(s.ID, s); p != nil && p.Key == key {
			ss = append(ss, hotspots.Session{ID: s.ID, Harness: s.Harness, Files: a.insights.Files(s.ID).Files})
		}
	}
	if len(ss) == 0 {
		return map[string]any{"key": key, "files": []any{}, "totalFiles": 0, "truncated": false}
	}
	res := hotspots.Build(hotspots.Options{Sessions: ss, Conflicts: a.insights.RawConflicts(jsx.NowMs()), Shorten: a.red.Path})
	m := map[string]any{"key": key}
	for k, v := range res {
		m[k] = v
	}
	return m
}

func (a *App) commitsView(url.Values) any {
	at := jsx.NowMs()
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
		p := a.projectOf(s.ID, s)
		if p == nil || a.hide.IsHiddenProject(p.Name) {
			continue
		}
		sessions = append(sessions, repocommits.SessionIn{ID: s.ID, Harness: s.Harness, ProjectKey: p.Key, StartedAt: s.StartedAt, LastActivityAt: s.LastActivityAt})
		touch(p.Key, math.Max(num(s.LastActivityAt), num(s.StartedAt)))
		if _, ok := projMap[p.Key]; !ok && p.Root != "" && !a.hide.IsHiddenCwd(p.Root) {
			b, _ := a.branchOf(s.ID, p)
			projMap[p.Key] = repocommits.ProjectIn{Key: p.Key, Name: p.Name, Root: p.Root, Branch: b}
			projOrder = append(projOrder, p.Key)
		}
	}
	for _, sid := range slices.Sorted(maps.Keys(a.projectBySid)) {
		ent := a.projectBySid[sid]
		p := ent.proj
		if p == nil || p.Root == "" {
			continue
		}
		if _, ok := projMap[p.Key]; ok || a.hide.IsHiddenProject(p.Name) || a.hide.IsHiddenCwd(p.Root) {
			continue
		}
		ts := 0.0
		if s := a.store.Get(sid); s != nil {
			ts = math.Max(num(s.LastActivityAt), num(s.StartedAt))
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
	return a.commits.Snapshot(repocommits.SnapshotInput{At: at, Projects: projects, Sessions: sessions, ReadReflog: a.src.reflog})
}

func (a *App) runsView(url.Values) any {
	now := jsx.NowMs()
	runs := []any{}
	for _, r := range a.runs.List() {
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
			agents[i] = map[string]any{"label": label, "phase": jsx.PtrOrNull(ag.Phase), "active": ag.Active, "startedAt": ag.StartedAt, "resultAt": jsx.PtrOrNull(ag.ResultAt)}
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
			"label": a.label(r.SessionID), "title": jsx.StrOrNull(s.Title), "project": jsx.StrOrNull(s.Project), "model": jsx.StrOrNull(s.Model),
			"sessionStatus": s.Status, "done": done, "current": jsx.PtrOrNull(r.Current), "phases": workflowruns.DerivePhases(&rs),
			"agents": agents, "agentsTotal": len(r.Agents), "startedAt": r.StartedAt, "lastTs": r.LastTs, "endedAt": jsx.PtrOrNull(r.EndedAt),
			"durationMs": math.Max(0, end-r.StartedAt), "cost": a.costs.View(r.SessionID), "stuck": f["stuck"], "conflictCount": cc,
		})
	}
	return map[string]any{"generatedAt": now, "runs": runs}
}
