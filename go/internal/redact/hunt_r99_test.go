package redact

import "testing"

// R99-C2: an Amp thread id is a session id, not a token. All of them were sent as the same "[redacted]".
func TestThreadIDIsKept(t *testing.T) {
	r := New("/x/demo", "demo", false)
	const id = "T-5928a90d-d53b-488f-a829-4e36442142ee"
	if got := r.Str(id); got != id {
		t.Errorf("thread id = %q", got)
	}
	for _, s := range []string{
		"T-5928a90d-d53b-488f-a829-4e36442142eeX",     // longer run
		"T-5928A90d-d53b-488f-a829-4e36442142ee",      // not a lowercase uuid
		"Tx5928a90d-d53b-488f-a829-4e36442142ee",      //
		"T-5928a90dd53b-488f-a829-4e36442142ee-aaaaa", //
	} {
		if got := r.Str(s); got != "[redacted]" {
			t.Errorf("%q = %q", s, got)
		}
	}
}
