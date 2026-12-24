package app

import (
	"encoding/json"
	"fmt"
	"os"
	"reflect"
	"testing"

	"kulis/internal/adapters"
	"kulis/internal/history"
	"kulis/internal/jsx"
)

// Every section that is saved is read again at the next start: one that is only written loses its state without an error.
// (`net` has no content without the network.)
func TestSavedSectionsSurviveARestart(t *testing.T) {
	home, now := t.TempDir(), jsx.NowMs()
	soon := float64(int64(now)/1000*1000) + 3_600_000
	want := map[string]any{}
	if err := json.Unmarshal(fmt.Appendf(nil, `{
		"stats": {"days": {"2020-01-01": {"claude": {"calls": 3, "tokens": 300, "roots": 1, "agents": 1, "buckets": [[10,"anthropic","m","p",100,10,0,0,1,0,3]]}}}},
		"limits": {"claude": {"tier": "max", "calibrated": [2]}},
		"alerts": {"current": {"claude|w": "k1"}, "instances": [{"fired": [80], "k": "k1", "label": "Claude 5-hour", "max": 81.5, "pw": "claude|w", "resetNotified": false, "resetsAt": %[2]f, "seen": %[1]f}]},
		"budget": {"v": 1, "instances": {"daily:2020-01-01": [80]}},
		"prices": {"models": {"acme|m1": {"m": "m1", "p": "acme", "i": 1, "o": 2, "c": null, "ts": %[1]f}}},
		"limitSamples": {"v": 1, "keys": {"claude|w": {"p": "Claude", "w": "5-hour", "r": %[2]f, "s": [[%[1]f, 12]]}}},
		"sessions": [{"h": "0123456789ab", "ts": %[1]f, "end": %[1]f, "harness": "claude", "model": "m", "project": "open", "tokens": 5, "api": 1, "billed": null, "basis": "notional", "partial": false}]
	}`, now-1000, soon), &want); err != nil {
		t.Fatal(err)
	}
	saved := []history.Section{}
	for k, v := range want {
		saved = append(saved, history.Section{Key: k, Value: v})
	}
	if !history.New(home, jsx.NowMs).Save(saved...) {
		t.Fatal("not saved")
	}
	a, err := Start(Options{Home: home, RepoRoot: repoRoot(t), NoNetwork: true, History: true, Adapters: []adapters.Adapter{}})
	if err != nil {
		t.Fatal(err)
	}
	a.Close()
	b, err := os.ReadFile(history.Path(home))
	if err != nil {
		t.Fatal(err)
	}
	var got map[string]any
	if err := json.Unmarshal(b, &got); err != nil {
		t.Fatal(err)
	}
	delete(got["limitSamples"].(map[string]any)["keys"].(map[string]any), "claude|five_hour") // sampled in this run
	for _, k := range []string{"alerts", "budget", "prices", "limitSamples"} {
		if !reflect.DeepEqual(got[k], want[k]) {
			t.Errorf("%s: %v\nwant %v", k, got[k], want[k])
		}
	}
	if s, _ := got["sessions"].([]any); len(s) != 1 || s[0].(map[string]any)["h"] != "0123456789ab" {
		t.Errorf("sessions: %v", got["sessions"])
	}
	if c := got["limits"].(map[string]any)["claude"].(map[string]any); c["tier"] != "max" {
		t.Errorf("limits: %v", c)
	}
	if d := got["stats"].(map[string]any)["days"].(map[string]any); d["2020-01-01"] == nil {
		t.Errorf("stats: %v", d)
	}
}
