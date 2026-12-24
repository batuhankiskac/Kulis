package app

import (
	"bufio"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"kulis/internal/event"
	kextras "kulis/internal/extras"
	"kulis/internal/jsx"
	knet "kulis/internal/net"
)

// R97-B1: a client that is connected while the first scan runs already shows the sessions read so far. One that is then
// found to be hidden must be taken back from it too, not only after the scan.
func TestHiddenDuringFirstScanIsTakenBack(t *testing.T) {
	a := startHidden(t, `{"projects":["secretproj"]}`)
	now := jsx.NowMs()
	a.mu.Lock()
	a.ready = false // as during the first scan
	a.mu.Unlock()
	a.ingestLocked([]event.Event{{Key: "c:s", Harness: "claude", SessionID: "hid-c1", ParentSessionID: "hid-p", Ts: now - 60000, Type: "session"}})

	client := &http.Client{Timeout: 5 * time.Second}
	res, err := client.Get(fmt.Sprintf("http://127.0.0.1:%d/api/events", a.Port()))
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	sc := bufio.NewScanner(res.Body)
	sc.Buffer(nil, 1<<22)
	shown := false
	for !shown && sc.Scan() {
		l := sc.Text()
		if strings.Contains(l, `"type":"hello"`) {
			if !strings.Contains(l, `"hid-c1"`) {
				t.Fatal("the hello does not carry the session read so far")
			}
			shown = true
		}
	}
	if !shown {
		t.Fatal("no hello")
	}
	a.ingestLocked([]event.Event{{Key: "p:s", Harness: "claude", SessionID: "hid-p", Ts: now - 50000, Type: "session", Cwd: "/w/secretproj"}})
	for sc.Scan() {
		if l := sc.Text(); strings.Contains(l, `"type":"patch"`) && strings.Contains(l, `"hid-c1"`) && strings.Contains(l, `"removed":true`) {
			return
		}
	}
	t.Fatal("the connected client was never told to drop the hidden session")
}

// R97-B2: usage without a price waits for a later price list. When its session was found to be hidden meanwhile, the
// re-price must not bring its cost back into the totals and the history.
func TestRepriceSkipsHiddenSessions(t *testing.T) {
	a := startHidden(t, `{"projects":["secretproj"]}`)
	now := jsx.NowMs()
	list := map[string]any{"data": []any{map[string]any{"id": "acme/foo-model", "pricing": map[string]any{"prompt": "0.000001", "completion": "0.000002"}}}}
	a.mu.Lock()
	a.lw.openrouter = kextras.NewOpenRouterPrices(func(string, knet.Options) knet.Result {
		return knet.Result{OK: true, Status: 200, JSON: list}
	}, jsx.NowMs, nil)
	a.mu.Unlock()
	usage := func(sid string) []event.Event {
		return []event.Event{
			{Key: sid + ":s", Harness: "omp", SessionID: sid, ParentSessionID: sid + "-p", Ts: now - 3000, Type: "session"},
			{Key: sid + ":u", Harness: "omp", SessionID: sid, Ts: now - 2000, Type: "usage", Model: "foo-model", Provider: "acme", Tokens: &event.Tokens{In: 1000, Out: 500}},
		}
	}
	a.ingestLocked(usage("hid-c1"))
	a.ingestLocked(usage("vis-c1"))
	a.ingestLocked([]event.Event{{Key: "p:s", Harness: "omp", SessionID: "hid-c1-p", Ts: now - 1000, Type: "session", Cwd: "/w/secretproj"}})
	a.lw.openrouter.Refresh()
	a.repriceUnpriced()

	a.mu.Lock()
	defer a.mu.Unlock()
	if a.costBySession["vis-c1"] == nil || len(a.usage.List("vis-c1")) != 1 {
		t.Fatal("the visible session was not re-priced")
	}
	if a.costBySession["hid-c1"] != nil || len(a.usage.List("hid-c1")) != 0 {
		t.Error("the hidden session has a cost again")
	}
	if by := jsonStr(a.statsNow()["by"]); !strings.Contains(by, `"total":1500`) || strings.Contains(by, `"total":3000`) {
		t.Errorf("the totals count the hidden session: %s", by)
	}
}

// R97-B3: a hidden session that was waiting for the user must not stay in the waiting room's list of resolved waits.
func TestHiddenSessionLeavesNoResolvedWait(t *testing.T) {
	a := startHidden(t, `{"projects":["secretproj"]}`)
	now := jsx.NowMs()
	a.ingestLocked([]event.Event{
		{Key: "c:s", Harness: "claude", SessionID: "hid-c1", ParentSessionID: "hid-p", Ts: now - 60000, Type: "session"},
		{Key: "c:m", Harness: "claude", SessionID: "hid-c1", Ts: now - 59000, Type: "message", Role: "user", Text: "hi"},
		{Key: "c:a", Harness: "claude", SessionID: "hid-c1", Ts: now - 58000, Type: "message", Role: "assistant", Text: "hello", StopReason: "end_turn"},
	})
	a.mu.Lock()
	a.tickOnce(false, 0)
	q := jsonStr(a.x.wait.Snapshot(a.store.List(), jsx.NowMs()))
	a.mu.Unlock()
	if !strings.Contains(q, "hid-c1") {
		t.Fatalf("the session is not waiting: %s", q)
	}
	a.ingestLocked([]event.Event{{Key: "p:s", Harness: "claude", SessionID: "hid-p", Ts: now - 50000, Type: "session", Cwd: "/w/secretproj"}})
	assertNoTrace(t, a, "hid-c1", "hid-p", "secretproj")
}

// R97-B4: the first scan is streamed file by file. With hidden.json in use, a session whose folder or parent is still
// unread must not be listed before it can be matched, and must arrive complete when it turns out to be visible.
func TestFirstScanHoldsSessionsNotYetMatched(t *testing.T) {
	a := startHidden(t, `{"projects":["secretproj"]}`)
	now := jsx.NowMs()
	child := func(id, parent, text string) []event.Event {
		return []event.Event{
			{Key: id + ":s", Harness: "claude", SessionID: id, ParentSessionID: parent, Ts: now - 60000, Type: "session"},
			{Key: id + ":m", Harness: "claude", SessionID: id, Ts: now - 59000, Type: "message", Role: "user", Text: text},
			{Key: id + ":t", Harness: "claude", SessionID: id, Ts: now - 58000, Type: "tool", CallID: id, Tool: &event.Tool{Name: "Bash", Summary: text}},
		}
	}
	a.mu.Lock()
	a.ready = false
	a.holdUnplaced()
	a.mu.Unlock()
	a.ingestLocked(child("hid-c1", "hid-p", "zzmarker"))
	inHidden := child("hid-c2", "hid-p", "zzmarker") // its own folder looks harmless, its parent is not read yet
	inHidden[0].Cwd = "/w/other"
	a.ingestLocked(inHidden)
	a.ingestLocked(child("vis-c1", "vis-p", "fine"))
	assertNoTrace(t, a, "zzmarker", "hid-c1", "hid-c2")
	a.ingestLocked([]event.Event{{Key: "vp:s", Harness: "claude", SessionID: "vis-p", Ts: now - 70000, Type: "session", Cwd: "/w/visible"}})
	a.mu.Lock()
	if a.store.Get("vis-p") == nil {
		t.Error("a session that can be matched waits too")
	}
	a.mu.Unlock()
	a.ingestLocked([]event.Event{{Key: "hp:s", Harness: "claude", SessionID: "hid-p", Ts: now - 70000, Type: "session", Cwd: "/w/secretproj"}})
	assertNoTrace(t, a, "zzmarker", "secretproj", "hid-c1", "hid-c2", "hid-p")
	a.mu.Lock()
	a.releaseUnplaced()
	a.ready = true
	s := a.store.Get("vis-c1")
	if s == nil || s.ParentID != "vis-p" || len(s.Activity) != 2 {
		t.Errorf("the visible child is incomplete: %+v", s)
	}
	a.mu.Unlock()
	assertNoTrace(t, a, "zzmarker", "secretproj", "hid-c1", "hid-c2", "hid-p")
}
