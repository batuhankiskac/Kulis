package limithistory

import "testing"

// R101-C3: the providers send the reset time of one window with small differences (fractions of a second, or counted from
// the time of the answer). It is the same window, as for the pace and the alerts.
func TestJitterOfTheResetTimeKeepsTheSamples(t *testing.T) {
	const at, reset = 1_800_000_000_000.0, 1_800_010_000_000.0
	view := func(r any, pct float64) map[string]any {
		return map[string]any{"providers": []any{map[string]any{"id": "claude", "label": "Claude", "windows": []any{
			map[string]any{"id": "five_hour", "label": "5-hour", "usedPct": pct, "resetsAt": r}}}}}
	}
	n := func(v any) int {
		w := v.(map[string]any)["providers"].([]any)[0].(map[string]any)["windows"].([]any)[0].(map[string]any)
		s, _ := w["samples"].([]any)
		return len(s)
	}
	h := New(Options{})
	for i, d := range []float64{0, 412, -873, 1000} {
		v := view(reset+d, float64(10+i))
		h.Observe(v, at+float64(i)*300_000)
		if got := n(h.Attach(v)); got != i+1 {
			t.Errorf("poll %d: %d samples, want %d", i, got, i+1)
		}
	}
	h = New(Options{State: h.ExportState()})
	if got := n(h.Attach(view(reset+300, 14))); got != 4 {
		t.Errorf("after a restart: %d samples, want 4", got)
	}
	for _, r := range []any{reset + 18_000_000, nil} { // another window, no known one
		h.Observe(view(r, 1), at+2_000_000)
		if got := n(h.Attach(view(r, 1))); got != 1 {
			t.Errorf("reset %v: %d samples, want 1", r, got)
		}
	}
}
