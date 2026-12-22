package store

// The in-memory, idempotent reducer NormalizedEvents -> Sessions.
//
// MAINTAINER NOTES
//   - Pure in-memory; no I/O, no timers, no cost computation (pricing lives in pricing).
//   - IDEMPOTENT: usage is held in map[key]record; a repeated key REPLACES the old value and session
//     tokens/reportedCost change by (new - old). Token counters are sanitised here too (safe.SafeCount: finite,
//     >= 0, integer, capped) so a third-party adapter cannot poison totals. reportedCost is accumulated as
//     integer micro-dollars (meta.costMicro) and exposed as micro/1e6, so replay/replace gives exactly the
//     same value as a clean build (no float drift from subtract/add). Applying any event or batch twice changes
//     nothing, and Apply() reports only sessions that really changed.
//   - Other fields are monotone/last-write-wins by timestamp: startedAt=min(ts), lastActivityAt=max(ts),
//     title/model only move forward in time. Activity entries are deduped by event key.
//   - Session objects are kept free of internals (they are serialised as-is). Bookkeeping lives in a
//     private meta struct.
//   - Status is only ever changed by Tick(). Tick() returns transitions to 'finished' only after the session
//     stayed non-running for cfg.GraceMs (observed from tick to tick). The transition's `from` is the last active
//     status ('running'|'waiting') if this process ever saw the session active, else 'idle' - so sessions that
//     were already old at startup never look like fresh finishes.
//   - Parent/child: Children is maintained on the parent; links to a parent not yet seen are parked and
//     attached when the parent appears. A definite (non-inferred) parent overrides an inferred one.
//   - Events for the pseudo-session '@omp-db' are ignored (no phantom session, no double counted db usage).
//   - A live-pid session (never 'finished') still yields one finish transition per lastActivityAt after finishMs quiet.
//   - Spawn adoption: a `spawn` event (an agent started another agent CLI from its shell tool) is matched to a
//     parentless session of that harness that started within [-2 s, spawnWindowMs] of it; the link is marked
//     inferredParent. One spawn adopts at most one session, and never an ancestor of the spawner.
//   - `exit` events mark a harness-recorded process end: the session finishes after the grace window instead of
//     after finishMs. Any later activity revives it.
//   - A parent whose child is running is shown as running (it is orchestrating), never idle/finished.
//   - `attention` ({kind, since, tool?} | nil) says the session needs the human: 'input' (root turn ended),
//     'permission' (tool call not started, only for harnesses that record tool starts), 'stalled' (quiet for
//     stallMs while it should be working), 'tool-quiet' (soft: quiet on a tool call, shown but never notified).
//     Long tools (task/agent/wait/...) are never 'stalled' or 'tool-quiet'. `since` comes from the transcript
//     (pending tool ts or lastActivityAt), never from the tick clock. Tick() returns {to:'attention', kind}
//     once per (kind, lastActivityAt), only for sessions this process saw running; 'input' is held for graceMs
//     after the turn end so a quick reply cancels it.
//   - A finish transition carries MidTurn=true only when the harness reports stop reasons and the last one
//     was not terminal (and no exit marker): "stopped mid-turn" is evidence-based, never a default. It is also
//     withheld while a tool call is pending and nothing says the process died (hint.PidAlive == false): a long
//     silent command looks exactly like a dead agent in the transcript. For the same reason such a session is
//     held at 'idle' instead of 'finished' for up to cfg.PendingHoldMs.
//   - Pending tool calls are tracked per call id (event.CallID on tool/progress events; parallel calls resolve one
//     by one). Events without an id use one shared slot (newest call). 'permission' needs a harness whose start
//     markers are trusted (startMarkerHarnesses) and a call that is not a long tool.
//   - Timelines (the /api/session ring) are bounded: dropped for sessions quiet for timelineKeepMs (unless a
//     live process is attached), and capped to timelineTotalMax entries overall (least recently active first).
//     A dropped timeline ignores replays of older events (tlFloor).
//   - Per-call perf: meta.recs (key -> record) is a per-session index over `usages`; PerfOf(sid) derives
//     {ring (<=24 valid speed samples, oldest first), liveTps, errors{count, recent<=5 oldest first}, lastPrompt}
//     from it and is memoised per session (meta.pv bumps on every change), so replaying a key is a no-op and
//     replacing a key rebuilds the derived state from the records, never by incremental +/-.
//   - Pipeline progress (Session.Progress, optional): derived from 'plan' events and from Agent/Task tool calls
//     paired with their results by call id. Sources: 'workflow', 'tasks' and 'agents'. A running workflow wins over
//     a task list for the bar; the task list's steps stay in `steps`. Only COUNTED values are exposed. Step/phase
//     text goes through the injected Redact at ingest. Per-session plan state is capped (planCap entries per
//     collection). Plan events are applied once per key per stream, and a finished session never shows running
//     subagents or a running workflow.
//   - Returned sessions are the live objects: callers must treat them as read-only.
//   - NOT safe for concurrent use: the caller serialises all calls (the JS store is single-threaded too).

import (
	"crypto/sha1"
	"encoding/base64"
	"encoding/json"
	"math"
	"sort"
	"strings"

	"kulis/internal/event"
	"kulis/internal/jsx"
	"kulis/internal/perf"
	"kulis/internal/redact"
	"kulis/internal/safe"
)

const (
	activityMax = 8
	// Per-session detail ring served by /api/session (not part of snapshots).
	timelineMax = 600
	// Sessions quiet for longer than this lose their timeline (the detail view then falls back to activity[]).
	timelineKeepMs = 86_400_000
	// Upper bound for timeline entries over ALL sessions.
	timelineTotalMax = 60_000
	// Pending calls tracked per session, and finished call ids remembered (so a replayed tool event stays resolved).
	pendingMax   = 64
	doneCallsMax = 256
	// Slot for tool / progress events that carry no call id.
	anon = ""
	// Perf ring (valid speed samples) and recent-failure list exposed per session; derived views, both bounded.
	perfRingMax     = 24
	errorsRecentMax = 5
	// A live tok/s reading older than this is no longer "live".
	liveTpsMs = 60_000
	// Spawn hints kept per harness (the oldest by ts are dropped after the pass; links they made stay).
	spawnMax = 300
	// Event timestamps this far ahead of the store clock are clamped to it.
	maxSkewMs = 10 * 60_000
	// Remembered spawn event keys (claimed or evicted): a replayed spawn must never adopt a second session.
	spawnKeysMax = 5000
	// Entries kept per plan collection, and remembered plan event keys per stream.
	planCap          = 200
	planKeysMax      = 2000
	progressStepsMax = 50
	futureSeenMax    = 8192
	micro            = 1e6
	internMax        = 4096
)

// PseudoSession is the internal marker session id used by the omp sqlite reader; never a real session.
const PseudoSession = "@omp-db"

// Harnesses whose "tool started" markers prove a call began, so an unstarted call means "awaiting approval".
var startMarkerHarnesses = map[string]bool{"omp": true}

// Tools that legitimately stay silent for a long time: never flagged as "quiet on a tool call".
var longTools = map[string]bool{"task": true, "agent": true, "wait": true, "workflow": true, "subagent": true, "sleep": true}

func planStatusOK(s string) bool { return s == "pending" || s == "in_progress" || s == "completed" }

// Options configure New. Now defaults to the wall clock, Redact to the identity; Cfg zero fields use DefaultCfg.
type Options struct {
	Now    func() float64
	Cfg    Config
	Redact func(string) string
}

type pendCall struct {
	ts      float64
	name    string
	started bool
}

type pendEntry struct {
	key string
	v   *pendCall
}

type tlEntry struct {
	ts             float64
	typ, text, key string
	pub            string
}

type perfMemo struct {
	pv         uint64
	ring       []PerfSample
	errCount   int
	recent     []PerfError
	lastPrompt *LastPrompt
}

type planStep struct {
	id     string // "" = no id
	text   string
	status string
}

type planRun struct {
	phases    []string
	hasPhases bool
	current   *string
	started   map[string]struct{}
	results   map[string]struct{}
	done      bool
	callID    string
}

type planAgent struct {
	bg, done bool
}

type planState struct {
	steps   []*planStep
	nextNo  int
	runs    omap[*planRun]
	agents  omap[*planAgent]
	callRun omap[string]
	keys    omap[*fifoSet]
	sig     string
}

type meta struct {
	actKeys         []string
	titleTs         float64
	modelTs         float64
	stopReason      string
	stopTs          float64
	moveTs          float64
	recs            map[string]*UsageRecord // usage key -> record of THIS session (derived perf state source)
	pv              uint64                  // bumped when recs change; invalidates perfMemo
	perfMemo        *perfMemo
	stopSeen        bool // the harness reports stop reasons at all (else a finish can never be "mid-turn")
	nonRunningSince float64
	hasNonRunning   bool
	wasActive       bool
	lastActive      string
	finishedAt      float64 // NaN = null
	costMicro       int64
	exitTs          float64
	pend            []pendEntry // callId (or anon) -> call without a result yet, in insertion order
	doneCalls       fifoSet     // call ids already resolved
	startMarkers    bool        // this harness records tool starts, so "not started" means "awaiting approval"
	sawRunning      bool
	attNotified     string
	timeline        []tlEntry
	tlKeys          map[string]struct{}
	tlFloor         float64 // events at or before this ts were dropped with the timeline and stay dropped
	startUnset      bool
	startCwd        string
	startCwdTs      float64
	cwdTs           float64
	futureSeen      *fmap
	derivedFrom     map[string]struct{}
	plan            *planState
}

func (m *meta) pendGet(k string) *pendCall {
	for _, e := range m.pend {
		if e.key == k {
			return e.v
		}
	}
	return nil
}

func (m *meta) pendSet(k string, v *pendCall) {
	for i := range m.pend {
		if m.pend[i].key == k {
			m.pend[i].v = v
			return
		}
	}
	m.pend = append(m.pend, pendEntry{k, v})
}

func (m *meta) pendDelete(k string) {
	for i := range m.pend {
		if m.pend[i].key == k {
			m.pend = append(m.pend[:i], m.pend[i+1:]...)
			return
		}
	}
}

type spawnHint struct {
	key      string
	ts       float64
	parentID string
	cwd      string
	child    string
}

type listener = func(map[string]struct{})

type changeSet struct {
	ids   map[string]struct{}
	adopt map[string]struct{} // nil outside Apply
}

func (c *changeSet) add(id string) { c.ids[id] = struct{}{} }
func (c *changeSet) adoptH(h string) {
	if c.adopt != nil {
		c.adopt[h] = struct{}{}
	}
}

// Store is the in-memory session reducer.
type Store struct {
	now          func() float64
	conf         Config
	redact       func(string) string
	sessions     map[string]*Session
	order        []string // insertion order of sessions (JS Map order)
	meta         map[string]*meta
	usages       map[string]*UsageRecord
	parked       map[string][]string // parentId -> child ids waiting for the parent to exist (insertion order)
	listeners    []*listener
	spawns       map[string][]*spawnHint // harness -> unclaimed spawn hints
	spawnKeys    fifoSet
	holdSpawnCap bool // see HoldSpawnCap
	adoptSkipped int  // batches since the last matching pass (see deferAdoption)
	tlTotal      int  // timeline entries over all sessions
	linkMoves    int
	recSeq       uint64
	interned     map[string]string
}

// New creates a store (JS createStore).
func New(opts Options) *Store {
	st := &Store{
		now: opts.Now, conf: opts.Cfg.Merged(), redact: opts.Redact,
		sessions: map[string]*Session{}, meta: map[string]*meta{}, usages: map[string]*UsageRecord{},
		parked: map[string][]string{}, spawns: map[string][]*spawnHint{}, interned: map[string]string{},
	}
	if st.now == nil {
		st.now = jsx.NowMs
	}
	if st.redact == nil {
		st.redact = func(s string) string { return s }
	}
	return st
}

// intern shares the backing bytes of the few distinct harness/model/provider strings across sessions and records.
func (st *Store) intern(s string) string {
	if s == "" {
		return s
	}
	if v, ok := st.interned[s]; ok {
		return v
	}
	if len(st.interned) < internMax && len(s) <= 200 {
		s = strings.Clone(s)
		st.interned[s] = s
	}
	return s
}

// ProjectName is the project label of a session in the folder cwd, "" when it has none.
func ProjectName(cwd string) string { return baseName(cwd) }

func baseName(p string) string {
	parts := strings.FieldsFunc(p, func(r rune) bool { return r == '/' || r == '\\' })
	if len(parts) == 0 {
		return ""
	}
	return parts[len(parts)-1]
}

func finPos(v *float64) *float64 {
	if v == nil || math.IsNaN(*v) || math.IsInf(*v, 0) || *v <= 0 {
		return nil
	}
	x := *v
	return &x
}

func clampCount(v int64) int64 {
	if v <= 0 {
		return 0
	}
	if v > safe.MaxTokens {
		return safe.MaxTokens
	}
	return v
}

func normTokens(t *event.Tokens) Tokens {
	if t == nil {
		return Tokens{}
	}
	return Tokens{clampCount(t.In), clampCount(t.Out), clampCount(t.CacheRead), clampCount(t.CacheWrite)}
}

// jsRound is Math.round for the non-negative values the store rounds.
func jsRound(x float64) int64 {
	r := math.Floor(x)
	if x-r >= 0.5 {
		r++
	}
	return int64(r)
}

func (st *Store) ensure(id, harness string, ts float64) *Session {
	if s := st.sessions[id]; s != nil {
		return s
	}
	s := &Session{ID: id, Harness: st.intern(harness), Project: "unknown", StartedAt: ts, LastActivityAt: ts, Status: "idle",
		Activity: []ActivityEntry{}, Children: []string{}}
	st.sessions[id] = s
	st.order = append(st.order, id)
	st.meta[id] = &meta{
		titleTs: math.Inf(-1), modelTs: math.Inf(-1), stopTs: math.Inf(-1), moveTs: math.Inf(-1),
		recs: map[string]*UsageRecord{}, lastActive: "running", finishedAt: math.NaN(), exitTs: math.Inf(-1),
		tlKeys: map[string]struct{}{}, tlFloor: math.Inf(-1), startCwdTs: math.Inf(1), cwdTs: math.Inf(-1),
	}
	if waiting, ok := st.parked[id]; ok {
		s.Children = append(s.Children, waiting...)
		delete(st.parked, id)
	}
	return s
}

func (st *Store) parkedAdd(pid, cid string) {
	for _, x := range st.parked[pid] {
		if x == cid {
			return
		}
	}
	st.parked[pid] = append(st.parked[pid], cid)
}

func (st *Store) parkedDelete(pid, cid string) {
	l, ok := st.parked[pid]
	if !ok {
		return
	}
	for i, x := range l {
		if x == cid {
			st.parked[pid] = append(l[:i:i], l[i+1:]...)
			return
		}
	}
}

func indexOf(l []string, s string) int {
	for i, x := range l {
		if x == s {
			return i
		}
	}
	return -1
}

func (st *Store) linkParent(s *Session, pid string, inferred bool, changed *changeSet) {
	if pid == "" || pid == s.ID {
		return
	}
	if s.ParentID == pid {
		if s.InferredParent && !inferred {
			s.InferredParent = false
			changed.add(s.ID)
		}
		return
	}
	if s.ParentID != "" && !(s.InferredParent && !inferred) {
		return // keep the first definite parent
	}
	// Never close a cycle (A child of B, B child of A): each would keep the other "running" forever. A definite link
	// outranks a guessed one: an inferred link on the way up from the new parent is dropped (the hint re-matches).
	if st.isAncestor(s.ID, pid) {
		if inferred {
			return
		}
		cur := st.sessions[pid]
		var guess *Session
		for cur != nil && cur.ID != s.ID {
			if cur.InferredParent {
				guess = cur
				break
			}
			if cur.ParentID != "" {
				cur = st.sessions[cur.ParentID]
			} else {
				cur = nil
			}
		}
		if guess == nil {
			return
		}
		st.detachChild(guess.ParentID, guess.ID, changed)
		guess.ParentID = ""
		guess.InferredParent = false
		changed.add(guess.ID)
		changed.adoptH(guess.Harness)
		if st.isAncestor(s.ID, pid) {
			return
		}
	}
	if s.ParentID != "" {
		st.detachChild(s.ParentID, s.ID, changed)
		if s.InferredParent && !inferred {
			changed.adoptH(s.Harness) // the hint that held it may fit another session
		}
	}
	s.ParentID = pid
	s.InferredParent = inferred
	changed.add(s.ID)
	if p := st.sessions[pid]; p != nil {
		if indexOf(p.Children, s.ID) < 0 {
			p.Children = append(p.Children, s.ID)
		}
		changed.add(pid)
	} else {
		st.parkedAdd(pid, s.ID)
	}
}

func (st *Store) detachChild(parentID, childID string, changed *changeSet) {
	if p := st.sessions[parentID]; p != nil {
		if i := indexOf(p.Children, childID); i >= 0 {
			p.Children = append(p.Children[:i:i], p.Children[i+1:]...)
			changed.add(parentID)
		}
	}
	st.parkedDelete(parentID, childID)
}

// publicKey is the opaque public id of an event key (never the raw key, which may hold a file path): lets the
// page tell two same-text events apart.
func publicKey(key string) string {
	h := sha1.Sum([]byte(key))
	return base64.RawURLEncoding.EncodeToString(h[:])[:12]
}

func synthKey(evKey, typ string, ts float64, text string) string {
	if evKey != "" {
		return evKey
	}
	return typ + ":" + jsNum(ts) + ":" + text
}

func (st *Store) pushActivity(s *Session, m *meta, evKey string, ts float64, typ, text string) bool {
	key := synthKey(evKey, typ, ts, text)
	if indexOf(m.actKeys, key) >= 0 {
		return false
	}
	ring := s.Activity
	if len(ring) >= activityMax && ts <= ring[0].Ts {
		return false // full ring: anything not newer than the oldest is a replay (or would be evicted at once)
	}
	i := len(ring)
	for i > 0 && ring[i-1].Ts > ts {
		i--
	}
	// Copy-on-write: Session.Activity may be held by a reader (snapshots are the live objects).
	nr := make([]ActivityEntry, 0, len(ring)+1)
	nr = append(nr, ring[:i]...)
	nr = append(nr, ActivityEntry{Ts: ts, Type: typ, Text: text, Key: publicKey(key)})
	nr = append(nr, ring[i:]...)
	nk := make([]string, 0, len(nr))
	nk = append(nk, m.actKeys[:i]...)
	nk = append(nk, key)
	nk = append(nk, m.actKeys[i:]...)
	if len(nr) > activityMax {
		nr = nr[1:]
		nk = nk[1:]
	}
	s.Activity = nr
	m.actKeys = nk
	return true
}

func (st *Store) pushTimeline(m *meta, evKey string, ts float64, typ, text string) {
	key := synthKey(evKey, typ, ts, text)
	if ts <= m.tlFloor {
		return
	}
	if _, ok := m.tlKeys[key]; ok {
		return
	}
	tl := m.timeline
	if len(tl) >= timelineMax && ts <= tl[0].ts {
		return
	}
	i := len(tl)
	for i > 0 && tl[i-1].ts > ts {
		i--
	}
	tl = append(tl, tlEntry{})
	copy(tl[i+1:], tl[i:])
	tl[i] = tlEntry{ts: ts, typ: typ, text: text, key: key, pub: publicKey(key)}
	m.tlKeys[key] = struct{}{}
	st.tlTotal++
	if len(tl) > timelineMax {
		delete(m.tlKeys, tl[0].key)
		tl[0] = tlEntry{}
		tl = tl[1:]
		st.tlTotal--
	}
	m.timeline = tl
}

func (st *Store) dropTimeline(s *Session, m *meta) {
	if len(m.timeline) == 0 {
		return
	}
	st.tlTotal -= len(m.timeline)
	m.timeline = nil
	m.tlKeys = map[string]struct{}{}
	m.tlFloor = math.Max(m.tlFloor, s.LastActivityAt)
}

// enforceTimelineCap keeps the total bounded: least recently active sessions lose their timeline first.
func (st *Store) enforceTimelineCap() {
	if st.tlTotal <= timelineTotalMax {
		return
	}
	var order []*Session
	for _, id := range st.order {
		if len(st.meta[id].timeline) > 0 {
			order = append(order, st.sessions[id])
		}
	}
	sort.SliceStable(order, func(a, b int) bool { return order[a].LastActivityAt < order[b].LastActivityAt })
	for _, s := range order {
		if float64(st.tlTotal) <= timelineTotalMax*0.8 {
			break
		}
		st.dropTimeline(s, st.meta[s.ID])
	}
}

func (st *Store) isAncestor(maybeAncestor, id string) bool {
	cur := st.sessions[id]
	for i := 0; i < 64 && cur != nil; i++ {
		if cur.ID == maybeAncestor {
			return true
		}
		if cur.ParentID != "" {
			cur = st.sessions[cur.ParentID]
		} else {
			cur = nil
		}
	}
	return false
}

func (st *Store) startCwd(id string) string {
	if m := st.meta[id]; m != nil && m.startCwd != "" {
		return m.startCwd
	}
	if s := st.sessions[id]; s != nil {
		return s.Cwd
	}
	return ""
}

// adoptAll runs one plan over every harness with hints (omp spawning claude and claude spawning omp share one
// tree): the inferred links are derived state, re-planned from the current sessions and hints on every pass, so
// the tree depends neither on the order sessions were read in nor on which harness was triggered first.
func (st *Store) adoptAll(changed *changeSet) {
	for round := 0; round < 3; round++ {
		before := st.linkMoves
		st.adopt(changed)
		if st.linkMoves == before {
			return // a refused link (live cycle check) can leave one more move to make
		}
	}
}

func cmpStr(a, b string) int {
	if a < b {
		return -1
	}
	if a > b {
		return 1
	}
	return 0
}

// adopt matches spawn hints with parentless sessions of the spawned harness (see header: spawn adoption).
// Greedy in time order: each hint (oldest first) takes the earliest unclaimed candidate in its window, so
// two `omp -p` calls a few seconds apart pair with the two omp sessions in the same order. Candidates are
// collected once per harness and sorted, so a pass costs O(candidates log candidates + hints * window).
// The result must not depend on the order sessions were read in (a cold scan reads the newest file first):
// a claimed hint keeps its claim (sp.child) and every pass re-matches the hints over the parentless sessions
// plus the children they claimed with an inferred link, moving a link when a better fit has appeared.
// A hint whose child got a definite parent, or whose child is gone, is spent and leaves the list.
func (st *Store) adopt(changed *changeSet) {
	held := func(sp *spawnHint) *Session {
		if sp.child == "" {
			return nil
		}
		c := st.sessions[sp.child]
		if c != nil && c.ParentID == sp.parentID && c.InferredParent {
			return c
		}
		return nil
	}
	type hk struct {
		sp *spawnHint
		h  string
	}
	var all []hk
	for h, list := range st.spawns {
		for k := len(list) - 1; k >= 0; k-- {
			sp := list[k]
			if sp.child == "" || held(sp) != nil {
				continue
			}
			c := st.sessions[sp.child]
			// Spent only when its child turned out to be the spawner's definite child; a child that went to another
			// parent (or is gone) frees the hint for the next fitting session.
			if c != nil && c.ParentID == sp.parentID && !c.InferredParent {
				list = append(list[:k:k], list[k+1:]...)
			} else {
				sp.child = ""
			}
		}
		st.spawns[h] = list
		for _, sp := range list {
			all = append(all, hk{sp, h})
		}
	}
	if len(all) == 0 {
		return
	}
	claimed := map[string]bool{}
	for _, x := range all {
		if x.sp.child != "" {
			claimed[x.sp.child] = true
		}
	}
	byH := map[string][]*Session{}
	for _, x := range all {
		if _, ok := byH[x.h]; !ok {
			byH[x.h] = []*Session{}
		}
	}
	for _, id := range st.order {
		s := st.sessions[id]
		if cl, ok := byH[s.Harness]; ok && s.StartedAt > 0 && (s.ParentID == "" || claimed[s.ID]) {
			byH[s.Harness] = append(cl, s)
		}
	}
	for _, cl := range byH {
		sort.SliceStable(cl, func(a, b int) bool {
			if cl[a].StartedAt != cl[b].StartedAt {
				return cl[a].StartedAt < cl[b].StartedAt
			}
			return cl[a].ID < cl[b].ID
		})
	}
	sort.SliceStable(all, func(a, b int) bool {
		if all[a].sp.ts != all[b].sp.ts {
			return all[a].sp.ts < all[b].sp.ts
		}
		return all[a].sp.key < all[b].sp.key
	})
	taken := map[string]bool{}
	plan := make([]*Session, len(all))
	// Parent of x as this pass will leave it: planned links win; claimed children not (yet) planned are free.
	planned := map[string]string{}
	parentAfter := func(id string) string {
		if p, ok := planned[id]; ok {
			return p
		}
		if claimed[id] {
			return ""
		}
		if s := st.sessions[id]; s != nil {
			return s.ParentID
		}
		return ""
	}
	plannedAncestor := func(anc, id string) bool {
		n := 0
		for cur := id; cur != "" && n < 10000; cur, n = parentAfter(cur), n+1 {
			if cur == anc {
				return true
			}
		}
		return false
	}
	for k, x := range all {
		sp := x.sp
		cands := byH[x.h]
		// first candidate with startedAt >= sp.ts - 2 s (binary search)
		lo, hi := 0, len(cands)
		for lo < hi {
			mid := (lo + hi) >> 1
			if cands[mid].StartedAt < sp.ts-2000 {
				lo = mid + 1
			} else {
				hi = mid
			}
		}
		// The earliest eligible candidate wins, except that one running in the spawner's cwd is preferred when
		// several fit. The cwd is only a tie-break: agents routinely `cd` elsewhere before launching a child.
		spCwd := sp.cwd
		if spCwd == "" {
			spCwd = st.startCwd(sp.parentID)
		}
		var pick *Session
		for i := lo; i < len(cands) && cands[i].StartedAt <= sp.ts+st.conf.SpawnWindowMs; i++ {
			c := cands[i]
			if taken[c.ID] || c.ID == sp.parentID {
				continue
			}
			if plannedAncestor(c.ID, sp.parentID) {
				continue // never plan a cycle, counting this pass's own plan
			}
			if pick == nil {
				pick = c
			}
			cCwd := st.startCwd(c.ID)
			if spCwd == "" || cCwd == spCwd {
				if cCwd == spCwd {
					pick = c
				}
				break
			}
		}
		if pick != nil {
			taken[pick.ID] = true
			plan[k] = pick
			planned[pick.ID] = sp.parentID
		}
	}
	// Apply the plan as a whole: first release every inferred claim that ends up elsewhere (or nowhere), then link,
	// so linkParent's live cycle check sees the tree the plan was checked against.
	release := func(c *Session) {
		st.linkMoves++
		st.detachChild(c.ParentID, c.ID, changed)
		c.ParentID = ""
		c.InferredParent = false
		changed.add(c.ID)
	}
	for _, x := range all {
		if old := held(x.sp); old != nil {
			p, ok := planned[old.ID]
			if !ok || p != old.ParentID {
				release(old)
			}
		}
	}
	for k, x := range all {
		if pick := plan[k]; pick != nil && pick.ParentID != "" && pick.ParentID != x.sp.parentID {
			release(pick)
		}
	}
	for k, x := range all {
		sp := x.sp
		pick := plan[k]
		if pick == nil {
			sp.child = ""
			continue
		}
		if pick.ParentID != sp.parentID {
			st.linkParent(pick, sp.parentID, true, changed)
			if pick.ParentID == sp.parentID {
				st.linkMoves++
			}
		}
		if pick.ParentID == sp.parentID {
			sp.child = pick.ID
		} else {
			sp.child = ""
		}
	}
}

func (st *Store) setModel(s *Session, m *meta, ev *event.Event, ts float64) bool {
	ch := false
	if (ev.Model != "" || ev.Provider != "") && ts >= m.modelTs {
		if ev.Model != "" && s.Model != ev.Model {
			s.Model = st.intern(ev.Model)
			ch = true
		}
		if ev.Provider != "" && s.Provider != ev.Provider {
			s.Provider = st.intern(ev.Provider)
			ch = true
		}
		m.modelTs = ts
	}
	return ch
}

func (st *Store) ownsCopy(s *Session, rec, old *UsageRecord) bool {
	if rec.Copied != old.Copied {
		return !rec.Copied
	}
	os := st.sessions[old.SessionID]
	if os == nil {
		return true
	}
	// A session that holds records copied from the other is derived from it (a fork of a resumed session holds
	// copies of both): the source keeps the shared message, whichever file was read first.
	if m := st.meta[s.ID]; m != nil && m.derivedFrom != nil {
		if _, ok := m.derivedFrom[os.ID]; ok {
			return false
		}
	}
	if m := st.meta[os.ID]; m != nil && m.derivedFrom != nil {
		if _, ok := m.derivedFrom[s.ID]; ok {
			return true
		}
	}
	a, b := math.Inf(1), math.Inf(1)
	if s.StartedAt > 0 {
		a = s.StartedAt
	}
	if os.StartedAt > 0 {
		b = os.StartedAt
	}
	return a < b
}

// UsageOwner is the session that owns a usage key ("" = none); copies of one message in several sessions are
// counted once.
func (st *Store) UsageOwner(key string) string {
	if r := st.usages[key]; r != nil {
		return r.SessionID
	}
	return ""
}

// UsageTs is the time of the record the store kept for a usage key (a replay older than it was dropped).
func (st *Store) UsageTs(key string) (float64, bool) {
	if r := st.usages[key]; r != nil {
		return r.Ts, true
	}
	return 0, false
}

// rootLike: a session the page shows at top level: no parent, or a parent that was never ingested.
func (st *Store) rootLike(s *Session) bool {
	if s.ParentID == "" {
		return true
	}
	_, ok := st.sessions[s.ParentID]
	return !ok
}

// ClampTs returns an event time as applyOne stores it (far-future stamps clamped to now).
// A far-future stamp the session saw before (a replay: restart, re-read) gets the clamp value it got then, so
// re-reading changes nothing; an unseen one is new activity (a live run on a clock that is ahead): now().
// Usage copies and replays compare raw stamps (rec.Raw), so a fork's copy matches its source whatever its clamp.
// Trade-off: older unseen far stamps read after newer ones also get now() (order among them = arrival order).
func (st *Store) ClampTs(t float64, sid string) float64 {
	n := st.now()
	if t > n+maxSkewMs {
		if m := st.meta[sid]; m != nil && m.futureSeen != nil {
			if v, ok := m.futureSeen.get(t); ok {
				return v
			}
		}
		return n
	}
	return t
}

func (st *Store) applyUsage(s *Session, ev *event.Event, ts, raw float64, changed *changeSet) {
	key := ev.Key
	if key == "" {
		key = ev.SessionID + ":usage:" + jsNum(ts)
	}
	st.recSeq++
	rec := &UsageRecord{
		Key: key, SessionID: s.ID, Harness: st.intern(ev.Harness), Model: st.intern(ev.Model), Provider: st.intern(ev.Provider),
		Ts: ts, Raw: raw, Tokens: normTokens(ev.Tokens), DurationMs: finPos(ev.DurationMs), TtftMs: finPos(ev.TtftMs),
		Copied: ev.CopiedFrom != "", seq: st.recSeq, ord: st.recSeq,
	}
	if c := safe.SafeCost(ev.ReportedCost); c != nil {
		rec.ReportedCost = *c
	}
	if ev.SpeedBasis == "measured" || ev.SpeedBasis == "estimated" {
		rec.SpeedBasis = ev.SpeedBasis
	}
	if ev.StopReason != "" {
		rec.StopReason = st.intern(jsx.Head(ev.StopReason, 40))
	}
	if ev.ErrorStatus != nil && *ev.ErrorStatus >= 0 && *ev.ErrorStatus < 1000 {
		v := *ev.ErrorStatus
		rec.ErrorStatus = &v
	}
	// Defence in depth: adapters sanitise already; re-clip so nothing raw (HTML, paths) can reach a payload.
	if ev.ErrorText != "" {
		rec.ErrorText = perf.SanitizeError(ev.ErrorText, ev.ErrorStatus)
	}
	mic := jsRound(float64(rec.ReportedCost * micro))
	if rec.Copied && ev.CopiedFrom != s.ID {
		sm0 := st.meta[s.ID]
		if sm0.derivedFrom == nil {
			sm0.derivedFrom = map[string]struct{}{}
		}
		if len(sm0.derivedFrom) < 64 {
			sm0.derivedFrom[ev.CopiedFrom] = struct{}{}
		}
	}
	if old := st.usages[key]; old != nil {
		rec.Key = old.Key // share the stored key string
		rec.ord = old.ord // a replaced key keeps its Map position
		if rec.Ts < old.Ts {
			return // stale replay of an older streaming snapshot (as clamped: a far-future one loses)
		}
		// The same message at the same time in another session is a copy (a forked/resumed transcript repeats
		// earlier records with their message ids). The owner must not depend on which file was read first (a cold
		// scan reads newest first, so the fork comes first): a record marked as copied loses to an unmarked one,
		// then the session that started earlier keeps it, and only a full tie keeps the first owner.
		if rec.Raw == old.Raw && old.SessionID != rec.SessionID && !st.ownsCopy(s, rec, old) {
			return
		}
		same := old.SessionID == rec.SessionID && old.Model == rec.Model && old.Provider == rec.Provider &&
			old.Raw == rec.Raw && old.ReportedCost == rec.ReportedCost && eqF(old.DurationMs, rec.DurationMs) &&
			eqF(old.TtftMs, rec.TtftMs) && old.SpeedBasis == rec.SpeedBasis && old.StopReason == rec.StopReason &&
			eqI(old.ErrorStatus, rec.ErrorStatus) && old.ErrorText == rec.ErrorText && old.Tokens == rec.Tokens
		if same {
			return
		}
		if os := st.sessions[old.SessionID]; os != nil {
			os.Tokens.In -= old.Tokens.In
			os.Tokens.Out -= old.Tokens.Out
			os.Tokens.CacheRead -= old.Tokens.CacheRead
			os.Tokens.CacheWrite -= old.Tokens.CacheWrite
			om := st.meta[os.ID]
			om.costMicro -= jsRound(float64(old.ReportedCost * micro))
			os.ReportedCost = float64(om.costMicro) / micro
			delete(om.recs, key)
			om.pv++
			changed.add(os.ID)
		}
	}
	st.usages[rec.Key] = rec
	s.Tokens.In += rec.Tokens.In
	s.Tokens.Out += rec.Tokens.Out
	s.Tokens.CacheRead += rec.Tokens.CacheRead
	s.Tokens.CacheWrite += rec.Tokens.CacheWrite
	sm := st.meta[s.ID]
	sm.recs[rec.Key] = rec
	sm.pv++
	sm.costMicro += mic
	s.ReportedCost = float64(sm.costMicro) / micro
	changed.add(s.ID)
}

func eqF(a, b *float64) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return *a == *b
}

func eqI(a, b *int) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return *a == *b
}

// ---------------------------------------------------------------- pipeline progress

func (st *Store) red(v string, max int) (out string) {
	defer func() {
		if recover() != nil {
			out = ""
		}
	}()
	return jsx.Head(st.redact(v), max)
}

func planOf(m *meta) *planState {
	if m.plan == nil {
		m.plan = &planState{nextNo: 1}
	}
	return m.plan
}

// seenKey is true when the key was already applied on this stream (and records it); bounded FIFO.
func seenKey(pl *planState, stream, key string) bool {
	if key == "" {
		return false
	}
	set, ok := pl.keys.get(stream)
	if !ok {
		set = &fifoSet{}
		pl.keys.set(stream, set)
	}
	if set.has(key) {
		return true
	}
	set.add(key)
	if set.size() > planKeysMax {
		set.dropOldest()
	}
	if pl.keys.size() > planCap {
		pl.keys.dropOldest()
	}
	return false
}

func (st *Store) applyTasks(pl *planState, p *event.Plan) {
	steps := pl.steps
	find := func(id string) *planStep {
		for _, x := range steps {
			if x.id != "" && x.id == id {
				return x
			}
		}
		return nil
	}
	status := func(s string) string {
		if planStatusOK(s) {
			return s
		}
		return "pending"
	}
	switch p.Op {
	case "replace":
		src := p.Steps
		if len(src) > planCap {
			src = src[:planCap]
		}
		out := make([]*planStep, 0, len(src))
		for _, x := range src {
			ps := &planStep{text: st.red(x.Text, 120), status: status(x.Status)}
			if x.ID != "" {
				ps.id = jsx.Head(x.ID, 40)
			}
			if ps.text != "" {
				out = append(out, ps)
			}
		}
		pl.steps = out
	case "upsert":
		for _, x := range p.Steps {
			id := ""
			if x.ID != "" {
				id = jsx.Head(x.ID, 40)
			}
			var cur *planStep
			if id != "" {
				cur = find(id)
			}
			if x.Status == "deleted" {
				if cur != nil {
					for i, y := range steps {
						if y == cur {
							steps = append(steps[:i:i], steps[i+1:]...)
							break
						}
					}
				}
			} else if cur != nil {
				if x.Text != "" {
					cur.text = st.red(x.Text, 120)
				}
				if planStatusOK(x.Status) {
					cur.status = x.Status
				}
			} else if x.Text != "" && !x.Update && len(steps) < planCap {
				if id == "" {
					id = itoa(pl.nextNo)
				}
				steps = append(steps, &planStep{id: id, text: st.red(x.Text, 120), status: status(x.Status)})
			}
			if !x.Update {
				pl.nextNo++
			}
		}
		pl.steps = steps
	case "advance":
		if len(p.Done) == 0 && p.Start == 0 {
			for _, x := range steps {
				if x.status == "in_progress" {
					x.status = "completed"
					break
				}
			}
			for _, x := range steps {
				if x.status == "pending" {
					x.status = "in_progress"
					break
				}
			}
		} else {
			for _, n := range p.Done {
				if n >= 1 && n <= len(steps) {
					steps[n-1].status = "completed"
				}
			}
			if p.Start >= 1 && p.Start <= len(steps) {
				steps[p.Start-1].status = "in_progress"
			}
		}
	case "finish":
		for _, x := range steps {
			x.status = "completed"
		}
	}
}

func (st *Store) applyWorkflow(pl *planState, p *event.Plan) {
	runID := jsx.Head(p.RunID, 80)
	if runID == "" {
		return
	}
	run, ok := pl.runs.get(runID)
	if !ok {
		run = &planRun{started: map[string]struct{}{}, results: map[string]struct{}{}}
		pl.runs.set(runID, run)
		pl.runs.capTo(planCap)
	}
	if p.CallID != "" {
		run.callID = p.CallID
		pl.callRun.set(p.CallID, runID)
		pl.callRun.capTo(planCap)
	}
	if p.HasPhases || p.Phases != nil {
		src := p.Phases
		if len(src) > progressStepsMax {
			src = src[:progressStepsMax]
		}
		ph := make([]string, 0, len(src))
		for _, t := range src {
			if r := st.red(t, 120); r != "" {
				ph = append(ph, r)
			}
		}
		run.phases, run.hasPhases = ph, true
	}
	if p.Op == "finish" {
		run.done = true
	}
	if j := p.Journal; j != nil {
		aid := j.AgentID
		switch j.Type {
		case "started":
			if aid != "" && len(run.started) < planCap {
				run.started[aid] = struct{}{}
			}
			if j.Phase != "" {
				c := st.red(j.Phase, 120)
				run.current = &c
			}
		case "result":
			if aid != "" && len(run.results) < planCap {
				run.results[aid] = struct{}{}
			}
		}
	}
}

func applyAgents(pl *planState, p *event.Plan) {
	cid := p.CallID
	if cid == "" {
		return
	}
	switch p.Op {
	case "upsert":
		if !pl.agents.has(cid) {
			pl.agents.set(cid, &planAgent{bg: p.Bg})
			pl.agents.capTo(planCap)
		}
	case "finish":
		if a, ok := pl.agents.get(cid); ok {
			a.done = true
		}
		if runID, ok := pl.callRun.get(cid); ok && runID != "" {
			if r, ok := pl.runs.get(runID); ok {
				r.done = true
			}
		}
	}
}

// applyPlan applies one plan event; true when it was new (the caller then recomputes the progress summary).
func (st *Store) applyPlan(m *meta, ev *event.Event, ts float64) bool {
	p := ev.Plan
	if p == nil {
		return false
	}
	pl := planOf(m)
	var stream string
	switch p.Source {
	case "workflow":
		stream = "run:" + p.RunID
	case "tasks":
		stream = "tasks"
	case "agents":
		stream = "agents"
	default:
		return false
	}
	key := ev.Key
	if key == "" {
		key = jsNum(ts) + ":" + stream + ":" + p.Op
	}
	if seenKey(pl, stream, key) {
		return false
	}
	switch p.Source {
	case "tasks":
		st.applyTasks(pl, p)
	case "workflow":
		st.applyWorkflow(pl, p)
	default:
		applyAgents(pl, p)
	}
	return true
}

func iptr(v int) *int { return &v }

// recompute re-derives s.Progress from the plan state; true when it changed.
func recompute(s *Session, m *meta) bool {
	pl := m.plan
	if pl == nil {
		return false
	}
	ended := s.Status == "finished"
	running, finished := 0, 0
	for _, k := range pl.agents.keys {
		a := pl.agents.m[k]
		if a.done {
			finished++
		} else if !ended {
			running++
		}
	}
	var active *planRun
	for _, k := range pl.runs.keys {
		run := pl.runs.m[k]
		for id := range run.started {
			if _, ok := run.results[id]; !ok && !run.done && !ended {
				running++
			}
		}
		finished += len(run.results)
		if !run.done && !ended && (run.hasPhases || (run.current != nil && *run.current != "") || len(run.started) > 0) {
			active = run
		}
	}
	total := len(pl.steps)
	doneSteps := 0
	for _, x := range pl.steps {
		if x.status == "completed" {
			doneSteps++
		}
	}
	var prog *Progress
	if active != nil {
		idx := -1
		hasCur := active.current != nil && *active.current != ""
		if active.hasPhases && hasCur {
			idx = indexOf(active.phases, *active.current)
		}
		counted := active.hasPhases && (idx >= 0 || !hasCur)
		prog = &Progress{Current: active.current, Source: "workflow"}
		if counted {
			prog.Done = iptr(max(0, idx))
			prog.Total = iptr(len(active.phases))
		}
	} else if total > 0 {
		prog = &Progress{Done: iptr(doneSteps), Total: iptr(total), Source: "tasks"}
		for _, x := range pl.steps {
			if x.status == "in_progress" {
				t := x.text
				prog.Current = &t
				break
			}
		}
	} else if running+finished > 0 {
		prog = &Progress{Source: "agents"}
	}
	if prog != nil {
		prog.Subagents = Subagents{running, finished}
		if total > 0 {
			n := min(total, progressStepsMax)
			prog.Steps = make([]ProgressStep, n)
			for i := 0; i < n; i++ {
				prog.Steps[i] = ProgressStep{pl.steps[i].text, pl.steps[i].status}
			}
		}
	}
	sig := ""
	if prog != nil {
		b, _ := json.Marshal(prog)
		sig = string(b)
	}
	if sig == pl.sig {
		return false
	}
	pl.sig = sig
	s.Progress = prog
	return true
}

func asciiEqualFold(a, b string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := 0; i < len(a); i++ {
		x, y := a[i], b[i]
		if 'A' <= x && x <= 'Z' {
			x += 'a' - 'A'
		}
		if 'A' <= y && y <= 'Z' {
			y += 'a' - 'A'
		}
		if x != y {
			return false
		}
	}
	return true
}

func (st *Store) addDone(m *meta, k string) {
	m.doneCalls.add(k)
	if m.doneCalls.size() > doneCallsMax {
		m.doneCalls.dropOldest()
	}
}

func (st *Store) applyOne(ev *event.Event, changed *changeSet) {
	if ev == nil || ev.SessionID == "" {
		return
	}
	if ev.SessionID == PseudoSession {
		return // omp agent.db marker, not a real session
	}
	if ev.Type == "tool_error" {
		return // insights-only signal: no session, activity or status change
	}
	validTs := ev.ValidTs()
	// A ts far ahead of the store clock (corrupt file, wrong machine clock) would keep the session running and first forever.
	far := validTs && ev.Ts > st.now()+maxSkewMs
	rawTs := ev.Ts
	ts := 0.0
	if validTs {
		ts = rawTs
		if far {
			ts = st.ClampTs(rawTs, ev.SessionID)
		}
	}
	// raw: the stamp as written (usage replay/copy checks compare it).
	var raw float64
	if validTs && ts == rawTs {
		raw = ts
		if ev.RawTs != nil && !math.IsNaN(*ev.RawTs) && !math.IsInf(*ev.RawTs, 0) {
			raw = *ev.RawTs
		}
	} else if validTs {
		raw = rawTs
	} else {
		raw = ts
	}
	_, existed := st.sessions[ev.SessionID]
	s := st.ensure(ev.SessionID, ev.Harness, ts)
	m := st.meta[s.ID]
	if far {
		if m.futureSeen == nil {
			m.futureSeen = &fmap{}
		}
		if _, ok := m.futureSeen.get(rawTs); !ok {
			m.futureSeen.setNew(rawTs, ts)
			if len(m.futureSeen.m) > futureSeenMax {
				m.futureSeen.dropOldest()
			}
		}
	}
	if !existed {
		changed.add(s.ID)
		changed.adoptH(s.Harness) // a new session may be the child an earlier spawn hint is waiting for
		if !validTs {
			m.startUnset = true
		}
	}

	// A missing ts must never move startedAt; an unset start is filled by the first valid ts.
	if validTs && (ts < s.StartedAt || m.startUnset) {
		s.StartedAt = ts
		m.startUnset = false
		changed.add(s.ID)
		// A parentless session, or one adopted by a spawn hint, may now fit another hint's window (or none).
		if s.ParentID == "" || s.InferredParent {
			changed.adoptH(s.Harness)
		}
	}
	// A title (rename, generated summary) is metadata, not agent activity: it must not revive a finished turn.
	if ts > s.LastActivityAt && ev.Type != "title" {
		s.LastActivityAt = ts
		changed.add(s.ID)
	}

	if ev.Cwd != "" {
		// Shown cwd = the newest event's; the start cwd (earliest event's) is what spawn adoption compares, so
		// neither depends on the order a session's events arrive in.
		if validTs && ts < m.startCwdTs {
			was := m.startCwd
			m.startCwd = ev.Cwd
			m.startCwdTs = ts
			// The adoption tie-break compares start cwds (as a candidate and as a spawner): re-match on a change.
			if was != ev.Cwd {
				for h := range st.spawns {
					changed.adoptH(h)
				}
			}
		}
		if !validTs || ts >= m.cwdTs {
			if validTs {
				m.cwdTs = ts
			}
			if s.Cwd != ev.Cwd {
				// With no timestamped cwd yet, the shown cwd stands in for the start cwd in the tie-break: re-match.
				if m.startCwd == "" {
					for h := range st.spawns {
						changed.adoptH(h)
					}
				}
				s.Cwd = ev.Cwd
				if b := baseName(ev.Cwd); b != "" {
					s.Project = b
				}
				changed.add(s.ID)
			}
		}
	}
	st.linkParent(s, ev.ParentSessionID, ev.InferredParent, changed)
	if st.setModel(s, m, ev, ts) {
		changed.add(s.ID)
	}

	// Stop reason bookkeeping: a later event without a stop reason means the agent moved on.
	// moveTs: the newest turn output without a stop reason. An older stop (replayed or out of order) must not bring
	// back a "your turn" the agent already moved past.
	if ev.StopReason != "" {
		m.stopSeen = true
		if ts >= m.stopTs && ts >= m.moveTs {
			m.stopReason = st.intern(ev.StopReason)
			m.stopTs = ts
		}
	} else if ev.Type == "tool" || ev.Type == "message" {
		if ts > m.moveTs {
			m.moveTs = ts
		}
		if ts > m.stopTs && m.stopReason != "" {
			m.stopReason = ""
		}
	}

	// Pending tool bookkeeping. A call stays pending until its result (by call id when the harness gives one),
	// or until later turn output proves it is over. Heartbeats only prove life.
	callKey := ev.CallID // "" = anon
	newest := func(maxTs float64) (string, *pendCall) {
		bk, var_ := "", (*pendCall)(nil)
		for _, e := range m.pend {
			if e.v.ts <= maxTs && (var_ == nil || e.v.ts >= var_.ts) {
				bk, var_ = e.key, e.v
			}
		}
		return bk, var_
	}
	resolve := func(k string) {
		m.pendDelete(k)
		if k != anon {
			st.addDone(m, k)
		}
	}
	toolName := ""
	if ev.Tool != nil {
		toolName = ev.Tool.Name
	}
	switch ev.Type {
	case "tool":
		cur := m.pendGet(callKey)
		if callKey != anon && m.doneCalls.has(callKey) {
			// replay of a call that already has its result
		} else if cur == nil || (callKey == anon && ts >= cur.ts) || (callKey != anon && ts > cur.ts) {
			name := toolName
			if name == "" {
				name = "tool"
			}
			m.pendSet(callKey, &pendCall{ts: ts, name: name})
			if len(m.pend) > pendingMax {
				m.pend = append(m.pend[:0:0], m.pend[1:]...)
			}
		}
	case "progress":
		if ev.Heartbeat {
			// life only
		} else if ev.ToolStarted {
			if startMarkerHarnesses[s.Harness] {
				m.startMarkers = true
			}
			var tgt *pendCall
			if callKey != anon {
				tgt = m.pendGet(callKey)
			} else {
				_, tgt = newest(ts)
			}
			if tgt != nil && ts >= tgt.ts {
				tgt.started = true
			}
		} else if callKey != anon {
			if c := m.pendGet(callKey); c != nil && ts >= c.ts {
				resolve(callKey)
			} else if c == nil {
				st.addDone(m, callKey) // a result whose call was never seen pending: same cap as resolve()
			}
		} else {
			if k, v := newest(ts); v != nil {
				resolve(k)
			}
		}
	case "message", "end":
		snap := append([]pendEntry(nil), m.pend...)
		for _, e := range snap {
			if ts > e.v.ts {
				resolve(e.key)
			}
		}
	case "usage":
		// Usage rides on assistant records that may be written BETWEEN parallel tool_use blocks, so it can only
		// end calls that have no id of their own.
		if a := m.pendGet(anon); a != nil && ts > a.ts {
			resolve(anon)
		}
	}

	// Pipeline progress: any event may carry a plan; Agent/Task tool calls and their results are paired by call id
	// (claude only: the other harnesses expose no counted data).
	planned := false
	if ev.Plan != nil {
		planned = st.applyPlan(m, ev, ts)
	}
	if s.Harness == "claude" && callKey != anon {
		if ev.Type == "tool" && (asciiEqualFold(toolName, "agent") || asciiEqualFold(toolName, "task")) {
			pl := planOf(m)
			if !pl.agents.has(callKey) && !m.doneCalls.has(callKey) {
				pl.agents.set(callKey, &planAgent{})
				pl.agents.capTo(planCap)
				planned = true
			}
		} else if ev.Type == "progress" && !ev.Heartbeat && !ev.ToolStarted && m.plan != nil {
			if a, ok := m.plan.agents.get(callKey); ok && !a.bg && !a.done {
				a.done = true
				planned = true
			}
		}
	}
	if planned && recompute(s, m) {
		changed.add(s.ID)
	}

	switch ev.Type {
	case "usage":
		st.applyUsage(s, ev, ts, raw, changed)
	case "tool":
		name := toolName
		if name == "" {
			name = "tool"
		}
		summary := ""
		if ev.Tool != nil {
			summary = ev.Tool.Summary
		}
		t := name
		if summary != "" {
			t = name + " " + summary
		}
		text := redact.CutText(t, 200, redact.CutOpts{})
		st.pushTimeline(m, ev.Key, ts, "tool", text)
		if st.pushActivity(s, m, ev.Key, ts, "tool", text) {
			changed.add(s.ID)
		}
	case "message":
		if ev.Text != "" {
			text := redact.CutText(ev.Text, 200, redact.CutOpts{}) // never half a token: a cut secret escapes the output redactor
			typ := "message"
			if ev.Role == "user" {
				typ = "user"
			}
			st.pushTimeline(m, ev.Key, ts, typ, text)
			if st.pushActivity(s, m, ev.Key, ts, "message", text) {
				changed.add(s.ID)
			}
		}
	case "exit":
		if ts > m.exitTs {
			m.exitTs = ts
		}
	case "spawn":
		h := ""
		if ev.Spawn != nil {
			h = ev.Spawn.Harness
		}
		key := ev.Key
		if key == "" {
			key = s.ID + ":spawn:" + jsNum(ts) + ":" + h
		}
		if h == "" || !validTs || st.spawnKeys.has(key) {
			break
		}
		st.spawnKeys.add(key)
		if st.spawnKeys.size() > spawnKeysMax {
			st.spawnKeys.dropOldest()
		}
		h = st.intern(h)
		st.spawns[h] = append(st.spawns[h], &spawnHint{key: key, ts: ts, parentID: s.ID, cwd: ev.Cwd})
		changed.adoptH(h)
	case "title":
		if ev.Title != "" && ts >= m.titleTs {
			m.titleTs = ts
			if s.Title != ev.Title {
				s.Title = ev.Title
				changed.add(s.ID)
			}
		}
	case "session":
		if ev.Title != "" && s.Title == "" && ts >= m.titleTs {
			s.Title = ev.Title
			changed.add(s.ID)
		}
	}
}

func (st *Store) emit(ids map[string]struct{}) {
	if len(ids) == 0 {
		return
	}
	ls := append([]*listener(nil), st.listeners...)
	for _, fn := range ls {
		func() {
			defer func() { _ = recover() }() // listener errors must not break the reducer
			(*fn)(ids)
		}()
	}
}

// Apply reduces a batch of events and returns the ids of the sessions that really changed.
func (st *Store) Apply(events []event.Event) map[string]struct{} {
	changed := &changeSet{ids: map[string]struct{}{}, adopt: map[string]struct{}{}} // adopt: harnesses whose spawn hints / new roots need a matching pass
	for i := range events {
		st.applyOne(&events[i], changed)
	}
	if len(changed.adopt) > 0 && !st.deferAdoption() {
		st.adoptAll(changed)
		if !st.holdSpawnCap {
			st.capSpawns()
		}
	}
	changed.adopt = nil
	st.enforceTimelineCap()
	st.emit(changed.ids)
	return changed.ids
}

// capSpawns keeps the newest hints per harness. It runs after the matching pass and goes by ts, not arrival: a cold scan
// reads the newest file first, so evicting on push would drop hints before they were ever matched (and make the tree
// depend on read order).
func (st *Store) capSpawns() {
	for h, list := range st.spawns {
		if len(list) <= spawnMax {
			continue
		}
		sort.SliceStable(list, func(a, b int) bool {
			if list[a].ts != list[b].ts {
				return list[a].ts < list[b].ts
			}
			return cmpStr(list[a].key, list[b].key) < 0
		})
		st.spawns[h] = append([]*spawnHint(nil), list[len(list)-spawnMax:]...)
	}
}

// deferAdoption reports whether this batch leaves the matching pass to a later one. A pass costs O(hints + sessions);
// while the cap is held the list grows with the whole history, so a pass per file would be quadratic. Up to the cap
// every batch matches as usual; above it a pass waits until the skipped batches are 1/8 of the hints.
func (st *Store) deferAdoption() bool {
	if !st.holdSpawnCap {
		return false
	}
	n := 0
	for _, list := range st.spawns {
		n += len(list)
	}
	if n > spawnMax && st.adoptSkipped < n/8 {
		st.adoptSkipped++
		return true
	}
	st.adoptSkipped = 0
	return false
}

// HoldSpawnCap suspends the spawn hint cap during the initial scan: the scan arrives file by file, and a hint evicted
// after one file could never adopt a child that is read later. Releasing it runs the pass that is still due, applies the
// cap and returns the ids of the sessions that pass changed (like Apply).
func (st *Store) HoldSpawnCap(on bool) map[string]struct{} {
	st.holdSpawnCap = on
	if on {
		return nil
	}
	ids := st.SettleAdoption()
	st.capSpawns()
	return ids
}

// SettleAdoption runs a matching pass that is still due (see deferAdoption) and returns the ids it changed. Callers that
// act on the tree as a whole (hiding a session with its children) need it complete.
func (st *Store) SettleAdoption() map[string]struct{} {
	if st.adoptSkipped == 0 {
		return nil
	}
	st.adoptSkipped = 0
	changed := &changeSet{ids: map[string]struct{}{}}
	st.adoptAll(changed)
	st.emit(changed.ids)
	return changed.ids
}

// Tick recomputes statuses and attention at `at` (NaN = now()) and returns the transitions. hints may be nil.
func (st *Store) Tick(at float64, hints map[string]Hint) []Transition {
	if math.IsNaN(at) {
		at = st.now()
	}
	conf := st.conf
	transitions := []Transition{}
	changed := &changeSet{ids: map[string]struct{}{}}
	// Statuses from the previous tick: a one-tick lag is fine and avoids ordering the tree.
	busyParents := map[string]bool{}
	for _, id := range st.order {
		s := st.sessions[id]
		if s.ParentID != "" && s.Status == "running" {
			busyParents[s.ParentID] = true
		}
	}
	for _, id := range st.order {
		s := st.sessions[id]
		m := st.meta[id]
		hint, hasHint := hints[id]
		hintAlive := hasHint && hint.PidAlive != nil && *hint.PidAlive
		hintDead := hasHint && hint.PidAlive != nil && !*hint.PidAlive
		orchestratingNow := busyParents[id]
		if len(m.timeline) > 0 && s.Status != "running" && s.Status != "waiting" && at-s.LastActivityAt > timelineKeepMs && !hintAlive {
			st.dropTimeline(s, m)
		}
		if s.Status == "finished" && m.finishedAt == s.LastActivityAt && !hintAlive && !orchestratingNow {
			continue
		}
		exited := m.exitTs >= s.LastActivityAt
		in := StatusInput{LastActivityAt: s.LastActivityAt, LastStopReason: m.stopReason, Exited: exited}
		if hasHint {
			a := hintAlive
			in.PidAlive = &a
			in.RegistryStatus = hint.RegistryStatus
		}
		computed := ComputeStatus(in, at, conf)
		// An unresolved tool call with no sign of a dead process (a long silent command): not finished yet.
		pendingLive := len(m.pend) > 0 && !exited && !hintDead
		if computed == "finished" && pendingLive && at-s.LastActivityAt < conf.PendingHoldMs {
			computed = "idle"
		}
		// A quiet parent with a running child is orchestrating, not idle and certainly not finished.
		orchestrating := orchestratingNow && !exited && (computed == "idle" || computed == "finished")
		if orchestrating {
			computed = "running"
		}
		next := computed
		if computed == "running" || computed == "waiting" {
			m.hasNonRunning = false
			m.wasActive = true
			m.lastActive = computed
			if computed == "running" {
				m.sawRunning = true
			}
		} else {
			if !m.hasNonRunning {
				m.hasNonRunning = true
				m.nonRunningSince = at
			}
			if computed == "finished" && s.Status != "finished" && at-m.nonRunningSince < conf.GraceMs {
				next = "idle"
			}
		}
		// "Stopped mid-turn" needs evidence: only harnesses that report stop reasons, never after an exit marker.
		midTurn := m.stopSeen && !IsTerminalStop(m.stopReason) && !exited && !pendingLive
		from := func() string {
			if m.wasActive {
				return m.lastActive
			}
			return "idle"
		}
		// A live CLI never becomes 'finished', but once its turn is complete (idle/waiting) and it has
		// stayed quiet for finishMs, report ONE finish per lastActivityAt so the user is notified.
		if hintAlive && (computed == "idle" || computed == "waiting") && at-s.LastActivityAt >= conf.FinishMs && m.finishedAt != s.LastActivityAt {
			transitions = append(transitions, Transition{ID: s.ID, From: from(), To: "finished", IsRoot: st.rootLike(s), LastActivityAt: s.LastActivityAt, MidTurn: midTurn})
			m.wasActive = false
			m.finishedAt = s.LastActivityAt
		}
		// INVARIANT: an open CLI (live pid) that has been quiet for finishMs is done with its turn. It can never
		// become 'finished', so without this the registry's 'waiting' / a terminal stop would pin "your turn"
		// attention (and the Waiting counter) forever. Same moment as the finish transition above; any new
		// activity moves lastActivityAt and revives the normal states.
		liveQuiet := hintAlive && (computed == "idle" || computed == "waiting") && at-s.LastActivityAt >= conf.FinishMs
		if liveQuiet && next == "waiting" {
			next = "idle"
		}
		if next == "finished" {
			if s.Status != "finished" && m.finishedAt != s.LastActivityAt {
				transitions = append(transitions, Transition{ID: s.ID, From: from(), To: "finished", IsRoot: st.rootLike(s), LastActivityAt: s.LastActivityAt, MidTurn: midTurn})
				m.wasActive = false
			}
			m.finishedAt = s.LastActivityAt
		}
		if s.Status != next {
			s.Status = next
			changed.add(s.ID)
			if m.plan != nil {
				recompute(s, m) // a finished session shows no running subagents / workflow
			}
		}

		// ---- attention: does this session need the human? ----
		kind := ""
		var pend *pendCall // the pending call the attention is about
		if next != "finished" && !orchestrating {
			quiet := at - s.LastActivityAt
			// Oldest unresolved call; a long tool anywhere keeps the session from being "stalled"/"tool-quiet".
			var p, unstarted *pendCall
			longTool := false
			for _, e := range m.pend {
				v := e.v
				if p == nil || v.ts < p.ts {
					p = v
				}
				if longTools[strings.ToLower(v.name)] {
					longTool = true
				} else if !v.started && (unstarted == nil || v.ts < unstarted.ts) {
					unstarted = v
				}
			}
			pend = p
			switch {
			case st.rootLike(s) && !liveQuiet && (computed == "waiting" || (IsTerminalStop(m.stopReason) && !exited)):
				kind = "input" // a subagent's turn end is its parent's business
			case unstarted != nil && m.startMarkers && quiet >= conf.PermissionMs:
				kind, pend = "permission", unstarted
			// A live CLI whose turn is over (liveQuiet) is simply left open: not stalled. With an unresolved call it may
			// still be stuck, but only until pendingHoldMs; after that an open-but-abandoned window would pin a
			// "may be stuck" row on the Score and the Waiting counter for days. (Permission prompts above still win.)
			case liveQuiet && quiet >= conf.PendingHoldMs:
				kind = ""
			case quiet >= conf.StallMs && !longTool && (p != nil || (hasHint && hintAlive && !liveQuiet)):
				kind = "stalled"
			case p != nil && quiet >= conf.PermissionMs && !longTool:
				kind = "tool-quiet"
			}
		}
		// `since` is when the condition began (from the transcript), not when this tick noticed it, so a
		// restart or a slow tick never resets "waiting for 12 min" to "just now".
		since := 0.0
		if kind != "" {
			if (kind == "permission" || kind == "tool-quiet") && pend != nil {
				since = pend.ts
			} else {
				since = s.LastActivityAt
			}
		}
		withTool := kind != "" && kind != "input" && pend != nil
		tool := ""
		if withTool {
			tool = pend.name
		}
		curKind := ""
		if s.Attention != nil {
			curKind = s.Attention.Kind
		}
		if curKind != kind || (kind != "" && (s.Attention.Since != since || s.Attention.Tool != tool)) {
			if kind != "" {
				s.Attention = &Attention{Kind: kind, Since: since, Tool: tool}
			} else {
				s.Attention = nil
			}
			changed.add(s.ID)
		}
		if kind != "" && kind != "tool-quiet" && m.sawRunning {
			hold := 0.0
			if kind == "input" {
				hold = conf.GraceMs // a quick reply cancels the "your turn" ping
			}
			stamp := kind + ":" + jsNum(s.LastActivityAt)
			if at-s.Attention.Since >= hold && m.attNotified != stamp {
				m.attNotified = stamp
				m.sawRunning = false
				transitions = append(transitions, Transition{ID: s.ID, From: "running", To: "attention", Kind: kind, IsRoot: st.rootLike(s), LastActivityAt: s.LastActivityAt, Tool: tool})
			}
		}
	}
	st.enforceTimelineCap()
	st.emit(changed.ids)
	return transitions
}

// pendingOf: the call worth showing: the oldest one not started yet, else the newest.
func pendingOf(m *meta) *PendingTool {
	var un, last *pendCall
	for _, e := range m.pend {
		v := e.v
		if !v.started && (un == nil || v.ts < un.ts) {
			un = v
		}
		if last == nil || v.ts >= last.ts {
			last = v
		}
	}
	v := un
	if v == nil {
		v = last
	}
	if v == nil {
		return nil
	}
	return &PendingTool{Name: v.name, Since: v.ts, Started: v.started}
}

// Detail returns the detail for one session (the longer timeline ring plus its pending tool), nil when unknown.
func (st *Store) Detail(id string) *Detail {
	s := st.sessions[id]
	if s == nil {
		return nil
	}
	m := st.meta[id]
	tl := make([]TimelineEntry, len(m.timeline))
	for i, e := range m.timeline {
		tl[i] = TimelineEntry{Ts: e.ts, Type: e.typ, Text: e.text, Key: e.pub}
	}
	return &Detail{ID: id, Timeline: tl, PendingTool: pendingOf(m), Exited: m.exitTs >= s.LastActivityAt}
}

// PerfOf returns the derived perf state of one session (read-only copy), or nil for an unknown session.
// Ring: valid speed samples, oldest first, last perfRingMax. LiveTps: the newest ring entry when younger than
// liveTpsMs on the injected clock, else nil. Errors: {count, recent} (last errorsRecentMax failures, oldest first).
// LastPrompt: prompt tokens (in+cacheRead+cacheWrite) of the newest call that had any, with its model/provider.
func (st *Store) PerfOf(id string) *Perf {
	m := st.meta[id]
	if m == nil {
		return nil
	}
	if m.perfMemo == nil || m.perfMemo.pv != m.pv {
		recs := make([]*UsageRecord, 0, len(m.recs))
		for _, r := range m.recs {
			recs = append(recs, r)
		}
		sort.Slice(recs, func(a, b int) bool {
			if recs[a].Ts != recs[b].Ts {
				return recs[a].Ts < recs[b].Ts
			}
			return recs[a].seq < recs[b].seq // JS: stable sort over Map insertion order
		})
		var ring []PerfSample
		var errs []PerfError
		var lastPrompt *LastPrompt
		for _, r := range recs {
			sp := perf.CallSpeed(perf.SpeedInput{In: r.Tokens.In, Out: r.Tokens.Out, DurationMs: r.DurationMs, TtftMs: r.TtftMs,
				SpeedBasis: r.SpeedBasis, StopReason: r.StopReason, ErrorStatus: r.ErrorStatus})
			if sp != nil {
				ring = append(ring, PerfSample{Ts: r.Ts, Tps: sp.Tps, Basis: sp.Basis, TtftMs: sp.TtftMs, PrefillTps: sp.PrefillTps})
			}
			if er := perf.ClassifyError(r.StopReason, r.ErrorStatus, r.ErrorText); er != nil {
				errs = append(errs, PerfError{Ts: r.Ts, Kind: er.Kind, Status: er.Status, Text: nstr(r.ErrorText)})
			}
			if prompt := r.Tokens.In + r.Tokens.CacheRead + r.Tokens.CacheWrite; prompt > 0 {
				lastPrompt = &LastPrompt{Tokens: prompt, Model: nstr(r.Model), Provider: nstr(r.Provider), Ts: r.Ts}
			}
		}
		if len(ring) > perfRingMax {
			ring = append([]PerfSample(nil), ring[len(ring)-perfRingMax:]...)
		}
		pm := &perfMemo{pv: m.pv, ring: ring, errCount: len(errs), lastPrompt: lastPrompt}
		if len(errs) > errorsRecentMax {
			errs = errs[len(errs)-errorsRecentMax:]
		}
		pm.recent = append([]PerfError(nil), errs...)
		m.perfMemo = pm
	}
	p := m.perfMemo
	out := &Perf{Ring: append([]PerfSample{}, p.ring...), Errors: PerfErrors{Count: p.errCount, Recent: append([]PerfError{}, p.recent...)}}
	if n := len(p.ring); n > 0 {
		last := p.ring[n-1]
		if st.now()-last.Ts < liveTpsMs {
			out.LiveTps = &LiveTps{Tps: last.Tps, Basis: last.Basis, TtftMs: last.TtftMs, PrefillTps: last.PrefillTps}
		}
	}
	if p.lastPrompt != nil {
		lp := *p.lastPrompt
		out.LastPrompt = &lp
	}
	return out
}

// Snapshot returns the live sessions (insertion order) plus totals.
func (st *Store) Snapshot() Snapshot {
	all := st.List()
	var tokens Tokens
	var costMicro int64
	running := 0
	for _, s := range all {
		tokens.In += s.Tokens.In
		tokens.Out += s.Tokens.Out
		tokens.CacheRead += s.Tokens.CacheRead
		tokens.CacheWrite += s.Tokens.CacheWrite
		costMicro += st.meta[s.ID].costMicro
		if s.Status == "running" {
			running++
		}
	}
	return Snapshot{Sessions: all, Totals: Totals{Sessions: len(all), Running: running, Tokens: tokens, ReportedCost: float64(costMicro) / micro}}
}

// UsageRecords returns copies of every usage record with the owning session's project, in key insertion order
// (JS Map order: a replaced key keeps its position).
func (st *Store) UsageRecords() []UsageView {
	out := make([]UsageView, 0, len(st.usages))
	for _, r := range st.usages {
		p := "unknown"
		if s := st.sessions[r.SessionID]; s != nil {
			p = s.Project
		}
		out = append(out, UsageView{UsageRecord: *r, Project: p})
	}
	sort.Slice(out, func(a, b int) bool { return out[a].ord < out[b].ord })
	return out
}

// ForEachUsage calls fn for every stored usage record (no copies; fn must not keep or modify r).
func (st *Store) ForEachUsage(fn func(r *UsageRecord, project string)) {
	for _, r := range st.usages {
		p := "unknown"
		if s := st.sessions[r.SessionID]; s != nil {
			p = s.Project
		}
		fn(r, p)
	}
}

// Get returns the live session or nil.
func (st *Store) Get(id string) *Session { return st.sessions[id] }

// List returns the live sessions in insertion order.
func (st *Store) List() []*Session {
	out := make([]*Session, len(st.order))
	for i, id := range st.order {
		out[i] = st.sessions[id]
	}
	return out
}

// ParkedChildren returns the child ids waiting for parentID to appear.
func (st *Store) ParkedChildren(parentID string) []string {
	return append([]string{}, st.parked[parentID]...)
}

// OnChange registers a listener for Apply/Tick changes and returns its unsubscribe function.
func (st *Store) OnChange(fn func(ids map[string]struct{})) func() {
	p := &fn
	st.listeners = append(st.listeners, p)
	return func() {
		for i, x := range st.listeners {
			if x == p {
				st.listeners = append(st.listeners[:i:i], st.listeners[i+1:]...)
				return
			}
		}
	}
}

// Forget drops one session (and its usage records) completely, e.g. when a hidden project is learned late.
func (st *Store) Forget(id string) (ok bool) {
	defer func() {
		if recover() != nil {
			ok = false
		}
	}()
	if id == "" {
		return false
	}
	s := st.sessions[id]
	if s == nil {
		return false
	}
	if s.ParentID != "" {
		if p := st.sessions[s.ParentID]; p != nil {
			kept := make([]string, 0, len(p.Children))
			for _, c := range p.Children {
				if c != id {
					kept = append(kept, c)
				}
			}
			p.Children = kept
		}
	}
	for _, cid := range s.Children {
		if c := st.sessions[cid]; c != nil && c.ParentID == id {
			c.ParentID = ""
		}
	}
	for pid := range st.parked {
		st.parkedDelete(pid, id)
	}
	delete(st.parked, id)
	if m := st.meta[id]; m != nil {
		for k := range m.recs {
			delete(st.usages, k)
		}
		// JS keeps tlTotal as is here; Go releases the forgotten timeline from the total (the JS drift only made
		// the global cap trigger early).
		st.tlTotal -= len(m.timeline)
	}
	delete(st.meta, id)
	delete(st.sessions, id)
	if i := indexOf(st.order, id); i >= 0 {
		st.order = append(st.order[:i:i], st.order[i+1:]...)
	}
	for h, list := range st.spawns {
		var next []*spawnHint
		for _, sp := range list {
			if sp.parentID != id && sp.child != id {
				next = append(next, sp)
			}
		}
		if len(next) > 0 {
			st.spawns[h] = next
		} else {
			delete(st.spawns, h)
		}
	}
	return true
}
