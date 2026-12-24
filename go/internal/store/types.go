package store

import (
	"encoding/json"

	"kulis/internal/jsx"
)

// Tokens are a session's (or a usage record's) token counters.
type Tokens struct {
	In         int64 `json:"in"`
	Out        int64 `json:"out"`
	CacheRead  int64 `json:"cacheRead"`
	CacheWrite int64 `json:"cacheWrite"`
}

// ActivityEntry is one entry of the per-session activity ring. Key is the opaque public key of the event.
type ActivityEntry struct {
	Ts   float64 `json:"ts"`
	Type string  `json:"type"`
	Text string  `json:"text"`
	Key  string  `json:"key"`
}

// Attention says the session needs the human. Tool "" = absent.
type Attention struct {
	Kind  string  `json:"kind"`
	Since float64 `json:"since"`
	Tool  string  `json:"tool,omitempty"`
}

// Subagents are the subagent counts of a progress summary.
type Subagents struct {
	Running  int `json:"running"`
	Finished int `json:"finished"`
}

// ProgressStep is one exposed task-list step.
type ProgressStep struct {
	Text   string `json:"text"`
	Status string `json:"status"`
}

// Progress is session.progress (JS shape: {done, total, current, source, subagents, steps?}).
// Done/Total/Current nil = JS null. Steps is only present when the task list has steps.
type Progress struct {
	Done      *int           `json:"done"`
	Total     *int           `json:"total"`
	Current   *string        `json:"current"`
	Source    string         `json:"source"`
	Subagents Subagents      `json:"subagents"`
	Steps     []ProgressStep `json:"steps,omitempty"`
}

// Session is the session object the API serialises. Callers must treat it as read-only.
// Optional strings: "" = JS null (ParentID, Cwd, Model, Provider, Title). Progress nil = absent.
type Session struct {
	ID             string
	Harness        string
	ParentID       string
	InferredParent bool
	Project        string
	Cwd            string
	Model          string
	Provider       string
	Title          string
	StartedAt      float64
	LastActivityAt float64
	Status         string
	Activity       []ActivityEntry
	Tokens         Tokens
	ReportedCost   float64
	Children       []string
	Attention      *Attention
	Progress       *Progress
}

type sessionJSON struct {
	ID             string          `json:"id"`
	Harness        string          `json:"harness"`
	ParentID       *string         `json:"parentId"`
	InferredParent bool            `json:"inferredParent"`
	Project        string          `json:"project"`
	Cwd            *string         `json:"cwd"`
	Model          *string         `json:"model"`
	Provider       *string         `json:"provider"`
	Title          *string         `json:"title"`
	StartedAt      float64         `json:"startedAt"`
	LastActivityAt float64         `json:"lastActivityAt"`
	Status         string          `json:"status"`
	Activity       []ActivityEntry `json:"activity"`
	Tokens         Tokens          `json:"tokens"`
	ReportedCost   float64         `json:"reportedCost"`
	Children       []string        `json:"children"`
	Attention      *Attention      `json:"attention"`
	Progress       *Progress       `json:"progress,omitempty"`
}

// MarshalJSON writes the exact JS session shape.
func (s *Session) MarshalJSON() ([]byte, error) {
	act := s.Activity
	if act == nil {
		act = []ActivityEntry{}
	}
	ch := s.Children
	if ch == nil {
		ch = []string{}
	}
	return json.Marshal(sessionJSON{s.ID, s.Harness, jsx.NonEmpty(s.ParentID), s.InferredParent, s.Project, jsx.NonEmpty(s.Cwd), jsx.NonEmpty(s.Model),
		jsx.NonEmpty(s.Provider), jsx.NonEmpty(s.Title), s.StartedAt, s.LastActivityAt, s.Status, act, s.Tokens, s.ReportedCost, ch, s.Attention, s.Progress})
}

// ProgressView returns the JS progress object as a map, nil when absent.
func (s *Session) ProgressView() map[string]any {
	p := s.Progress
	if p == nil {
		return nil
	}
	m := map[string]any{"done": nil, "total": nil, "current": nil, "source": p.Source,
		"subagents": map[string]any{"running": p.Subagents.Running, "finished": p.Subagents.Finished}}
	if p.Done != nil {
		m["done"] = *p.Done
	}
	if p.Total != nil {
		m["total"] = *p.Total
	}
	if p.Current != nil {
		m["current"] = *p.Current
	}
	if p.Steps != nil {
		st := make([]any, len(p.Steps))
		for i, x := range p.Steps {
			st[i] = map[string]any{"text": x.Text, "status": x.Status}
		}
		m["steps"] = st
	}
	return m
}

// UsageRecord is one usage record (key -> record, replace-by-key). Optional strings: "" = JS null.
type UsageRecord struct {
	Key          string
	SessionID    string
	Harness      string
	Model        string
	Provider     string
	Ts           float64 // as stored (far-future stamps clamped)
	Raw          float64 // the stamp as written: replay/copy checks compare it
	Tokens       Tokens
	ReportedCost float64
	DurationMs   *float64
	TtftMs       *float64
	SpeedBasis   string // measured|estimated|""
	Copied       bool
	StopReason   string
	ErrorStatus  *int
	ErrorText    string
	seq          uint64 // insertion order into the owning session's recs (JS Map order)
	ord          uint64 // insertion order of the key into the store's usage map (kept on replace)
}

// UsageView is a usageRecords() entry: a copy of the record plus the owning session's project.
type UsageView struct {
	UsageRecord
	Project string
}

// MarshalJSON writes the JS usageRecords() entry shape.
func (u UsageView) MarshalJSON() ([]byte, error) {
	return json.Marshal(map[string]any{
		"key": u.Key, "sessionId": u.SessionID, "harness": u.Harness, "model": jsx.NonEmpty(u.Model), "provider": jsx.NonEmpty(u.Provider),
		"ts": u.Ts, "raw": u.Raw, "tokens": u.Tokens, "reportedCost": u.ReportedCost, "durationMs": u.DurationMs,
		"ttftMs": u.TtftMs, "speedBasis": jsx.NonEmpty(u.SpeedBasis), "copied": u.Copied, "stopReason": jsx.NonEmpty(u.StopReason),
		"errorStatus": u.ErrorStatus, "errorText": jsx.NonEmpty(u.ErrorText), "project": u.Project,
	})
}

// Transition is a tick() transition: To is "finished" (with MidTurn) or "attention" (with Kind, Tool optional).
type Transition struct {
	ID             string
	From           string
	To             string
	Kind           string
	Tool           string
	IsRoot         bool
	LastActivityAt float64
	MidTurn        bool
}

// MarshalJSON writes the JS transition shape.
func (t Transition) MarshalJSON() ([]byte, error) {
	m := map[string]any{"id": t.ID, "from": t.From, "to": t.To, "isRoot": t.IsRoot, "lastActivityAt": t.LastActivityAt}
	if t.To == "attention" {
		m["kind"] = t.Kind
		if t.Tool != "" {
			m["tool"] = t.Tool
		}
	} else {
		m["midTurn"] = t.MidTurn
	}
	return json.Marshal(m)
}

// TimelineEntry is one /api/session timeline entry (Key = opaque public key).
type TimelineEntry struct {
	Ts   float64 `json:"ts"`
	Type string  `json:"type"`
	Text string  `json:"text"`
	Key  string  `json:"key"`
}

// PendingTool is the call worth showing in the detail view.
type PendingTool struct {
	Name    string  `json:"name"`
	Since   float64 `json:"since"`
	Started bool    `json:"started"`
}

// Detail is detail(id): the longer timeline ring plus its pending tool.
type Detail struct {
	ID          string          `json:"id"`
	Timeline    []TimelineEntry `json:"timeline"`
	PendingTool *PendingTool    `json:"pendingTool"`
	Exited      bool            `json:"exited"`
}

// PerfSample is one ring entry of perfOf.
type PerfSample struct {
	Ts         float64  `json:"ts"`
	Tps        float64  `json:"tps"`
	Basis      string   `json:"basis"`
	TtftMs     *float64 `json:"ttftMs"`
	PrefillTps *float64 `json:"prefillTps"`
}

// LiveTps is perfOf().liveTps.
type LiveTps struct {
	Tps        float64  `json:"tps"`
	Basis      string   `json:"basis"`
	TtftMs     *float64 `json:"ttftMs"`
	PrefillTps *float64 `json:"prefillTps"`
}

// PerfError is one recent failure (Text nil = JS null).
type PerfError struct {
	Ts     float64 `json:"ts"`
	Kind   string  `json:"kind"`
	Status *int    `json:"status"`
	Text   *string `json:"text"`
}

// PerfErrors is perfOf().errors.
type PerfErrors struct {
	Count  int         `json:"count"`
	Recent []PerfError `json:"recent"`
}

// LastPrompt is perfOf().lastPrompt (Model/Provider nil = JS null).
type LastPrompt struct {
	Tokens   int64   `json:"tokens"`
	Model    *string `json:"model"`
	Provider *string `json:"provider"`
	Ts       float64 `json:"ts"`
}

// Perf is the derived perf state of one session (a read-only copy).
type Perf struct {
	Ring       []PerfSample `json:"ring"`
	LiveTps    *LiveTps     `json:"liveTps"`
	Errors     PerfErrors   `json:"errors"`
	LastPrompt *LastPrompt  `json:"lastPrompt"`
}

// Totals are the snapshot totals.
type Totals struct {
	Sessions     int     `json:"sessions"`
	Running      int     `json:"running"`
	Tokens       Tokens  `json:"tokens"`
	ReportedCost float64 `json:"reportedCost"`
}

// Snapshot is snapshot(): the live session objects plus totals.
type Snapshot struct {
	Sessions []*Session `json:"sessions"`
	Totals   Totals     `json:"totals"`
}
