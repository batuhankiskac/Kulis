package credentials

import (
	"testing"

	"kulis/internal/adapters"
)

// A failing dependency carrying token text must neither escape as a panic nor change the answer to nil (JS: "neither
// reader leaks token text through thrown values or errors").
func TestReadersSwallowFailuresThatMentionTheToken(t *testing.T) {
	leak := func(string) (string, error) { panic("tok-claude leak") }
	if tk := ReadClaudeToken(Options{Platform: "linux", ReadFile: leak, Guard: (&fakeFS{}).guard, Home: home, Now: nowF}); tk != nil {
		t.Fatalf("claude: %v", tk)
	}
	if tk := ReadCodexToken(Options{ReadFile: leak, Guard: (&fakeFS{}).guard, Home: home, Now: nowF}); tk != nil {
		t.Fatalf("codex: %v", tk)
	}
	errLeak := func(string) (string, error) { return "", &leakErr{} }
	if tk := ReadClaudeToken(Options{Platform: "linux", ReadFile: errLeak, Guard: (&fakeFS{}).guard, Home: home, Now: nowF}); tk != nil {
		t.Fatalf("claude (error): %v", tk)
	}
	if tk := ReadCodexToken(Options{ReadFile: errLeak, Guard: (&fakeFS{}).guard, Home: home, Now: nowF}); tk != nil {
		t.Fatalf("codex (error): %v", tk)
	}
	// Every dependency of the Codex reader failing at once.
	boom := func() { panic("boom") }
	if tk := ReadCodexToken(Options{ReadFile: func(string) (string, error) { boom(); return "", nil },
		Guard: func(string, string, adapters.Env) error { boom(); return nil }, Home: home, Now: func() float64 { boom(); return 0 }}); tk != nil {
		t.Fatalf("codex (all failing): %v", tk)
	}
}

type leakErr struct{}

func (*leakErr) Error() string { return "tok-claude leak" }
