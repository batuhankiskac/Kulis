package kit

import (
	"strings"
	"testing"
)

// R100-B6: a task or workflow text is cut to size; a secret in it must be taken out before, not cut in half.
func TestPlanTextIsScrubbedBeforeTheCut(t *testing.T) {
	secret := "ghp_" + strings.Repeat("aB3x", 9)
	for pad := 0; pad < 130; pad++ {
		if got := CleanPlanText(strings.Repeat("a", pad)+" "+secret, 0); strings.Contains(got, "ghp_") && !strings.Contains(got, secret) {
			t.Fatalf("pad %d: %q", pad, got)
		}
	}
	if got := CleanPlanText("deploy\npassword: correcthorse\nthen", 0); strings.Contains(got, "correcthorse") {
		t.Errorf("the line structure was lost before the scrub: %q", got)
	}
	id := strings.Repeat("0a1b", 9)
	if CleanPlanID(id, 60) != id {
		t.Error("an identifier was changed")
	}
}
