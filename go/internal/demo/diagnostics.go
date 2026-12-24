package demo

import "kulis/internal/event"

// Diagnostic is one finished tool call of the tool and test pages.
type Diagnostic struct {
	Project string
	Events  [2]event.Event // the call and its result
}

// Diagnostics are the tool calls behind the tool and test pages. They belong to no listed session and are not part of
// History, whose events are pinned.
func Diagnostics(at float64) []Diagnostic {
	type row struct {
		sid, harness, project, name, summary string
		agoMs, durMs                         float64
		ok                                   bool
	}
	rows := []row{
		{"demo:diag:a", "claude", "acme-api", "Read", "src/routes/orders.ts", 420000, 180, true},
		{"demo:diag:a2", "claude", "acme-api", "Edit", "src/routes/orders.ts", 400000, 240, true},
		{"demo:diag:a3", "claude", "acme-api", "Bash", "npm test", 390000, 38000, true},
		{"demo:diag:a4", "claude", "acme-api", "mcp__github__search_issues", "rate limit", 350000, 940, true},
		{"demo:diag:a5", "claude", "acme-api", "mcp__github__search_issues", "rate limit", 348000, 1250, false},
		{"demo:diag:a6", "claude", "acme-api", "Bash", "npm test", 330000, 21000, true},
		{"demo:diag:a7", "omp", "pixel-forge", "bash", "cargo test", 320000, 28000, true},
		{"demo:diag:a8", "omp", "pixel-forge", "bash", "cargo test", 280000, 33000, false},
		{"demo:diag:a9", "omp", "pixel-forge", "mcp__postgres__query", "select orders", 270000, 640, true},
		{"demo:diag:b1", "codex", "moon-cafe", "shell", "npm run build", 260000, 12000, true},
		{"demo:diag:b2", "codex", "moon-cafe", "apply_patch", "menu card", 250000, 310, true},
		{"demo:diag:b3", "codex", "moon-cafe", "shell", "npm test", 240000, 21000, true},
		{"demo:diag:b4", "claude", "acme-api", "Bash", "npm test", 180000, 51000, false},
		{"demo:diag:b5", "claude", "acme-api", "Bash", "npm test", 3000000, 38000, true},
		{"demo:diag:b6", "claude", "acme-api", "Bash", "npm run build", 9000000, 18000, true},
		{"demo:diag:c1", "omp", "pixel-forge", "bash", "cargo build", 5400000, 12000, true},
		{"demo:diag:c2", "omp", "pixel-forge", "bash", "cargo test", 900000, 33000, false},
		{"demo:diag:c3", "claude", "acme-api", "Edit", "src/routes/orders.ts", 170000, 220, true},
		{"demo:diag:c4", "claude", "acme-api", "Read", "package.json", 160000, 140, true},
		{"demo:diag:c5", "claude", "acme-api", "Write", "docs/pagination.md", 150000, 300, true},
	}
	out := make([]Diagnostic, len(rows))
	for i, r := range rows {
		ts := at - r.agoMs
		out[i] = Diagnostic{r.project, [2]event.Event{
			{Type: "tool", Key: "demo:diag:" + r.sid + ":t", Harness: r.harness, SessionID: r.sid, Ts: ts, CallID: r.sid, Tool: &event.Tool{Name: r.name, Summary: r.summary}},
			{Type: "tool_result", Key: "demo:diag:" + r.sid + ":r", Harness: r.harness, SessionID: r.sid, Ts: ts + r.durMs, CallID: r.sid, OK: &r.ok},
		}}
	}
	return out
}
