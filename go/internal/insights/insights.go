// Package insights is the port of src/core/insights.js: cross-session signals derived from the normalized event
// stream: same-file edit conflicts, stuck-loop detection and a 24 h replay ring for the Stage scrubber.
//
// Invariants (same as the JS module):
//   - Fed by app ingest with every event AFTER store.apply; Observe never panics and is O(1) amortized (bounded maps,
//     lazy pruning keyed on event ts, never on wall clock). No I/O, no timers.
//   - All time comes from event ts (so the initial transcript scan rebuilds the ring) except the query defaults
//     (NaN "at"), which use the injected Now().
//   - Memory bounds: 8 edit entries per path (5000 paths), 500 conflict pairs, 2000 session states, replay ring of
//     at most 24 h behind the newest ts and 20000 frames.
//   - Conflicts need two DIFFERENT session ids (a session never conflicts with itself).
//   - Stuck detection uses tool.sig / tool_error sig fingerprints. A long run of DISTINCT calls is never stuck: every
//     new distinct sig counts as progress, as does every edit and every user message.
//   - Replay builds fresh values on every call; the ring is never exposed.
//   - Files() returns RAW absolute paths and EditsOf() raw-path edit entries: callers must shorten paths before
//     anything reaches a payload.
//   - Alert(key, title, body) is the notifier hook; it returns false when the notifier withheld the alert (JS null:
//     not ready yet), which does not use the key up. This package keeps its own once-per-key bookkeeping.
//
// Side effects: none besides calling the injected Alert.
package insights

import (
	"math"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"unicode/utf16"

	"kulis/internal/event"
	"kulis/internal/jsx"
)

// Stuck thresholds (JS STUCK).
const (
	StuckSameSig  = 4
	StuckSameErr  = 3
	StuckBurnMs   = 20 * 60000
	StuckMinCalls = 15
)

// ConflictWindowMs is CONFLICT_WINDOW_MS.
const ConflictWindowMs = 10 * 60000

const (
	dayMs            = 24 * 3600000
	bucketMs         = 5000
	maxFrames        = 20000
	maxPaths         = 5000
	perPath          = 8
	maxPairs         = 500
	maxSessions      = 2000
	maxSigs          = 128
	burnGapMs        = 5 * 60000
	maxSnapshots     = 2000
	maxAlertKeys     = 2000
	maxSkewMs        = 6 * 3600e3
	alertMaxAgeMs    = 15 * 60000
	staleMs          = 30 * 60000
	filesPerSession  = 100
	droppedTrackMax  = 2000
	seenPerFile      = 8
	lastToolMaxUnits = 60
)

var (
	reEdit  = regexp.MustCompile(`(^|_)(edit|write|multiedit|notebookedit|apply_patch|str_replace\w*|create)`)
	reShell = regexp.MustCompile(`(bash|shell|exec|command|terminal|run)`)
	reRead  = regexp.MustCompile(`(read|grep|glob|find|search|ls|list|cat|view|open)`)
	reWeb   = regexp.MustCompile(`(web|fetch|http|browse|url)`)
	reAgent = regexp.MustCompile(`(task|agent|spawn|subagent|delegate)`)
)

// ToolCategory is the coarse tool category used by the Stage (read/edit/shell/web/agent/other).
func ToolCategory(name string) string {
	n := strings.ToLower(name)
	switch {
	case reEdit.MatchString(n):
		return "edit"
	case reShell.MatchString(n):
		return "shell"
	case reRead.MatchString(n) && !strings.Contains(n, "web"):
		return "read"
	case reWeb.MatchString(n):
		return "web"
	case reAgent.MatchString(n):
		return "agent"
	}
	return "other"
}

func fin(n float64) bool { return !math.IsNaN(n) && !math.IsInf(n, 0) }

// jsNum is String(n) (Number.prototype.toString) for the millisecond values that appear in alert keys.
func jsNum(f float64) string {
	switch {
	case math.IsNaN(f):
		return "NaN"
	case math.IsInf(f, 1):
		return "Infinity"
	case math.IsInf(f, -1):
		return "-Infinity"
	case f == 0:
		return "0"
	}
	if a := math.Abs(f); a >= 1e21 || a < 1e-6 {
		mant, exp, _ := strings.Cut(strconv.FormatFloat(f, 'e', -1, 64), "e")
		sign := exp[:1]
		exp = strings.TrimLeft(exp[1:], "0")
		return mant + "e" + sign + exp
	}
	return strconv.FormatFloat(f, 'f', -1, 64)
}

// pathTag is a short non-reversible FNV-1a tag over the UTF-16 code units: alert keys reach SSE clients, so they
// must not carry raw absolute paths.
func pathTag(p string) string {
	h := uint32(0x811c9dc5)
	for _, u := range utf16.Encode([]rune(p)) {
		h ^= uint32(u)
		h *= 0x01000193
	}
	return strconv.FormatUint(uint64(h), 16)
}

// Options configures New. Zero fields take the JS defaults.
type Options struct {
	Now     func() float64                     // default: wall clock (epoch ms)
	Alert   func(key, title, body string) bool // true = delivered; false = withheld (JS null). Default: withheld.
	Shorten func(p string) string              // default: identity
	Label   func(sid string) string            // default: identity
}

// Meta is the optional session context of Observe ({harness, parentId} in JS).
type Meta struct {
	Harness  string
	ParentID string
}

type frameKey struct{ sid, kind, peer string }

type frame struct {
	ts                      float64
	sid, harness, kind, cat string
	peer, path              string
	hasPeer, hasPath        bool
	seq                     uint64
}

func (f *frame) key() frameKey {
	k := frameKey{sid: f.sid, kind: f.kind}
	if f.kind == "conflict" {
		k.peer = f.peer
		if !f.hasPeer {
			k.peer = "undefined"
		}
	}
	return k
}

func (f *frame) catPeer() string {
	if f.hasPeer {
		return f.cat + "|" + f.peer
	}
	return f.cat + "|undefined"
}

type flag struct {
	reason string
	since  float64
}

type episode struct {
	reason string
	since  float64
	until  float64
	tool   *string
}

type fileTally struct {
	n       int
	firstTs float64
	lastTs  float64
	seen    []float64
}

type sessState struct {
	harness     string
	parent      string
	minTs       float64
	spawnFrame  *frame
	spawnKind   string
	lastSig     string
	hasLastSig  bool
	run         int
	runSince    float64
	lastErr     string
	hasLastErr  bool
	errRun      int
	errSince    float64
	sigs        []string
	calls       int
	hasBurn     bool
	burnSince   float64
	lastUsageTs float64
	progressTs  float64
	rep, err    *flag
	burn        *flag
	alertedKey  string
	lastTs      float64
	files       *lmap[string, *fileTally]
	filesDrop   int
	droppedSet  map[string]struct{}
	lastTool    *string
	ep          *episode
	eps         int
}

type editEntry struct {
	sid string
	ts  float64
}

type pair struct {
	a, b, path string
	lastTs     float64
	alertAt    float64
}

// Insights holds the bounded state. Not safe for concurrent use (the app serializes ingest and queries).
type Insights struct {
	now     func() float64
	alert   func(key, title, body string) bool
	shorten func(string) string
	label   func(string) string

	paths      lmap[string, []editEntry]
	pairs      lmap[string, *pair]
	alerted    lmap[string, struct{}]
	sess       lmap[string, *sessState]
	ring       map[float64]map[frameKey]*frame
	frameCount int
	maxTs      float64
	lastEvict  float64
	seq        uint64
}

// New is createInsights.
func New(o Options) *Insights {
	in := &Insights{now: o.Now, alert: o.Alert, shorten: o.Shorten, label: o.Label, ring: map[float64]map[frameKey]*frame{}}
	if in.now == nil {
		in.now = jsx.NowMs
	}
	if in.shorten == nil {
		in.shorten = func(p string) string { return p }
	}
	if in.label == nil {
		in.label = func(s string) string { return s }
	}
	return in
}

func (in *Insights) clock() (t float64) {
	defer func() {
		if recover() != nil {
			t = jsx.NowMs()
		}
	}()
	return in.now()
}

func (in *Insights) short(p string) (s string) {
	defer func() {
		if recover() != nil {
			s = p
		}
	}()
	return in.shorten(p)
}

func (in *Insights) lbl(sid string) (s string) {
	defer func() {
		if recover() != nil {
			s = sid
		}
	}()
	return in.label(sid)
}

// safeAlert reports whether the alert went out. A withheld alert does not use the key up.
func (in *Insights) safeAlert(key, title, body string) (sent bool) {
	if _, ok := in.alerted.get(key); ok {
		return false
	}
	if in.alert == nil {
		return false
	}
	ok := func() (r bool) {
		defer func() {
			if recover() != nil {
				r = false // a failing notifier must never break ingestion
			}
		}()
		return in.alert(key, title, body)
	}()
	if !ok {
		return false
	}
	in.alerted.set(key, struct{}{})
	if in.alerted.len() > maxAlertKeys {
		in.alerted.dropOldest()
	}
	return true
}

// ---------------------------------------------------------------- replay ring

func (in *Insights) evictOld() {
	floor := math.Floor((math.Min(in.maxTs, in.clock()) - dayMs) / bucketMs)
	for b, m := range in.ring {
		if b < floor {
			in.frameCount -= len(m)
			delete(in.ring, b)
		}
	}
	if in.frameCount > maxFrames {
		keys := make([]float64, 0, len(in.ring))
		for b := range in.ring {
			keys = append(keys, b)
		}
		sort.Float64s(keys)
		for _, b := range keys {
			if float64(in.frameCount) <= maxFrames*0.9 {
				break
			}
			in.frameCount -= len(in.ring[b])
			delete(in.ring, b)
		}
	}
}

// addFrame inserts/merges one frame; returns the stored frame (or nil when too old). Order-independent merge.
func (in *Insights) addFrame(f *frame) *frame {
	if f.ts < math.Min(in.maxTs, in.clock())-dayMs {
		return nil // a skewed-ahead maxTs must not shorten the ring
	}
	b := math.Floor(f.ts / bucketMs)
	m := in.ring[b]
	if m == nil {
		m = map[frameKey]*frame{}
		in.ring[b] = m
	}
	k := f.key()
	cur := m[k]
	if cur == nil {
		in.seq++
		f.seq = in.seq
		m[k] = f
		in.frameCount++
		if in.frameCount > maxFrames {
			in.evictOld()
		}
		return f
	}
	// Deterministic regardless of arrival order: the later ts wins, ties broken by the cat/peer text.
	if f.ts > cur.ts || (f.ts == cur.ts && f.catPeer() > cur.catPeer()) {
		cur.ts = f.ts
		cur.cat = f.cat
		if f.hasPeer {
			cur.peer, cur.hasPeer = f.peer, true
		}
		if f.hasPath {
			cur.path, cur.hasPath = f.path, true
		}
	}
	return cur
}

func (in *Insights) removeFrame(f *frame) {
	b := math.Floor(f.ts / bucketMs)
	m := in.ring[b]
	if m == nil {
		return
	}
	for k, v := range m {
		if v == f {
			delete(m, k)
			in.frameCount--
			break
		}
	}
	if len(m) == 0 {
		delete(in.ring, b)
	}
}

// ---------------------------------------------------------------- per-session state

func (in *Insights) stateOf(sid string) *sessState {
	if st, ok := in.sess.get(sid); ok {
		in.sess.toBack(sid) // recency order decides between sessions with equal times
		return st
	}
	st := &sessState{minTs: math.Inf(1), spawnKind: "spawn"}
	in.sess.set(sid, st)
	if in.sess.len() > maxSessions {
		// The least recently active one by its events: the first scan reads the newest files first.
		drop, oldest := "", math.Inf(1)
		in.sess.each(func(id string, s *sessState) bool {
			if s != st && s.lastTs < oldest {
				drop, oldest = id, s.lastTs
			}
			return true
		})
		in.sess.del(drop)
	}
	return st
}

func clearStuck(st *sessState) {
	st.hasLastSig, st.lastSig = false, ""
	st.run = 0
	st.hasLastErr, st.lastErr = false, ""
	st.errRun = 0
	st.rep, st.err, st.burn = nil, nil, nil
}

func progress(st *sessState, ts float64) {
	if ts > st.progressTs {
		st.progressTs = ts
	}
	st.calls = 0
	st.burn = nil
}

func evalBurn(st *sessState, ts float64) {
	if !st.hasBurn || ts-st.lastUsageTs > burnGapMs {
		return
	}
	base := math.Max(st.burnSince, st.progressTs)
	if ts-base >= StuckBurnMs && st.calls >= StuckMinCalls && st.burn == nil {
		st.burn = &flag{reason: "burn", since: base}
	}
}

// raise returns false when the alert was withheld (old activity): the caller may raise it again later.
func (in *Insights) raise(sid string, info *flag, ts float64) bool {
	if in.clock()-ts > alertMaxAgeMs {
		return false
	}
	key := "stuck:" + sid + ":" + info.reason + ":" + jsNum(info.since)
	why := "burning tokens without edits or new tool calls"
	switch info.reason {
	case "repeat":
		why = "repeating the same tool call"
	case "error":
		why = "hitting the same error"
	}
	return in.safeAlert(key, "Agent may be stuck", in.lbl(sid)+" is "+why+".")
}

func current(st *sessState) *flag {
	switch {
	case st.rep != nil:
		return st.rep
	case st.err != nil:
		return st.err
	}
	return st.burn
}

// ---------------------------------------------------------------- conflicts

// The caps on paths and pairs drop the oldest by their edits: the first scan reads the newest files first, so dropping
// the first observed ones would lose the conflicts and edits of the last minutes to old sessions that are read later.

// trimPaths drops the paths whose last edit is the oldest, 1/16 of the cap at once, so that the sort is rare. file is the
// path that is being added, edited at ts.
func (in *Insights) trimPaths(file string, ts float64) {
	type last struct {
		file string
		ts   float64
	}
	all := make([]last, 0, in.paths.len())
	in.paths.each(func(f string, list []editEntry) bool {
		l := last{f, math.Inf(-1)}
		if f == file {
			l.ts = ts
		}
		for _, e := range list {
			l.ts = math.Max(l.ts, e.ts)
		}
		all = append(all, l)
		return true
	})
	sort.SliceStable(all, func(i, j int) bool { return all[i].ts < all[j].ts })
	for _, l := range all[:min(len(all), max(len(all)-maxPaths, maxPaths/16))] {
		in.paths.del(l.file)
	}
}

func (in *Insights) dropOldestPair() {
	drop, oldest := "", math.Inf(1)
	in.pairs.each(func(k string, c *pair) bool {
		if c.lastTs < oldest {
			drop, oldest = k, c.lastTs
		}
		return true
	})
	in.pairs.del(drop)
}

func (in *Insights) noteEdit(sid, harness, file string, ts float64) {
	list, ok := in.paths.get(file)
	if ok {
		in.paths.toBack(file) // recency order decides between paths with equal times
	} else {
		in.paths.set(file, nil)
		if in.paths.len() > maxPaths {
			in.trimPaths(file, ts)
		}
	}
	for _, e := range list {
		if e.sid == sid || math.Abs(ts-e.ts) > ConflictWindowMs {
			continue
		}
		a, b := sid, e.sid
		if !(sid < e.sid) {
			a, b = e.sid, sid
		}
		pk := a + "|" + b + "|" + file
		cur, has := in.pairs.get(pk)
		alertAt, hasAlert := 0.0, false
		// An old (replayed) conflict raises no alert and does not start the alert window either.
		fresh := in.clock()-ts <= alertMaxAgeMs
		if has {
			if ts > cur.lastTs {
				cur.lastTs = ts
			}
			if fresh && ts-cur.alertAt >= ConflictWindowMs {
				cur.alertAt = ts
				alertAt, hasAlert = ts, true
			}
			in.pairs.toBack(pk) // recency order decides between pairs with equal times
		} else {
			at := math.Inf(-1)
			if fresh {
				at = ts
				alertAt, hasAlert = ts, true
			}
			in.pairs.set(pk, &pair{a: a, b: b, path: file, lastTs: math.Max(ts, e.ts), alertAt: at})
			if in.pairs.len() > maxPairs {
				in.dropOldestPair()
			}
		}
		if hasAlert && !in.safeAlert("conflict:"+a+"|"+b+"|"+pathTag(file)+":"+jsNum(alertAt), "Edit conflict",
			in.lbl(a)+" and "+in.lbl(b)+" both edited "+in.short(file)) {
			if p, ok := in.pairs.get(pk); ok && p.alertAt == alertAt {
				p.alertAt = math.Inf(-1) // withheld: the window has not started
			}
		}
		in.addFrame(&frame{ts: ts, sid: sid, harness: harness, kind: "conflict", cat: "conflict", peer: e.sid, hasPeer: true, path: file, hasPath: true})
	}
	// Keep every edit (not just the latest per session): an out-of-order older edit of the other session must still
	// be comparable with an earlier edit of this one. Bounded to perPath entries.
	dup := false
	for _, e := range list {
		if e.sid == sid && e.ts == ts {
			dup = true
			break
		}
	}
	if !dup {
		list = append(list, editEntry{sid: sid, ts: ts})
	}
	if len(list) > perPath {
		// Evict the oldest entry of the session holding the most entries so one noisy session cannot push out a peer.
		order := make([]string, 0, len(list))
		counts := make(map[string]int, len(list))
		for _, e := range list {
			if counts[e.sid] == 0 {
				order = append(order, e.sid)
			}
			counts[e.sid]++
		}
		top := ""
		for i, k := range order {
			if i == 0 || counts[k] > counts[top] {
				top = k
			}
		}
		oi := -1
		for i, e := range list {
			if e.sid == top && (oi < 0 || e.ts < list[oi].ts) {
				oi = i
			}
		}
		list = append(list[:oi], list[oi+1:]...)
	}
	if _, ok := in.paths.get(file); ok {
		in.paths.set(file, list)
	}
}

// tallyFile is the per-session edit tally for the drawer summary.
func tallyFile(st *sessState, file string, ts float64) {
	if st.files == nil {
		st.files = &lmap[string, *fileTally]{}
	}
	e, ok := st.files.get(file)
	if ok {
		for _, s := range e.seen {
			if s == ts {
				return
			}
		}
		st.files.toBack(file) // LRU: most recently edited last
	} else {
		e = &fileTally{firstTs: ts, lastTs: ts}
		// A previously dropped path that comes back is no longer dropped (counted once per distinct path).
		if st.droppedSet != nil {
			if _, was := st.droppedSet[file]; was {
				delete(st.droppedSet, file)
				st.filesDrop--
			}
		}
		st.files.set(file, e)
	}
	e.n++
	e.seen = append(e.seen, ts)
	if len(e.seen) > seenPerFile {
		e.seen = append(e.seen[:0], e.seen[1:]...)
	}
	if ts > e.lastTs {
		e.lastTs = ts
	}
	if ts < e.firstTs {
		e.firstTs = ts
	}
	if st.files.len() > filesPerSession {
		gone, _ := st.files.dropOldest()
		st.filesDrop++
		// Remember dropped paths (bounded) so a re-edit does not count them twice; past the cap the count is approximate.
		if st.droppedSet == nil {
			st.droppedSet = map[string]struct{}{}
		}
		if len(st.droppedSet) < droppedTrackMax {
			st.droppedSet[gone] = struct{}{}
		}
	}
}

func (st *sessState) hasSig(sig string) bool {
	for _, s := range st.sigs {
		if s == sig {
			return true
		}
	}
	return false
}

// Forget drops every trace of one session: edits, conflict pairs, replay frames and state. Used when a session turns
// out to belong to a hidden project after its first events were already observed. Never panics.
func (in *Insights) Forget(sid string) {
	defer func() { _ = recover() }()
	in.sess.del(sid)
	var emptied []string
	in.paths.each(func(file string, list []editEntry) bool {
		var kept []editEntry
		for _, e := range list {
			if e.sid != sid {
				kept = append(kept, e)
			}
		}
		if len(kept) == 0 {
			emptied = append(emptied, file)
		} else if len(kept) != len(list) {
			in.paths.set(file, kept)
		}
		return true
	})
	for _, file := range emptied {
		in.paths.del(file)
	}
	var gone []string
	in.pairs.each(func(k string, c *pair) bool {
		if c.a == sid || c.b == sid {
			gone = append(gone, k)
		}
		return true
	})
	for _, k := range gone {
		in.pairs.del(k)
	}
	for b, m := range in.ring {
		for k, f := range m {
			if f.sid == sid || f.peer == sid {
				delete(m, k)
				in.frameCount--
			}
		}
		if len(m) == 0 {
			delete(in.ring, b)
		}
	}
}

// ---------------------------------------------------------------- observe

// NoteParent records a parent the store found without an event of the child (spawn adoption). Transcripts arrive file by
// file, so the child is often complete before the spawning session is read and no later event would carry the link; a
// better match read later moves it.
func (in *Insights) NoteParent(sid, parent string) {
	st, ok := in.sess.get(sid)
	if !ok || parent == "" || st.parent == parent || !fin(st.minTs) || (st.parent != "" && st.spawnKind != "handoff") {
		return
	}
	st.parent, st.spawnKind = parent, "handoff"
	if st.spawnFrame != nil {
		in.removeFrame(st.spawnFrame)
	}
	st.spawnFrame = in.addFrame(&frame{ts: st.minTs, sid: sid, harness: st.harness, kind: st.spawnKind, cat: st.spawnKind, peer: parent, hasPeer: true})
}

// Observe feeds one event (with the optional store session context). Never panics.
func (in *Insights) Observe(ev *event.Event, meta *Meta) {
	defer func() { _ = recover() }() // observe must never throw into ingest
	if ev == nil || ev.SessionID == "" || ev.SessionID == "@omp-db" || !fin(ev.Ts) {
		return
	}
	sid := ev.SessionID
	// Same skew cap as the store: one far-future ts would otherwise pin maxTs, evict the replay ring and reject
	// every later real frame, and keep its session "fresh" forever.
	ts := math.Min(ev.Ts, in.clock()+maxSkewMs)
	typ := ev.Type
	if typ == "limits" {
		return
	}
	st := in.stateOf(sid)
	harness := ev.Harness
	if harness == "" && meta != nil {
		harness = meta.Harness
	}
	if harness == "" {
		harness = st.harness
	}
	st.harness = harness
	if ts > st.lastTs {
		st.lastTs = ts
	}
	if ts > in.maxTs {
		in.maxTs = ts
		if in.maxTs-in.lastEvict >= 60000 || in.frameCount > maxFrames {
			in.lastEvict = in.maxTs
			in.evictOld()
		}
	}

	// Parent link -> one spawn/handoff frame per session, kept at the session's earliest timestamp.
	parent := ev.ParentSessionID
	if parent == "" && meta != nil {
		parent = meta.ParentID
	}
	if parent != "" && st.parent == "" {
		st.parent = parent
		if ev.ParentSessionID != "" && !ev.InferredParent {
			st.spawnKind = "spawn"
		} else {
			st.spawnKind = "handoff"
		}
	}
	if ts < st.minTs {
		st.minTs = ts
	}
	if st.parent != "" && (st.spawnFrame == nil || st.minTs < st.spawnFrame.ts) {
		if st.spawnFrame != nil {
			in.removeFrame(st.spawnFrame)
		}
		st.spawnFrame = in.addFrame(&frame{ts: st.minTs, sid: sid, harness: harness, kind: st.spawnKind, cat: st.spawnKind, peer: st.parent, hasPeer: true})
	}

	switch {
	case typ == "tool" && ev.Tool != nil:
		sig := ev.Tool.Sig
		in.addFrame(&frame{ts: ts, sid: sid, harness: harness, kind: "tool", cat: ToolCategory(ev.Tool.Name)})
		if ev.Tool.Name != "" {
			t := jsx.Head(ev.Tool.Name, lastToolMaxUnits)
			st.lastTool = &t
		}
		nFiles := 0
		for _, f := range ev.Tool.Files {
			if f != "" {
				nFiles++
			}
		}
		if len(ev.Tool.Files) > 0 {
			if nFiles > 0 {
				for _, f := range ev.Tool.Files {
					if f != "" {
						in.noteEdit(sid, harness, f, ts)
						tallyFile(st, f, ts)
					}
				}
			}
			st.hasLastSig, st.lastSig = false, ""
			st.run = 0
			st.hasLastErr, st.lastErr = false, ""
			st.errRun = 0
			st.rep, st.err = nil, nil
			progress(st, ts)
		} else if sig != "" {
			st.calls++
			if st.hasLastSig && sig == st.lastSig {
				st.run++
			} else {
				st.lastSig, st.hasLastSig = sig, true
				st.run = 1
				st.runSince = ts
				st.rep = nil
			}
			if !st.hasSig(sig) {
				st.sigs = append(st.sigs, sig)
				if len(st.sigs) > maxSigs {
					st.sigs = append(st.sigs[:0], st.sigs[1:]...)
				}
				st.hasLastErr, st.lastErr = false, "" // a new approach: the old error streak is over
				st.errRun = 0
				st.err = nil
				progress(st, ts)
				st.calls = 1 // this call is the first of the new progress epoch
			}
			if st.run >= StuckSameSig && st.rep == nil {
				st.rep = &flag{reason: "repeat", since: st.runSince}
			}
		} else {
			st.calls++
		}
		evalBurn(st, ts)
	case typ == "tool_error" && ev.Sig != "":
		if st.hasLastErr && ev.Sig == st.lastErr {
			st.errRun++
		} else {
			st.lastErr, st.hasLastErr = ev.Sig, true
			st.errRun = 1
			st.errSince = ts
			st.err = nil
		}
		if st.errRun >= StuckSameErr && st.err == nil {
			st.err = &flag{reason: "error", since: st.errSince}
		}
	case typ == "usage":
		if !st.hasBurn || ts-st.lastUsageTs > burnGapMs {
			st.hasBurn, st.burnSince = true, ts
			st.calls = 0
			st.burn = nil
		}
		if ts > st.lastUsageTs {
			st.lastUsageTs = ts
		}
		in.addFrame(&frame{ts: ts, sid: sid, harness: harness, kind: "state", cat: "think"})
		evalBurn(st, ts)
	case typ == "message":
		cat := "think"
		if ev.Role == "user" {
			clearStuck(st)
			progress(st, ts)
			cat = "user"
		}
		in.addFrame(&frame{ts: ts, sid: sid, harness: harness, kind: "state", cat: cat})
	case typ == "end" || typ == "exit":
		clearStuck(st)
		st.hasBurn, st.burnSince = false, 0
		st.calls = 0
		in.addFrame(&frame{ts: ts, sid: sid, harness: harness, kind: "state", cat: "idle"})
	}

	if cur := current(st); cur != nil {
		if st.ep == nil || st.ep.reason != cur.reason || st.ep.since != cur.since {
			var tool *string
			if cur.reason != "burn" && st.lastTool != nil {
				t := *st.lastTool
				tool = &t
			}
			st.ep = &episode{reason: cur.reason, since: cur.since, until: ts, tool: tool}
			st.eps++
		} else if ts > st.ep.until {
			st.ep.until = ts
		}
		key := cur.reason + ":" + jsNum(cur.since)
		if st.alertedKey != key && in.raise(sid, cur, ts) {
			st.alertedKey = key
		}
	}
}

// ---------------------------------------------------------------- queries

// Conflict is one active conflict pair with its RAW path (RawConflicts).
type Conflict struct {
	A, B   string
	Path   string
	LastTs float64
}

func (in *Insights) at(at float64) float64 {
	if math.IsNaN(at) {
		return in.clock()
	}
	return at
}

func (in *Insights) active(at float64) []*pair {
	at = in.at(at)
	var out []*pair
	in.pairs.each(func(_ string, c *pair) bool {
		if c.lastTs >= at-ConflictWindowMs {
			out = append(out, c)
		}
		return true
	})
	sort.SliceStable(out, func(i, j int) bool { return out[i].lastTs > out[j].lastTs })
	return out
}

// Conflicts is conflicts(at): active pairs [{a, b, path (shortened), lastTs}], newest first. at NaN = Now().
func (in *Insights) Conflicts(at float64) []any {
	out := []any{}
	for _, c := range in.active(at) {
		out = append(out, map[string]any{"a": c.a, "b": c.b, "path": in.short(c.path), "lastTs": c.lastTs})
	}
	return out
}

// RawConflicts is rawConflicts(at): active pairs with RAW paths (never shortened), newest first; callers must
// shorten before sending. at NaN = Now().
func (in *Insights) RawConflicts(at float64) []Conflict {
	out := []Conflict{}
	for _, c := range in.active(at) {
		out = append(out, Conflict{A: c.a, B: c.b, Path: c.path, LastTs: c.lastTs})
	}
	return out
}

// BySession is bySession(sid, at): [{peer, path (shortened), lastTs}], newest first. at NaN = Now().
func (in *Insights) BySession(sid string, at float64) []any {
	out := []any{}
	for _, c := range in.active(at) {
		switch sid {
		case c.a:
			out = append(out, map[string]any{"peer": c.b, "path": in.short(c.path), "lastTs": c.lastTs})
		case c.b:
			out = append(out, map[string]any{"peer": c.a, "path": in.short(c.path), "lastTs": c.lastTs})
		}
	}
	return out
}

// Peers is the peer ids of BySession (no path shortening), for the ingest "touched" set.
func (in *Insights) Peers(sid string, at float64) []string {
	var out []string
	for _, c := range in.active(at) {
		switch sid {
		case c.a:
			out = append(out, c.b)
		case c.b:
			out = append(out, c.a)
		}
	}
	return out
}

// StuckState is the stuck(sid) result {reason, since}.
type StuckState struct {
	Reason string  `json:"reason"`
	Since  float64 `json:"since"`
}

// View is the JSON object {reason, since}.
func (s *StuckState) View() map[string]any {
	return map[string]any{"reason": s.Reason, "since": s.Since}
}

// Stuck is stuck(sid, at): nil when not stuck (or silent for 30 min by the clock). at NaN = Now().
func (in *Insights) Stuck(sid string, at float64) *StuckState {
	st, ok := in.sess.get(sid)
	if !ok {
		return nil
	}
	if in.at(at)-st.lastTs > staleMs {
		return nil // dead/killed session without an 'end' event
	}
	c := current(st)
	if c == nil {
		return nil
	}
	return &StuckState{Reason: c.reason, Since: c.since}
}

// LastStuck is lastStuck(sid, at): the newest stuck episode (also after it cleared) as
// {reason, since, until, tool (string|nil), active, episodes}, or nil. at NaN = Now().
func (in *Insights) LastStuck(sid string, at float64) map[string]any {
	st, ok := in.sess.get(sid)
	if !ok || st.ep == nil {
		return nil
	}
	cur := in.Stuck(sid, at)
	active := cur != nil && cur.Reason == st.ep.reason && cur.Since == st.ep.since
	var tool any
	if st.ep.tool != nil {
		tool = *st.ep.tool
	}
	return map[string]any{"reason": st.ep.reason, "since": st.ep.since, "until": st.ep.until, "tool": tool, "active": active, "episodes": st.eps}
}

// FileEdit is one edited file of a session (RAW absolute path).
type FileEdit struct {
	Path    string  `json:"path"`
	Edits   int     `json:"edits"`
	FirstTs float64 `json:"firstTs"`
	LastTs  float64 `json:"lastTs"`
}

// FileList is files(sid): edited files, most edits first, plus the number of dropped paths.
type FileList struct {
	Files   []FileEdit `json:"files"`
	Dropped int        `json:"dropped"`
}

// Files is files(sid). Paths are RAW: callers must shorten them before anything reaches a payload.
func (in *Insights) Files(sid string) FileList {
	st, ok := in.sess.get(sid)
	if !ok {
		return FileList{Files: []FileEdit{}}
	}
	if st.files == nil {
		return FileList{Files: []FileEdit{}, Dropped: st.filesDrop}
	}
	out := make([]FileEdit, 0, st.files.len())
	st.files.each(func(p string, e *fileTally) bool {
		out = append(out, FileEdit{Path: p, Edits: e.n, FirstTs: e.firstTs, LastTs: e.lastTs})
		return true
	})
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].Edits != out[j].Edits {
			return out[i].Edits > out[j].Edits
		}
		return out[i].LastTs > out[j].LastTs
	})
	return FileList{Files: out, Dropped: st.filesDrop}
}

// Edit is one recorded edit of a path.
type Edit struct {
	Sid string  `json:"sid"`
	Ts  float64 `json:"ts"`
}

// EditsOf is editsOf(path): fresh copies of the recorded edits of one exact (raw) path, newest first.
func (in *Insights) EditsOf(file string) []Edit {
	list, ok := in.paths.get(file)
	out := []Edit{}
	if !ok {
		return out
	}
	for _, e := range list {
		out = append(out, Edit{Sid: e.sid, Ts: e.ts})
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].Ts > out[j].Ts })
	return out
}

// Stats is stats(): {frames, paths, sessions}.
func (in *Insights) Stats() map[string]any {
	return map[string]any{"frames": in.frameCount, "paths": in.paths.len(), "sessions": in.sess.len()}
}

// Replay is replay(from, to, stepMs): one snapshot {t, agents, edges, conflicts} per step over at most 24 h.
// NaN arguments take the JS defaults (to = Now(), from = to - 24 h, step = 5 s).
func (in *Insights) Replay(from, to, stepMs float64) []any {
	hi := to
	if !fin(hi) {
		hi = in.clock()
	}
	lo := from
	if !fin(lo) {
		lo = hi - dayMs
	}
	lo = math.Max(lo, hi-dayMs)
	if lo > hi {
		lo = hi
	}
	s := float64(bucketMs)
	if fin(stepMs) {
		s = stepMs
	}
	step := math.Max(bucketMs, s)
	if (hi-lo)/step > maxSnapshots {
		step = math.Ceil((hi - lo) / maxSnapshots)
	}

	// Flatten (copies) the frames that can matter, oldest first.
	var flat []frame
	bLo := math.Floor((lo - step) / bucketMs)
	bHi := math.Floor(hi / bucketMs)
	for b, m := range in.ring {
		if b < bLo || b > bHi {
			continue
		}
		for _, f := range m {
			flat = append(flat, *f)
		}
	}
	sort.Slice(flat, func(i, j int) bool {
		x, y := &flat[i], &flat[j]
		if x.ts != y.ts {
			return x.ts < y.ts
		}
		if x.sid != y.sid {
			return x.sid < y.sid
		}
		if x.kind != y.kind {
			return x.kind < y.kind
		}
		return x.seq < y.seq // JS: stable sort over insertion order
	})

	type agent struct {
		sid, harness string
		active       bool
		cat          *string
		ts           float64
	}
	type conf struct{ a, b, path, raw string }
	out := []any{}
	i, j := 0, 0
	// Counted frames: at a huge |t| `t += step` is lost to float spacing and a t-driven loop never ends.
	frames := int(math.Min(maxSnapshots, math.Floor((hi-lo)/step)))
	for n := 0; n <= frames; n++ {
		t := lo + float64(float64(n)*step)
		for j < len(flat) && flat[j].ts <= t {
			j++
		}
		for i < len(flat) && flat[i].ts <= t-step {
			i++
		}
		var agents []*agent
		byID := map[string]*agent{}
		edges := []any{}
		var confs []conf
		for k := i; k < j; k++ {
			f := &flat[k]
			a := byID[f.sid]
			if a == nil {
				a = &agent{sid: f.sid, harness: f.harness, ts: -1}
				byID[f.sid] = a
				agents = append(agents, a)
			}
			switch f.kind {
			case "tool", "state":
				a.active = a.active || f.cat != "idle"
				if f.ts >= a.ts {
					a.ts = f.ts
					c := f.cat
					a.cat = &c
				}
			case "spawn", "handoff":
				edges = append(edges, map[string]any{"from": f.peer, "to": f.sid, "kind": f.kind})
			case "conflict":
				x, y := f.sid, f.peer
				if !(f.sid < f.peer) {
					x, y = f.peer, f.sid
				}
				dup := false
				for _, c := range confs {
					if c.a == x && c.b == y && c.raw == f.path {
						dup = true
						break
					}
				}
				if !dup {
					confs = append(confs, conf{a: x, b: y, path: in.short(f.path), raw: f.path})
				}
			}
		}
		sort.SliceStable(agents, func(p, q int) bool { return agents[p].sid < agents[q].sid })
		av := make([]any, 0, len(agents))
		for _, a := range agents {
			var cat any
			if a.cat != nil {
				cat = *a.cat
			}
			av = append(av, map[string]any{"sid": a.sid, "harness": a.harness, "active": a.active, "cat": cat})
		}
		cv := make([]any, 0, len(confs))
		for _, c := range confs {
			cv = append(cv, map[string]any{"a": c.a, "b": c.b, "path": c.path})
		}
		out = append(out, map[string]any{"t": t, "agents": av, "edges": edges, "conflicts": cv})
	}
	return out
}
