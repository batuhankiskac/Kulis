package app

import (
	"kulis/internal/event"
	"kulis/internal/testhealth"
)

// seedDemoDiagnostics adds deterministic tool/test diagnostics for the demo (app.js seedDemoDiagnostics).
func (a *App) seedDemoDiagnostics(at float64) {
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
	for _, r := range rows {
		ts := at - r.agoMs
		ok := r.ok
		toolEv := event.Event{Type: "tool", Key: "demo:diag:" + r.sid + ":t", Harness: r.harness, SessionID: r.sid, Ts: ts, CallID: r.sid,
			Tool: &event.Tool{Name: r.name, Summary: r.summary}}
		resEv := event.Event{Type: "tool_result", Key: "demo:diag:" + r.sid + ":r", Harness: r.harness, SessionID: r.sid, Ts: ts + r.durMs, CallID: r.sid, OK: &ok}
		a.x.tools.Observe(&toolEv)
		a.x.tools.Observe(&resEv)
		a.x.tests.Observe(&toolEv, testhealth.Meta{Project: r.project, Harness: r.harness})
		a.x.tests.Observe(&resEv, testhealth.Meta{Project: r.project, Harness: r.harness})
	}
}
