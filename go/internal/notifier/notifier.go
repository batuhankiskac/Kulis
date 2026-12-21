// Package notifier is the port of src/core/notifier.js: it turns "session finished" / attention transitions into
// toast notes and native OS notifications (osascript on macOS, notify-send on Linux, powershell.exe on Windows).
//
// Invariants (see the JS header): nothing is returned before MarkReady (keys seen before are still remembered);
// a finish fires at most once per (id, lastActivityAt) through a bounded LRU; native sends only for root sessions,
// at most MaxNative per WindowMs plus one batched item; subagent finishes are merged toasts; Alert shares the
// native cap. Never panics out of the package. Not safe for concurrent use (the app serialises calls).
package notifier

import (
	"math"
	"runtime"
	"strconv"
	"strings"

	"kulis/internal/jsx"
	"kulis/internal/planning"
)

// Note is one toast item, the exact JS object shape: {id,kind,title,body,level,native} for observe() items and
// {key,title,body,kind:'alert'} for Alert.
type Note = map[string]any

// Transition is one store status change. LastActivityAt and Ts use NaN for "absent" (JS undefined/null); the key
// stamp is the first present of LastActivityAt, Ts, else the observation time.
type Transition struct {
	ID, From, To, Kind, Tool, Label string
	IsRoot                          bool
	LastActivityAt                  float64
	MidTurn                         bool
	Ts                              float64
}

// Options mirror createNotifier's. Zero values take the JS defaults, except Notify: false disables native
// delivery (JS defaults to true; the CLI passes !noNotify). Platform uses the JS names (darwin|linux|win32);
// "" = this OS. Send replaces the platform sender (tests); it panicking is swallowed.
type Options struct {
	Now         func() float64
	Notify      bool
	Platform    string
	Send        func(title, body string)
	MaxNative   int     // default 3
	WindowMs    float64 // default 10000
	MaxSeen     int     // default 5000
	SubWindowMs float64 // default 5000
}

// GoosPlatform maps runtime.GOOS to the JS process.platform name.
func GoosPlatform() string {
	if runtime.GOOS == "windows" {
		return "win32"
	}
	return runtime.GOOS
}

type attn struct{ title, level string }

var attention = map[string]attn{
	"input":      {"Your turn", "success"},
	"permission": {"Waiting for approval", "warn"},
	"stalled":    {"Agent went quiet", "warn"},
}

// Notifier is createNotifier().
type Notifier struct {
	o             Options
	nativeEnabled bool
	sender        func(title, body string)
	seen          *lru
	ready         bool
	nativeTimes   []float64
	batchAt       float64
	subAt         float64
	subBacklog    []string
}

// New is createNotifier(opts).
func New(o Options) *Notifier {
	if o.Now == nil {
		o.Now = jsx.NowMs
	}
	if o.Platform == "" {
		o.Platform = GoosPlatform()
	}
	if o.MaxNative <= 0 {
		o.MaxNative = 3
	}
	if o.WindowMs <= 0 {
		o.WindowMs = 10000
	}
	if o.MaxSeen <= 0 {
		o.MaxSeen = 5000
	}
	if o.SubWindowMs <= 0 {
		o.SubWindowMs = 5000
	}
	platformSender := senderFor(o.Platform)
	n := &Notifier{o: o, nativeEnabled: o.Notify && platformSender != nil, seen: newLRU(), batchAt: math.Inf(-1), subAt: math.Inf(-1)}
	n.sender = o.Send
	if n.sender == nil {
		n.sender = platformSender
	}
	if n.sender == nil {
		n.sender = senderFor("darwin")
	}
	return n
}

func (n *Notifier) deliver(title, body string) (ok bool) {
	if !n.nativeEnabled {
		return false
	}
	defer func() {
		if recover() != nil {
			ok = false
		}
	}()
	n.sender(title, body)
	return true
}

// MarkReady ends the silent initial scan.
func (n *Notifier) MarkReady() { n.ready = true }

func (n *Notifier) pruneNative(t float64) {
	keep := n.nativeTimes[:0]
	for _, x := range n.nativeTimes {
		if t-x < n.o.WindowMs && x <= t { // x > t: the clock stepped back
			keep = append(keep, x)
		}
	}
	n.nativeTimes = keep
}

func (n *Notifier) remember(key string) {
	n.seen.set(key)
	for n.seen.size() > n.o.MaxSeen {
		n.seen.dropOldest()
	}
}

// Alert is the generic channel for non-session alerts: nil before MarkReady and for an already seen key.
func (n *Notifier) Alert(key, title, body string) (out Note) {
	defer func() {
		if recover() != nil {
			out = nil
		}
	}()
	if !n.ready || key == "" || n.seen.has(key) {
		return nil
	}
	n.remember(key)
	t := n.o.Now()
	n.pruneNative(t)
	if len(n.nativeTimes) < n.o.MaxNative {
		n.nativeTimes = append(n.nativeTimes, t)
		n.deliver(title, body)
	}
	return Note{"key": key, "title": title, "body": body, "kind": "alert"}
}

func present(v float64) bool { return !math.IsNaN(v) }

type overflowItem struct {
	item Note
	name string
}

// Observe turns transitions into notes (never nil; empty before MarkReady).
func (n *Notifier) Observe(transitions []Transition) []Note {
	out := []Note{}
	t := n.o.Now()
	n.pruneNative(t)
	if n.subAt > t {
		n.subAt = math.Inf(-1)
	}
	if n.batchAt > t {
		n.batchAt = math.Inf(-1)
	}
	var overflow []overflowItem
	var subs []string
	for _, tr := range transitions {
		isFinish := tr.To == "finished" && tr.From != "finished"
		a, isAttention := attention[tr.Kind]
		isAttention = isAttention && tr.To == "attention"
		if !isFinish && !isAttention {
			continue
		}
		stamp := t
		if present(tr.LastActivityAt) {
			stamp = tr.LastActivityAt
		} else if present(tr.Ts) {
			stamp = tr.Ts
		}
		// "Your turn" and "finished" describe the same moment: whichever comes first wins.
		key := tr.ID + ":" + planning.JSNumber(stamp)
		if isAttention && tr.Kind != "input" {
			key = tr.ID + ":" + tr.Kind + ":" + planning.JSNumber(stamp)
		}
		if n.seen.has(key) {
			n.seen.set(key) // refresh recency
			continue
		}
		n.remember(key)
		if !n.ready {
			continue
		}
		label := tr.Label
		if label == "" {
			label = tr.ID
		}
		name := clip(label, 80)
		if !tr.IsRoot {
			if isFinish {
				subs = append(subs, name)
			}
			continue
		}
		item := Note{"id": tr.ID, "native": false}
		if isAttention {
			item["kind"] = tr.Kind
			item["title"] = a.title
			item["level"] = a.level
			if tr.Kind == "permission" && tr.Tool != "" {
				item["body"] = clip(name+" - "+tr.Tool, 120)
			} else {
				item["body"] = name
			}
		} else {
			item["kind"] = "finished"
			item["body"] = name
			if tr.MidTurn {
				item["title"], item["level"] = "Agent stopped mid-turn", "warn"
			} else {
				item["title"], item["level"] = "Agent finished", "success"
			}
		}
		if len(n.nativeTimes) < n.o.MaxNative {
			n.nativeTimes = append(n.nativeTimes, t)
			item["native"] = n.deliver(item["title"].(string), item["body"].(string))
		} else {
			overflow = append(overflow, overflowItem{item, name})
			continue
		}
		out = append(out, item)
	}
	// Subagents: never native, and never one toast each.
	if len(subs) > 0 || (len(n.subBacklog) > 0 && t-n.subAt >= n.o.SubWindowMs) {
		n.subBacklog = append(n.subBacklog, subs...)
		if t-n.subAt >= n.o.SubWindowMs {
			n.subAt = t
			c := len(n.subBacklog)
			title := "Subagent finished"
			if c != 1 {
				title = strconv.Itoa(c) + " subagents finished"
			}
			out = append(out, Note{"id": "subs:" + planning.JSNumber(t), "kind": "finished", "title": title, "body": clip(strings.Join(n.subBacklog, ", "), 160), "level": "info", "native": false})
			n.subBacklog = nil
		} else if len(n.subBacklog) > 50 {
			n.subBacklog = append([]string(nil), n.subBacklog[len(n.subBacklog)-50:]...)
		}
	}
	if len(overflow) > 0 {
		if t-n.batchAt >= n.o.WindowMs {
			n.batchAt = t
			c := len(overflow)
			allFinished := true
			names := make([]string, c)
			for i, o := range overflow {
				names[i] = o.name
				if o.item["kind"] != "finished" {
					allFinished = false
				}
			}
			var title string
			switch {
			case allFinished && c == 1:
				title = "1 agent finished"
			case allFinished:
				title = strconv.Itoa(c) + " agents finished"
			case c == 1:
				title = "1 agent needs you"
			default:
				title = strconv.Itoa(c) + " agents need you"
			}
			body := clip(strings.Join(names, ", "), 160)
			out = append(out, Note{"id": "batch:" + planning.JSNumber(t) + ":" + overflow[0].item["id"].(string), "kind": "batch", "title": title, "body": body, "level": "info", "native": n.deliver(title, body)})
		} else {
			for _, o := range overflow {
				out = append(out, o.item) // batch already sent: toast-only
			}
		}
	}
	return out
}

// lru is an insertion-ordered key set (recency = order) with O(1) operations.
type lru struct {
	idx   map[string]int // key -> position in keys
	keys  []string       // "" = deleted slot
	head  int
	count int
}

func newLRU() *lru { return &lru{idx: map[string]int{}} }

func (l *lru) has(k string) bool { _, ok := l.idx[k]; return ok }
func (l *lru) size() int         { return l.count }

func (l *lru) set(k string) {
	if i, ok := l.idx[k]; ok {
		l.keys[i] = ""
		l.count--
	}
	l.idx[k] = len(l.keys)
	l.keys = append(l.keys, k)
	l.count++
	l.compact()
}

func (l *lru) dropOldest() {
	for l.head < len(l.keys) {
		k := l.keys[l.head]
		l.head++
		if k != "" {
			delete(l.idx, k)
			l.count--
			break
		}
	}
	l.compact()
}

// compact drops dead slots once they outnumber live keys, so memory stays O(count).
func (l *lru) compact() {
	if len(l.keys) < 64 || len(l.keys) < 2*l.count {
		return
	}
	nk := make([]string, 0, l.count)
	for _, k := range l.keys[l.head:] {
		if k != "" {
			l.idx[k] = len(nk)
			nk = append(nk, k)
		}
	}
	l.keys, l.head = nk, 0
}
