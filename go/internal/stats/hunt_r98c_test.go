package stats

import (
	"encoding/json"
	"math"
	"testing"
)

func archived(t *testing.T, raw string, now float64) (map[string]any, []byte) {
	t.Helper()
	s := mkAt(now, 0)
	s.LoadArchive([]byte(raw))
	out := s.ExportArchive(now)
	b, err := json.Marshal(out)
	if err != nil {
		t.Fatal(err)
	}
	return out["days"].(map[string]any), b
}

const r98Archive = `{"tz":0,"days":{
"2022-06-20":{"claude":{"calls":1,"tokens":10,"roots":1,"agents":1,"buckets":[[9,"p","m","x",10,0,0,0,0.1,0,1]]}},
"2025-05-01":{"claude":{"calls":2,"tokens":20,"roots":1,"agents":1,"buckets":[[9,"p","m","x",20,0,0,0,0.1,0,2]]}},
"2025-06-14":{"claude":{"calls":3,"tokens":30,"roots":1,"agents":1,"buckets":[[9,"p","m","x",30,0,0,0,0.1,0,3]]}}},
"models":{"2025-05-01":{"claude|p|m":{"n":2,"i":20,"o":0,"cr":0,"cw":0,"a":0.1,"b":0,"ap":2}}},
"projects":{"2025-05-01":{"claude|k|main":{"pk":"k","br":"main","nm":"x","t":20,"u":0.1,"pc":2,"uc":0,"s":1,"a":5,"lt":1746090000000}}}}`

// R98-C1: one start with a wrong clock (behind or far ahead) must not drop the loaded days from the next save.
func TestWrongClockKeepsTheArchive(t *testing.T) {
	for name, wrong := range map[string]float64{"behind": tNOW - 5*365*tD, "ahead": tNOW + 6*365*tD} {
		days, saved := archived(t, r98Archive, wrong)
		for _, d := range []string{"2025-05-01", "2025-06-14"} {
			if days[d] == nil {
				t.Errorf("clock %s: %s is gone from the save", name, d)
			}
		}
		s := mk() // the clock is right again
		s.LoadArchive(saved)
		r := s.Compute(tNOW)
		if n := r["history"].(map[string]any)["days"]; n != 3 && n != 3.0 {
			t.Errorf("clock %s: %v days after the correction, want 3", name, n)
		}
		out := s.ExportArchive(tNOW)
		if out["models"].(map[string]any)["2025-05-01"] == nil || out["projects"].(map[string]any)["2025-05-01"] == nil {
			t.Errorf("clock %s: model or project cells lost", name)
		}
	}
}

// R98-C1: with a right clock nothing changes: days past the 1100-day limit still go, unsaved usage after today is not saved.
func TestArchiveWindowWithARightClock(t *testing.T) {
	now := tNOW + 200*tD // 2022-06-20 is now older than 1100 days
	s := mkAt(now, 0)
	s.LoadArchive([]byte(r98Archive))
	s.AddUsage(Usage{Key: "a", Ts: now - tH, Harness: "claude", Provider: "p", Model: "m", SessionID: "s", Tokens: tok(1, 0, 0, 0)})
	s.AddUsage(Usage{Key: "b", Ts: now + 3*tD, Harness: "claude", Provider: "p", Model: "m", SessionID: "s", Tokens: tok(1, 0, 0, 0)})
	arch := s.ExportArchive(now)
	b, _ := json.Marshal(arch)
	s2 := mkAt(now+tD, 0) // the next start: the newest saved day is recent
	s2.LoadArchive(b)
	days := s2.ExportArchive(now + tD)["days"].(map[string]any)
	if days["2022-06-20"] != nil || days["2025-06-14"] == nil || days["2026-01-01"] == nil || days["2026-01-04"] != nil {
		t.Fatalf("days: %v", days)
	}
}

// R98-C2: a number beyond float64 is skipped, not the whole archive.
func TestHugeNumberKeepsTheArchive(t *testing.T) {
	raw := `{"tz":0,"days":{"2025-06-01":{"claude":{"calls":1e999,"tokens":5,"roots":1,"agents":1,"buckets":[]}},
"2025-06-02":{"claude":{"calls":1,"tokens":5,"roots":1,"agents":1,"buckets":[]}}}}`
	days, _ := archived(t, raw, tNOW)
	if len(days) != 2 {
		t.Fatalf("%d days, want 2", len(days))
	}
	if c := days["2025-06-01"].(map[string]any)["claude"].(map[string]any)["calls"].(float64); c != 0 || math.IsInf(c, 0) {
		t.Fatalf("calls %v", c)
	}
}
