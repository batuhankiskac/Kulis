// Package repocommits is the port of src/core/repo-commits.js: pure reflog parser + bounded repo/commit timeline
// builder.
//
// Invariants (same as the JS module):
//   - Never runs git or any child process: the caller reads the reflog text (project.Resolver.ReadReflog) and passes
//     it in; this package is pure/in-memory.
//   - Author identity (name and email) is ignored during parsing and never enters an entry. Messages are
//     clipped/scrubbed through safe.Clip; shas and timestamps are validated (malformed, absurd or future lines are
//     skipped).
//   - ParseReflog returns newest first, deduped by (sha, ts, message), capped by limit (max 1000).
//   - Commits reads per root via the injected ReadReflog(root), caches parsed entries by root+branch for CacheMs
//     (bounded), and never returns or logs root - projects carry only key/name/branch/commits.
//   - Matching: commit/merge entries (only) match the nearest same-project session whose active interval
//     [startedAt, lastActivityAt] lies within +/-30 min of the commit ts: smallest distance to the interval wins,
//     ties go to the latest session start. Other kinds have matched: nil.
//   - Never panics on malformed input; all counts/caches are bounded.
package repocommits

import (
	"math"
	"regexp"
	"sort"
	"strconv"
	"strings"

	"kulis/internal/jsx"
	"kulis/internal/safe"
)

const (
	maxReflogLimit = 1000
	maxLineUnits   = 4096 // shas + identity + timestamp + the visible start of the message all fit
	maxScanLines   = 5000
	maxMessage     = 120
	maxSessions    = 10000
	matchWindowMs  = 30 * 60 * 1000
	minTsSec       = 315532800 // 1980-01-01: anything earlier cannot be a real git reflog timestamp
	// DefaultLimit is the JS default of parseReflog's limit.
	DefaultLimit = 200
)

// `<old sha> <new sha> <name> <email> <epoch seconds> <+-HHMM>` before the tab. The identity is matched only to
// validate the line shape; it is never captured.
var (
	headRe = regexp.MustCompile(`(?i)^(?:[0-9a-f]{40}|[0-9a-f]{64}) ([0-9a-f]{40}|[0-9a-f]{64}) \S.* <[^<>]*> (\d{9,12}) ([+-]\d{4})$`)
	tzRe   = regexp.MustCompile(`^[+-](?:[01]\d|2[0-3])[0-5]\d$`)

	mergeRe       = regexp.MustCompile(`(?i)^merge\b`)
	commitMergeRe = regexp.MustCompile(`(?i)^commit \(merge\)`)
	commitRe      = regexp.MustCompile(`(?i)^commit\b`)
	checkoutRe    = regexp.MustCompile(`(?i)^checkout\b`)
	resetRe       = regexp.MustCompile(`(?i)^reset\b`)

	refCheckoutRe = regexp.MustCompile(`(?i)^checkout: moving from .+? to (.+)$`)
	refResetRe    = regexp.MustCompile(`(?i)^reset: moving to (.+)$`)
	refMergeRe    = regexp.MustCompile(`(?i)^merge ([^:]+):`)
)

// Entry is one parsed reflog line.
type Entry struct {
	Sha     string  `json:"sha"`
	Short   string  `json:"short"`
	Ts      float64 `json:"ts"`
	Message string  `json:"message"`
	Kind    string  `json:"kind"` // commit|merge|checkout|reset|other
}

func kindOf(m string) string {
	switch {
	case mergeRe.MatchString(m) || commitMergeRe.MatchString(m):
		return "merge"
	case commitRe.MatchString(m):
		return "commit"
	case checkoutRe.MatchString(m):
		return "checkout"
	case resetRe.MatchString(m):
		return "reset"
	}
	return "other"
}

func isJSSpace(r rune) bool {
	switch r {
	case ' ', '\t', '\n', '\v', '\f', '\r', 0xa0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff:
		return true
	}
	return r >= 0x2000 && r <= 0x200a
}

// headUnits is s.slice(0, n) in UTF-16 units without converting the whole string.
func headUnits(s string, n int) string {
	if len(s) <= n {
		return s
	}
	u := 0
	for i, r := range s {
		w := 1
		if r >= 0x10000 {
			w = 2
		}
		if u+w > n {
			if u < n { // JS keeps the high surrogate of a cut pair; it becomes U+FFFD
				return s[:i] + "\uFFFD"
			}
			return s[:i]
		}
		u += w
	}
	return s
}

// parseLine parses one reflog line (no trailing newline); ok=false for malformed/absurd/future lines.
func parseLine(line string, nowMs float64) (Entry, bool) {
	tab := strings.IndexByte(line, '\t')
	if tab <= 0 {
		return Entry{}, false // reflog format always has `<identity> <ts> <tz>\t<message>`
	}
	head := strings.TrimRightFunc(line[:tab], isJSSpace)
	m := headRe.FindStringSubmatch(head)
	if m == nil || !tzRe.MatchString(m[3]) {
		return Entry{}, false
	}
	sec, err := strconv.ParseInt(m[2], 10, 64)
	if err != nil || sec < minTsSec {
		return Entry{}, false
	}
	ts := float64(float64(sec) * 1000)
	if ts > nowMs {
		return Entry{}, false // future timestamps are corrupt, not activity
	}
	sha := strings.ToLower(m[1])
	msg := safe.Clip(line[tab+1:], maxMessage)
	return Entry{Sha: sha, Short: sha[:7], Ts: ts, Message: msg, Kind: kindOf(msg)}, true
}

func fin(n float64) bool { return !math.IsNaN(n) && !math.IsInf(n, 0) }

// ParseReflog is parseReflog(text, {limit, now}): entries newest first. limit is clamped to 0..1000 (use
// DefaultLimit for the JS default); a non-finite nowMs means the wall clock.
func ParseReflog(text string, limit int, nowMs float64) (out []Entry) {
	out = []Entry{}
	defer func() {
		if recover() != nil {
			out = []Entry{}
		}
	}()
	if text == "" {
		return out
	}
	if limit > maxReflogLimit {
		limit = maxReflogLimit
	}
	if limit <= 0 {
		return out
	}
	if !fin(nowMs) {
		nowMs = jsx.NowMs()
	}
	type ranked struct {
		e     Entry
		order int
	}
	var entries []ranked
	seen := map[string]bool{}
	pos := len(text)
	if text[pos-1] == '\n' {
		pos-- // trailing newline
	}
	scanned := 0
	for pos > 0 && scanned < maxScanLines {
		nl := strings.LastIndexByte(text[:pos], '\n')
		start := nl + 1
		end := pos
		if end > start && text[end-1] == '\r' {
			end-- // CRLF
		}
		line := text[start:end]
		if end-start > maxLineUnits && jsx.Len(text[start:end]) > maxLineUnits {
			line = headUnits(text[start:pos], maxLineUnits)
		}
		scanned++
		if e, ok := parseLine(line, nowMs); ok {
			key := e.Sha + "\x00" + strconv.FormatFloat(e.Ts, 'f', -1, 64) + "\x00" + e.Message
			if !seen[key] {
				seen[key] = true
				entries = append(entries, ranked{e, scanned})
			}
		}
		if nl < 0 {
			break
		}
		pos = nl
	}
	// Newest by timestamp; for equal timestamps the later reflog line (smaller scan order) is newer.
	sort.SliceStable(entries, func(i, j int) bool {
		if entries[i].e.Ts != entries[j].e.Ts {
			return entries[i].e.Ts > entries[j].e.Ts
		}
		return entries[i].order < entries[j].order
	})
	for i, r := range entries {
		if i >= limit {
			break
		}
		out = append(out, r.e)
	}
	return out
}

func clampInt(v *int, def, min, max int) int {
	n := def
	if v != nil {
		n = *v
	}
	if n < min {
		n = min
	}
	if n > max {
		n = max
	}
	return n
}

// refFromMessage is the optional ref hint derived from a reflog message (never from free-form commit subjects).
func refFromMessage(kind, message string) string {
	var m []string
	switch kind {
	case "checkout":
		m = refCheckoutRe.FindStringSubmatch(message)
	case "reset":
		m = refResetRe.FindStringSubmatch(message)
	case "merge":
		m = refMergeRe.FindStringSubmatch(message)
	}
	if m == nil {
		return ""
	}
	return safe.Clip(m[1], 120)
}

type sessIv struct {
	id, harness string
	hasHarness  bool
	start, last float64
	lo, hi      float64
}

func distanceTo(s *sessIv, ts float64) float64 {
	if ts < s.lo {
		return s.lo - ts
	}
	if ts > s.hi {
		return ts - s.hi
	}
	return 0
}

// matchSession: nearest same-project session to a commit ts: distance asc, latest start, latest activity, then id.
func matchSession(list []*sessIv, ts float64) any {
	var best *sessIv
	bestD := math.Inf(1)
	for _, s := range list {
		d := distanceTo(s, ts)
		if d > matchWindowMs {
			continue
		}
		if best == nil || d < bestD || (d == bestD && (s.start > best.start || (s.start == best.start && (s.last > best.last || (s.last == best.last && s.id < best.id))))) {
			best, bestD = s, d
		}
	}
	if best == nil {
		return nil
	}
	var h any
	if best.hasHarness {
		h = best.harness
	}
	return map[string]any{"id": best.id, "harness": h, "distanceMs": bestD}
}

// Options configures New; nil fields take the JS defaults.
type Options struct {
	Now           func() float64
	MaxProjects   *int // default 20, clamped 0..100
	MaxPerProject *int // default 50, clamped 0..200
	CacheMs       *int // default 15000, clamped 0..600000 (0 disables the cache)
}

// ProjectIn is one candidate project. Root is used only to read the reflog and as a cache key.
type ProjectIn struct {
	Key    string
	Name   string
	Root   string
	Branch string
	LastTs float64 // newest session activity; NaN = unknown
}

// SessionIn is one session interval. NaN timestamps are absent.
type SessionIn struct {
	ID             string
	Harness        string
	ProjectKey     string
	StartedAt      float64
	LastActivityAt float64
}

// SnapshotInput is the snapshot() argument.
type SnapshotInput struct {
	At         float64 // NaN = Now()
	Projects   []ProjectIn
	Sessions   []SessionIn
	ReadReflog func(root string) (string, bool) // e.g. project.Resolver.ReadReflog
}

type cacheEntry struct {
	at      float64
	entries []Entry
}

// Commits is createRepoCommits. Not safe for concurrent use (the app serializes calls).
type Commits struct {
	now      func() float64
	maxP     int
	maxPer   int
	ttl      float64
	maxCache int
	cache    map[string]*cacheEntry
	order    []string // cache keys, oldest first (LRU order)
}

// New is createRepoCommits(o).
func New(o Options) *Commits {
	c := &Commits{now: o.Now}
	c.maxP = clampInt(o.MaxProjects, 20, 0, 100)
	c.maxPer = clampInt(o.MaxPerProject, 50, 0, 200)
	c.ttl = float64(clampInt(o.CacheMs, 15000, 0, 10*60000))
	c.maxCache = c.maxP * 4
	if c.maxCache > 200 {
		c.maxCache = 200
	}
	if c.maxCache < 8 {
		c.maxCache = 8
	}
	c.cache = map[string]*cacheEntry{}
	return c
}

func (c *Commits) resolveAt(at float64) (t float64) {
	if fin(at) {
		return at
	}
	defer func() {
		if recover() != nil {
			t = jsx.NowMs()
		}
	}()
	if c.now != nil {
		if v := c.now(); fin(v) {
			return v
		}
	}
	return jsx.NowMs()
}

func (c *Commits) touch(k string) {
	for i, x := range c.order {
		if x == k {
			c.order = append(c.order[:i], c.order[i+1:]...)
			break
		}
	}
	c.order = append(c.order, k)
}

func (c *Commits) drop(k string) {
	delete(c.cache, k)
	for i, x := range c.order {
		if x == k {
			c.order = append(c.order[:i], c.order[i+1:]...)
			break
		}
	}
}

func (c *Commits) readEntries(root, branch string, read func(string) (string, bool), at float64) []Entry {
	if c.maxPer <= 0 {
		return nil
	}
	key := root + "\x00" + branch
	if hit := c.cache[key]; hit != nil && c.ttl > 0 {
		age := at - hit.at
		if age >= 0 && age <= c.ttl {
			c.touch(key) // refresh LRU recency
			return hit.entries
		}
		c.drop(key)
	}
	text, ok := "", false
	if read != nil {
		func() {
			defer func() {
				if recover() != nil {
					text, ok = "", false
				}
			}()
			text, ok = read(root)
		}()
	}
	var entries []Entry
	if ok {
		entries = ParseReflog(text, c.maxPer, at)
	}
	if c.ttl > 0 {
		c.drop(key)
		c.cache[key] = &cacheEntry{at: at, entries: entries}
		c.order = append(c.order, key)
		if len(c.cache) > c.maxCache {
			c.drop(c.order[0])
		}
	}
	return entries
}

// Snapshot builds the timeline {generatedAt, total, projects: [{key, name, branch, commits: [{sha, short, ts,
// message, kind, ref?, matched}]}]}. Project roots never appear in the output.
func (c *Commits) Snapshot(in SnapshotInput) (res map[string]any) {
	tsNow := c.resolveAt(in.At)
	empty := func() map[string]any { return map[string]any{"generatedAt": tsNow, "total": 0, "projects": []any{}} }
	defer func() {
		if recover() != nil {
			res = empty()
		}
	}()
	if c.maxP == 0 || c.maxPer == 0 {
		return empty()
	}
	// Newest session activity first, so a bounded candidate set never drops a recently active project by input order.
	ordered := append([]ProjectIn(nil), in.Projects...)
	lastTsOf := func(p ProjectIn) float64 {
		if fin(p.LastTs) {
			return p.LastTs
		}
		return math.Inf(-1)
	}
	sort.SliceStable(ordered, func(i, j int) bool { return lastTsOf(ordered[i]) > lastTsOf(ordered[j]) })
	processCap := c.maxP * 4
	if processCap > 100 {
		processCap = 100
	}
	if processCap < c.maxP {
		processCap = c.maxP
	}
	var selected []ProjectIn
	seen := map[string]bool{}
	for _, p := range ordered {
		if len(selected) >= processCap {
			break
		}
		if p.Key == "" || p.Root == "" || strings.ContainsRune(p.Root, 0) || seen[p.Key] {
			continue
		}
		seen[p.Key] = true
		selected = append(selected, p)
	}
	if len(selected) == 0 {
		return empty()
	}

	// Index same-project session intervals once (bounded scan).
	byProject := map[string][]*sessIv{}
	sessions := in.Sessions
	if len(sessions) > maxSessions { // the newest ones: a session that started after the first scan comes last
		sessions = append([]SessionIn(nil), sessions...)
		last := func(s SessionIn) float64 {
			if fin(s.LastActivityAt) {
				return s.LastActivityAt
			}
			if fin(s.StartedAt) {
				return s.StartedAt
			}
			return math.Inf(-1)
		}
		sort.SliceStable(sessions, func(i, j int) bool { return last(sessions[i]) > last(sessions[j]) })
		sessions = sessions[:maxSessions]
	}
	for _, s := range sessions {
		if s.ProjectKey == "" || s.ID == "" {
			continue
		}
		s0, l0 := s.StartedAt, s.LastActivityAt
		if !fin(s0) && !fin(l0) {
			continue
		}
		start, last := s0, l0
		if !fin(start) {
			start = l0
		}
		if !fin(last) {
			last = s0
		}
		iv := &sessIv{id: safe.Clip(s.ID, 200), start: start, last: last, lo: math.Min(start, last), hi: math.Max(start, last)}
		if s.Harness != "" {
			iv.harness, iv.hasHarness = safe.Clip(s.Harness, 60), true
		}
		if iv.id == "" {
			continue
		}
		byProject[s.ProjectKey] = append(byProject[s.ProjectKey], iv)
	}

	type outP struct {
		key     string
		m       map[string]any
		firstTs float64
		n       int
	}
	var outs []outP
	for _, p := range selected {
		entries := c.readEntries(p.Root, p.Branch, in.ReadReflog, tsNow)
		if len(entries) == 0 {
			continue
		}
		sess := byProject[p.Key]
		var branch any
		if b := strings.TrimFunc(p.Branch, isJSSpace); b != "" {
			branch = safe.Clip(b, 120)
		}
		commits := []any{}
		for _, e := range entries {
			if len(commits) >= c.maxPer {
				break
			}
			var matched any
			if e.Kind == "commit" || e.Kind == "merge" {
				matched = matchSession(sess, e.Ts)
			}
			cm := map[string]any{"sha": e.Sha, "short": e.Short, "ts": e.Ts, "message": e.Message, "kind": e.Kind, "matched": matched}
			if ref := refFromMessage(e.Kind, e.Message); ref != "" {
				cm["ref"] = ref
			}
			commits = append(commits, cm)
		}
		name := p.Name
		if name == "" {
			name, _, _ = strings.Cut(p.Key, "#")
		}
		key := safe.Clip(p.Key, 200)
		outs = append(outs, outP{key: key, firstTs: entries[0].Ts, n: len(commits),
			m: map[string]any{"key": key, "name": safe.Clip(name, 120), "branch": branch, "commits": commits}})
	}
	sort.SliceStable(outs, func(i, j int) bool {
		if outs[i].firstTs != outs[j].firstTs {
			return outs[i].firstTs > outs[j].firstTs
		}
		return outs[i].key < outs[j].key
	})
	projects := []any{}
	total := 0
	for i, o := range outs {
		if i >= c.maxP {
			break
		}
		projects = append(projects, o.m)
		total += o.n
	}
	return map[string]any{"generatedAt": tsNow, "total": total, "projects": projects}
}
