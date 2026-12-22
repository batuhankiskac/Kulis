// Package adaptertest holds test helpers shared by the adapter packages: the JSON view of an event exactly as
// the JS adapters build it (for comparisons with the recorded goldens), and record builders.
package adaptertest

import (
	"bytes"
	"encoding/json"
	"math"

	"kulis/internal/adapters"
	"kulis/internal/event"
	"kulis/internal/perf"
	"kulis/internal/redact"
)

// RedactStub reports whether internal/redact is still the stub (clip does not cut or scrub yet).
func RedactStub() bool { return redact.CutText("abcdef", 3, redact.CutOpts{}) == "abcdef" }

// PerfStub reports whether perf.SanitizeError is still the stub.
func PerfStub() bool { return perf.SanitizeError("<html>x", nil) == "<html>x" }

// Records turns JSONL lines into records (invalid JSON lines are skipped, like the tailer), with byte offsets.
func Records(lines ...string) []adapters.Record {
	var out []adapters.Record
	off := int64(0)
	for _, l := range lines {
		if json.Valid([]byte(l)) {
			out = append(out, adapters.Record{Raw: []byte(l), Offset: off})
		}
		off += int64(len(l)) + 1
	}
	return out
}

// Objs marshals values into JSONL records.
func Objs(vs ...any) []adapters.Record {
	lines := make([]string, len(vs))
	for i, v := range vs {
		var buf bytes.Buffer
		enc := json.NewEncoder(&buf)
		enc.SetEscapeHTML(false)
		_ = enc.Encode(v)
		lines[i] = string(bytes.TrimRight(buf.Bytes(), "\n"))
	}
	return Records(lines...)
}

func num(f float64) any {
	if math.IsNaN(f) || math.IsInf(f, 0) {
		return nil
	}
	return f
}

// View is the JSON object a JS adapter emits for e (undefined/empty fields left out; tool_result callId may be null).
func View(e event.Event) map[string]any {
	m := map[string]any{"key": e.Key, "harness": e.Harness, "sessionId": e.SessionID, "ts": num(e.Ts), "type": e.Type}
	s := func(k, v string) {
		if v != "" {
			m[k] = v
		}
	}
	s("parentSessionId", e.ParentSessionID)
	if e.InferredParent {
		m["inferredParent"] = true
	}
	s("agentId", e.AgentID)
	if e.RawTs != nil {
		m["rawTs"] = *e.RawTs
	}
	s("cwd", e.Cwd)
	s("branch", e.Branch)
	s("sig", e.Sig)
	s("model", e.Model)
	s("provider", e.Provider)
	s("title", e.Title)
	if e.Tokens != nil {
		t := map[string]any{"in": e.Tokens.In, "out": e.Tokens.Out, "cacheRead": e.Tokens.CacheRead, "cacheWrite": e.Tokens.CacheWrite}
		if e.Tokens.CacheWrite1h != 0 {
			t["cacheWrite1h"] = e.Tokens.CacheWrite1h
		}
		m["tokens"] = t
	}
	if e.ReportedCost != nil {
		m["reportedCost"] = *e.ReportedCost
	}
	s("stopReason", e.StopReason)
	if e.DurationMs != nil {
		m["durationMs"] = *e.DurationMs
	}
	if e.TtftMs != nil {
		m["ttftMs"] = *e.TtftMs
	}
	s("speedBasis", e.SpeedBasis)
	if e.ReasoningTokens != nil {
		m["reasoningTokens"] = *e.ReasoningTokens
	}
	if e.ErrorStatus != nil {
		m["errorStatus"] = *e.ErrorStatus
	}
	s("errorText", e.ErrorText)
	s("copiedFrom", e.CopiedFrom)
	if e.Tool != nil {
		t := map[string]any{"name": e.Tool.Name, "summary": e.Tool.Summary}
		if len(e.Tool.Files) > 0 {
			t["files"] = e.Tool.Files
		}
		if e.Tool.Sig != "" {
			t["sig"] = e.Tool.Sig
		}
		m["tool"] = t
	}
	s("text", e.Text)
	s("role", e.Role)
	if e.ToolStarted {
		m["toolStarted"] = true
	}
	if e.Heartbeat {
		m["heartbeat"] = true
	}
	if e.Type == "tool_result" {
		if e.CallID == "" {
			m["callId"] = nil
		} else {
			m["callId"] = e.CallID
		}
	} else {
		s("callId", e.CallID)
	}
	if e.OK != nil {
		m["ok"] = *e.OK
	}
	if e.Spawn != nil {
		m["spawn"] = map[string]any{"harness": e.Spawn.Harness}
	}
	if p := e.Plan; p != nil {
		pm := map[string]any{"source": p.Source, "op": p.Op}
		if p.HasSteps || len(p.Steps) > 0 {
			steps := []any{}
			for _, st := range p.Steps {
				sm := map[string]any{}
				if st.ID != "" {
					sm["id"] = st.ID
				}
				if st.Text != "" {
					sm["text"] = st.Text
				}
				if st.Status != "" {
					sm["status"] = st.Status
				}
				if st.Update {
					sm["update"] = true
				}
				steps = append(steps, sm)
			}
			pm["steps"] = steps
		}
		if len(p.Done) > 0 {
			d := []any{}
			for _, n := range p.Done {
				d = append(d, n)
			}
			pm["done"] = d
		}
		if p.Start != 0 {
			pm["start"] = p.Start
		}
		if p.RunID != "" {
			pm["runId"] = p.RunID
		}
		if p.CallID != "" {
			pm["callId"] = p.CallID
		}
		if p.Bg {
			pm["bg"] = true
		}
		if p.HasPhases || len(p.Phases) > 0 {
			ph := []any{}
			for _, x := range p.Phases {
				ph = append(ph, x)
			}
			pm["phases"] = ph
		}
		if j := p.Journal; j != nil {
			jm := map[string]any{"type": j.Type}
			if j.Phase != "" {
				jm["phase"] = j.Phase
			}
			if j.Label != "" {
				jm["label"] = j.Label
			}
			if j.AgentID != "" {
				jm["agentId"] = j.AgentID
			}
			pm["journal"] = jm
		}
		m["plan"] = pm
	}
	if l := e.Limits; l != nil {
		win := func(w *event.LimitWindow) any {
			if w == nil {
				return nil
			}
			var r any
			if w.ResetsAt != nil {
				r = *w.ResetsAt
			}
			return map[string]any{"usedPct": w.UsedPct, "windowMinutes": w.WindowMinutes, "resetsAt": r}
		}
		var pt any
		if l.PlanType != nil {
			pt = *l.PlanType
		}
		m["limits"] = map[string]any{"provider": l.Provider, "planType": pt, "primary": win(l.Primary), "secondary": win(l.Secondary)}
	}
	return m
}

// Canon round-trips v through JSON so Go views and decoded JS output compare with reflect.DeepEqual.
func Canon(v any) any {
	b, err := json.Marshal(v)
	if err != nil {
		return err.Error()
	}
	var out any
	_ = json.Unmarshal(b, &out)
	return out
}

// Views maps a batch of events to canonical JSON views.
func Views(evs []event.Event) []any {
	out := make([]any, 0, len(evs))
	for _, e := range evs {
		out = append(out, Canon(View(e)))
	}
	return out
}
