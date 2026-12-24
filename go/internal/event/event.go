// Package event defines the NormalizedEvent every adapter emits and the store, stats and insights consume.
//
// Optional fields of the JSON shape map to Go like this:
//   - optional strings: "" means absent;
//   - optional numbers whose absence matters (durationMs, ttftMs, errorStatus, reportedCost): pointers;
//   - Ts: float64 epoch ms; math.NaN() means "no valid timestamp" (JS undefined/NaN).
//
// Events are short-lived values: adapters build them per batch, app.Ingest applies them and drops them.
package event

import "math"

// MaxSkewMs: an event stamped further ahead of the clock than this is clamped to it, by the store and by insights alike.
const MaxSkewMs = 10 * 60_000

// Tokens of one model call. Counters are already sanitised (safe.SafeCount): integers in [0, 1e12].
type Tokens struct {
	In           int64 `json:"in"`
	Out          int64 `json:"out"`
	CacheRead    int64 `json:"cacheRead"`
	CacheWrite   int64 `json:"cacheWrite"`
	CacheWrite1h int64 `json:"cacheWrite1h,omitempty"` // one-hour TTL share of CacheWrite (claude); 0 = absent
}

// Total is in+out+cacheRead+cacheWrite.
func (t Tokens) Total() int64 { return t.In + t.Out + t.CacheRead + t.CacheWrite }

// Tool describes a tool call.
type Tool struct {
	Name    string   `json:"name"`
	Summary string   `json:"summary"`
	Files   []string `json:"files,omitempty"` // absolute paths an editing call touches (claude/codex/omp)
	Sig     string   `json:"sig,omitempty"`   // 8-hex fingerprint of name + normalised args (kit.ToolSig)
}

// Spawn: a shell tool call started another agent CLI.
type Spawn struct {
	Harness string `json:"harness"`
}

// PlanStep is one task-list step of a plan event.
type PlanStep struct {
	ID     string `json:"id,omitempty"`
	Text   string `json:"text,omitempty"`
	Status string `json:"status,omitempty"` // pending|in_progress|completed|deleted ("" = not given)
	Update bool   `json:"update,omitempty"` // TaskUpdate: only change an existing step
}

// Journal is one workflow journal line (type/phase/label/agentId only).
type Journal struct {
	Type    string `json:"type"`
	Phase   string `json:"phase,omitempty"`
	Label   string `json:"label,omitempty"`
	AgentID string `json:"agentId,omitempty"`
}

// Plan is the optional pipeline-progress payload (kit.NormalizePlan and the claude workflow journal).
type Plan struct {
	Source    string     `json:"source"` // tasks|workflow|agents
	Op        string     `json:"op"`     // replace|upsert|advance|finish|phase
	Steps     []PlanStep `json:"steps,omitempty"`
	Done      []int      `json:"done,omitempty"`
	Start     int        `json:"start,omitempty"` // 0 = absent (valid starts are >= 1)
	RunID     string     `json:"runId,omitempty"`
	CallID    string     `json:"callId,omitempty"`
	Bg        bool       `json:"bg,omitempty"`
	Phases    []string   `json:"phases,omitempty"`
	HasPhases bool       `json:"-"` // Phases was given (an empty list still replaces)
	Journal   *Journal   `json:"journal,omitempty"`
	HasSteps  bool       `json:"-"` // Steps was given (replace with an empty list clears)
}

// LimitWindow is one plan-usage window of an official reading.
type LimitWindow struct {
	UsedPct       float64  `json:"usedPct"`
	WindowMinutes float64  `json:"windowMinutes"`
	ResetsAt      *float64 `json:"resetsAt"`
}

// LimitsReading is an official plan-usage reading carried by a 'limits' event (codex rate_limits).
type LimitsReading struct {
	Provider  string       `json:"provider"`
	PlanType  *string      `json:"planType"`
	Primary   *LimitWindow `json:"primary"`
	Secondary *LimitWindow `json:"secondary"`
}

// PlanWindow is one window of a live reading: how much of it is used (0..100) and when it starts again (nil = unknown).
type PlanWindow struct {
	Pct      float64
	ResetsAt *float64 // epoch ms
}

// LiveReading is what a provider's own plan-usage endpoint answered: the windows by their id (claude, opencode-go), or
// Codex' reading in the form its session files also carry.
type LiveReading struct {
	Windows map[string]PlanWindow
	Codex   *LimitsReading
}

// Event is a NormalizedEvent.
type Event struct {
	Key             string
	Harness         string
	SessionID       string
	ParentSessionID string
	InferredParent  bool
	AgentID         string
	Ts              float64 // epoch ms, NaN = no valid time
	Type            string  // session|usage|tool|message|title|model|end|progress|exit|spawn|limits|tool_error|tool_result
	Cwd             string
	Branch          string
	Sig             string // tool_error fingerprint
	Model           string
	Provider        string
	Title           string
	Tokens          *Tokens
	ReportedCost    *float64
	StopReason      string
	DurationMs      *float64
	TtftMs          *float64
	SpeedBasis      string // measured|estimated
	ReasoningTokens *int64
	ErrorStatus     *int
	ErrorText       string
	CopiedFrom      string
	Tool            *Tool
	Text            string
	Role            string // user|assistant
	ToolStarted     bool
	Heartbeat       bool
	CallID          string
	OK              *bool // tool_result outcome
	Spawn           *Spawn
	Plan            *Plan
	Limits          *LimitsReading
}

// PseudoSession is the session id of usage that belongs to no session (omp's agent.db rows); never a real session.
const PseudoSession = "@omp-db"

// NaN is the "no timestamp" value.
var NaN = math.NaN()

// ValidTs reports whether e.Ts is a finite number.
func (e *Event) ValidTs() bool { return !math.IsNaN(e.Ts) && !math.IsInf(e.Ts, 0) }

// F returns a pointer to v (helper for optional numbers).
func F(v float64) *float64 { return &v }

// I returns a pointer to v.
func I(v int) *int { return &v }

// B returns a pointer to v.
func B(v bool) *bool { return &v }
