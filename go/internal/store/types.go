package store

import "slices"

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

// NeedsHuman reports whether an attention kind waits for the user: input, permission or stalled. The other one,
// tool-quiet, only says that a tool has been silent for a while.
func NeedsHuman(kind string) bool { return slices.Contains(HumanKinds, kind) }

var HumanKinds = []string{"input", "permission", "stalled"}

type Subagents struct {
	Running  int `json:"running"`
	Finished int `json:"finished"`
}

type ProgressStep struct {
	Text   string `json:"text"`
	Status string `json:"status"`
}

// Done/Total/Current nil = null. Steps is only present when the task list has steps.
type Progress struct {
	Done      *int           `json:"done"`
	Total     *int           `json:"total"`
	Current   *string        `json:"current"`
	Source    string         `json:"source"`
	Subagents Subagents      `json:"subagents"`
	Steps     []ProgressStep `json:"steps,omitempty"`
}

// Session is the session object the API serialises. Callers must treat it as read-only.
// Optional strings: "" = null (ParentID, Cwd, Model, Provider, Title). Progress nil = absent.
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

// UsageRecord is one usage record (key -> record, replace-by-key). Optional strings: "" = null.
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
	seq          uint64 // insertion order into the owning session's recs
}

// Transition is a Tick transition: To is "finished" (with MidTurn) or "attention" (with Kind, Tool optional).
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

// TimelineEntry is one /api/session timeline entry (Key = opaque public key).
type TimelineEntry struct {
	Ts   float64 `json:"ts"`
	Type string  `json:"type"`
	Text string  `json:"text"`
	Key  string  `json:"key"`
}

type PendingTool struct {
	Name    string  `json:"name"`
	Since   float64 `json:"since"`
	Started bool    `json:"started"`
}

type Detail struct {
	ID          string          `json:"id"`
	Timeline    []TimelineEntry `json:"timeline"`
	PendingTool *PendingTool    `json:"pendingTool"`
	Exited      bool            `json:"exited"`
}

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

// PerfError is one recent failure (Text nil = null).
type PerfError struct {
	Ts     float64 `json:"ts"`
	Kind   string  `json:"kind"`
	Status *int    `json:"status"`
	Text   *string `json:"text"`
}

type PerfErrors struct {
	Count  int         `json:"count"`
	Recent []PerfError `json:"recent"`
}

// LastPrompt is perfOf().lastPrompt (Model/Provider nil = null).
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
