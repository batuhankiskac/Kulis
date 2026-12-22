package redact

import (
	"testing"

	"github.com/dlclark/regexp2"
)

// A match timeout is a "no match" for exec, so on a busy machine a slow scan would leave a secret unredacted. The
// patterns are linear (TestLinear), so they run without one.
func TestNoMatchTimeout(t *testing.T) {
	if d := mre(`a`).re.MatchTimeout; d != regexp2.DefaultMatchTimeout {
		t.Errorf("redact regex can time out after %v", d)
	}
}
