package store

import (
	"encoding/json"

	"kulis/internal/jsx"
)

// The JSON shapes the original implementation had for the store's values: the golden data is compared with them.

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

// Snapshot returns the live sessions (insertion order) plus totals.
func (st *Store) Snapshot() Snapshot {
	all := st.List()
	var tokens Tokens
	var costMicro int64
	running := 0
	for _, s := range all {
		tokens.In += s.Tokens.In
		tokens.Out += s.Tokens.Out
		tokens.CacheRead += s.Tokens.CacheRead
		tokens.CacheWrite += s.Tokens.CacheWrite
		costMicro += st.meta[s.ID].costMicro
		if s.Status == "running" {
			running++
		}
	}
	return Snapshot{Sessions: all, Totals: Totals{Sessions: len(all), Running: running, Tokens: tokens, ReportedCost: float64(costMicro) / micro}}
}
