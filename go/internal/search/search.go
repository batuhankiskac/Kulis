// Package search is the port of src/core/search.js: a bounded in-memory full-text index over the transcript text
// the adapters already emit (user/assistant message text, tool names + summaries, edited file paths).
//
// Invariants (same as the JS module):
//   - Text is passed through the injected Redact BEFORE it is stored (clipped to 400 UTF-16 units afterwards, never
//     ending in half a surrogate pair), and returned snippets are redacted once more, so a secret-like string never
//     leaves through a result. A returned snippet is a window of at most 160 units around the first hit, ranges
//     (UTF-16 offsets) relative to it.
//   - Bounded: at most PerSession (500) live snippets per session and Global (50000) overall; the oldest
//     snippet (by its time) is evicted first. Nothing is persisted.
//   - Events replayed with the same ev.Key are indexed once (bounded key set of Global keys).
//   - Query is a case-insensitive AND of whitespace-separated tokens (substring match, NFC on both sides), newest ts
//     first, with a deadline checked every 256 snippets (clock = the injected Now) and a result cap of 1..50.
//   - Never panics: bad input degrades to no-op / empty results.
//
// Memory: an entry keeps its text once, plus a folded copy only when folding changed it; harness and project names
// are interned (bounded).
package search

import (
	"math"
	"sort"
	"strings"
	"unicode"
	"unicode/utf16"

	"kulis/internal/event"
	"kulis/internal/jsx"
	"kulis/internal/nfc"
)

const (
	clipUnits  = 400
	snipUnits  = 160 // the API redactor clips strings to 160 chars; a longer snippet would lose the hit
	maxTokens  = 8   // tokens highlighted in a snippet
	maxQTokens = 128 // distinct tokens that filter
	internMax  = 4096
)

// Options configures New. Zero fields take the JS defaults.
type Options struct {
	Redact     func(s string) string // default: identity
	Now        func() float64        // default: wall clock (epoch ms)
	PerSession int                   // default 500
	Global     int                   // default 50000
}

// Meta is the per-event context of Index ({harness, project} in JS).
type Meta struct {
	Harness string
	Project string
}

type kind uint8

const (
	kUser kind = iota
	kAssistant
	kTool
	kFile
)

var kindNames = [...]string{"user", "assistant", "tool", "file"}

type entry struct {
	key                   string // of its event, "" = none
	sid, harness, project string
	text                  string
	lower                 string // "" = same as text
	ts                    float64
	kind                  kind
	dead                  bool
}

func (e *entry) folded() string {
	if e.lower == "" {
		return e.text
	}
	return e.lower
}

type sessList struct {
	sid   string // the one stored copy of the session id, shared by its entries
	list  []*entry
	head  int
	count int
}

// Search is the index. Not safe for concurrent use (the app serializes ingest and queries).
type Search struct {
	redact     func(string) string
	now        func() float64
	perSession int
	global     int

	queue    []*entry
	head     int
	live     int
	bySid    map[string]*sessList
	held     map[string]int // live snippets per event key: never indexed again, also when gone from seen
	seen     map[string]struct{}
	seenQ    []string
	seenHead int
	intern   map[string]string
}

// New is createSearch.
func New(o Options) *Search {
	s := &Search{redact: o.Redact, now: o.Now, perSession: o.PerSession, global: o.Global,
		bySid: map[string]*sessList{}, held: map[string]int{}, seen: map[string]struct{}{}, intern: map[string]string{}}
	if s.now == nil {
		s.now = jsx.NowMs
	}
	if s.perSession <= 0 {
		s.perSession = 500
	}
	if s.global <= 0 {
		s.global = 50000
	}
	return s
}

func (s *Search) clock() (t float64) {
	defer func() {
		if recover() != nil {
			t = jsx.NowMs()
		}
	}()
	return s.now()
}

func (s *Search) scrub(t string) (out string) {
	if s.redact == nil {
		return t
	}
	defer func() {
		if recover() != nil {
			out = ""
		}
	}()
	return s.redact(t)
}

func (s *Search) in(v string) string {
	if v == "" {
		return ""
	}
	if x, ok := s.intern[v]; ok {
		return x
	}
	if len(s.intern) < internMax && len(v) <= 256 {
		v = strings.Clone(v)
		s.intern[v] = v
	}
	return v
}

// Size is size(): the number of live snippets.
func (s *Search) Size() int { return s.live }

// ---------------------------------------------------------------- text helpers

// fold is the length-preserving lower-case fold of the JS module (String.prototype.toLowerCase after U+0130 became
// "i"): a rune whose lower case has a different UTF-16 length is kept as it is, and a capital sigma at the end of a
// word becomes the final form, as in JS.
func fold(t string) string {
	need := false
	for i := 0; i < len(t); i++ {
		if c := t[i]; c >= 0x80 || (c >= 'A' && c <= 'Z') {
			need = true
			break
		}
	}
	if !need {
		return t
	}
	if strings.ContainsRune(t, 0x3A3) {
		return foldSigma(t)
	}
	var b strings.Builder
	b.Grow(len(t))
	for _, r := range t {
		b.WriteRune(lowerRune(r))
	}
	return b.String()
}

func lowerRune(r rune) rune {
	if r == 0x130 {
		return 'i'
	}
	l := unicode.ToLower(r)
	if (l >= 0x10000) != (r >= 0x10000) {
		return r
	}
	return l
}

func isCased(r rune) bool {
	return unicode.IsUpper(r) || unicode.IsLower(r) || unicode.IsTitle(r)
}

func isCaseIgnorable(r rune) bool {
	switch r {
	case '\'', '.', ':', '^', '`', 0xB7, 0x2018, 0x2019, 0x2024, 0xFE52, 0xFE55, 0xFF07, 0xFF0E, 0xFF1A:
		return true
	}
	return unicode.In(r, unicode.Mn, unicode.Me, unicode.Cf, unicode.Lm, unicode.Sk)
}

// foldSigma is fold with the Final_Sigma rule of toLowerCase.
func foldSigma(t string) string {
	rs := []rune(t)
	var b strings.Builder
	b.Grow(len(t))
	for i, r := range rs {
		if r != 0x3A3 {
			b.WriteRune(lowerRune(r))
			continue
		}
		before := false
		for j := i - 1; j >= 0; j-- {
			if isCaseIgnorable(rs[j]) {
				continue
			}
			before = isCased(rs[j])
			break
		}
		after := false
		for j := i + 1; j < len(rs); j++ {
			if isCaseIgnorable(rs[j]) {
				continue
			}
			after = isCased(rs[j])
			break
		}
		if before && !after {
			b.WriteRune(0x3C2)
		} else {
			b.WriteRune(0x3C3)
		}
	}
	return b.String()
}

// clipUnitsNoHalf is s.slice(0, n) without a trailing high surrogate (a pair is never cut in half).
func clipUnitsNoHalf(t string, n int) string {
	u := 0
	for i, r := range t {
		w := 1
		if r >= 0x10000 {
			w = 2
		}
		if u+w > n {
			return t[:i]
		}
		u += w
	}
	return t
}

func isJSSpace(r rune) bool {
	switch r {
	case ' ', '\t', '\n', '\v', '\f', '\r', 0xa0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff:
		return true
	}
	return r >= 0x2000 && r <= 0x200a
}

// unitsOf is the UTF-16 length of s.
func unitsOf(t string) int {
	n := 0
	for _, r := range t {
		if r >= 0x10000 {
			n += 2
		} else {
			n++
		}
	}
	return n
}

// ---------------------------------------------------------------- indexing

func (s *Search) compactSession(l *sessList) {
	if len(l.list)-l.head > 2*l.count+64 {
		keep := make([]*entry, 0, l.count)
		for _, x := range l.list[l.head:] {
			if !x.dead {
				keep = append(keep, x)
			}
		}
		l.list, l.head = keep, 0
	}
}

func (s *Search) kill(e *entry) {
	if e.dead {
		return
	}
	e.dead = true
	s.live--
	if n := s.held[e.key]; n > 1 {
		s.held[e.key] = n - 1
	} else {
		delete(s.held, e.key)
	}
	if l := s.bySid[e.sid]; l != nil {
		l.count--
		if l.count <= 0 {
			delete(s.bySid, e.sid)
		} else {
			s.compactSession(l)
		}
	}
}

// compact drops dead entries from the queue once they dominate.
func (s *Search) compact() {
	span := len(s.queue) - s.head
	if span > 2*s.live+1024 || (s.head > 4096 && s.head > len(s.queue)/2) {
		keep := make([]*entry, 0, s.live)
		for _, x := range s.queue[s.head:] {
			if !x.dead {
				keep = append(keep, x)
			}
		}
		s.queue, s.head = keep, 0
	}
}

func (s *Search) push(key, sid, harness, project string, ts float64, k kind, raw string) {
	text := clipUnitsNoHalf(s.scrub(nfc.String(raw)), clipUnits)
	if strings.TrimFunc(text, isJSSpace) == "" {
		return
	}
	text = strings.Clone(text) // never pin a large redacted/raw buffer
	e := &entry{key: key, harness: s.in(harness), project: s.in(project), ts: ts, kind: k, text: text}
	if l := fold(text); l != text {
		e.lower = l
	}
	s.queue = append(s.queue, e)
	s.live++
	if key != "" {
		s.held[key]++
	}
	l := s.bySid[sid]
	if l == nil {
		l = &sessList{sid: strings.Clone(sid)}
		s.bySid[l.sid] = l
	}
	sid = l.sid
	e.sid = sid
	// In time order, so the session cap drops the oldest snippet also when a transcript is read again.
	l.list = append(l.list, e)
	for i := len(l.list) - 1; i > l.head && l.list[i-1].ts > ts; i-- {
		l.list[i], l.list[i-1] = l.list[i-1], l.list[i]
	}
	l.count++
	for l.count > s.perSession && l.head < len(l.list) {
		old := l.list[l.head]
		l.list[l.head] = nil
		l.head++
		s.kill(old) // may delete l from bySid when it empties
		if _, ok := s.bySid[sid]; !ok {
			break
		}
	}
	if l.head > 256 && l.head > len(l.list)/2 {
		l.list = append([]*entry(nil), l.list[l.head:]...)
		l.head = 0
	}
	if s.live > s.global {
		s.evictOldest()
	}
	s.compact()
}

// evictOldest drops the oldest snippets by their time (the first indexed among equal times). A large index gives up
// 1/16 of its cap at once, so the sort is rare.
// The first scan reads the newest files first: dropping the first indexed ones would lose the recent sessions to the old
// ones that are read later.
func (s *Search) evictOldest() {
	live := make([]*entry, 0, s.live)
	for _, x := range s.queue[s.head:] {
		if x != nil && !x.dead {
			live = append(live, x)
		}
	}
	byTime := append([]*entry(nil), live...)
	sort.SliceStable(byTime, func(i, j int) bool { return byTime[i].ts < byTime[j].ts })
	for _, x := range byTime[:min(len(byTime), max(len(byTime)-s.global, s.global/1024*64))] {
		s.kill(x)
	}
	kept := live[:0]
	for _, x := range live {
		if !x.dead {
			kept = append(kept, x)
		}
	}
	clear(live[len(kept):])
	s.queue, s.head = kept, 0
}

// seenKey reports whether an event was indexed before; k must be a string of its own (not part of a larger one).
func (s *Search) seenKey(k string) bool {
	if _, ok := s.seen[k]; ok || s.held[k] > 0 {
		return true
	}
	s.seen[k] = struct{}{}
	s.seenQ = append(s.seenQ, k)
	if len(s.seen) > s.global {
		old := s.seenQ[s.seenHead]
		s.seenQ[s.seenHead] = ""
		s.seenHead++
		delete(s.seen, old)
		if s.seenHead > 4096 && s.seenHead > len(s.seenQ)/2 {
			s.seenQ = append([]string(nil), s.seenQ[s.seenHead:]...)
			s.seenHead = 0
		}
	}
	return false
}

// Index is index(ev, meta). Never panics.
func (s *Search) Index(ev *event.Event, meta Meta) {
	defer func() { _ = recover() }() // indexing must never break ingest
	if ev == nil || ev.SessionID == "" {
		return
	}
	key := strings.Clone(ev.Key)
	if key != "" && s.seenKey(key) {
		return
	}
	ts := ev.Ts
	if math.IsNaN(ts) || math.IsInf(ts, 0) {
		ts = s.clock()
	}
	harness := meta.Harness
	if harness == "" {
		harness = ev.Harness
	}
	project := meta.Project
	switch {
	case ev.Type == "message" && ev.Text != "":
		k := kAssistant
		if ev.Role == "user" {
			k = kUser
		}
		s.push(key, ev.SessionID, harness, project, ts, k, ev.Text)
	case ev.Type == "tool" && ev.Tool != nil:
		t := ev.Tool.Name
		if ev.Tool.Summary != "" {
			t = ev.Tool.Name + " " + ev.Tool.Summary
		}
		s.push(key, ev.SessionID, harness, project, ts, kTool, t)
		if len(ev.Tool.Files) > 0 {
			s.push(key, ev.SessionID, harness, project, ts, kFile, strings.Join(ev.Tool.Files, " "))
		}
	}
}

// ---------------------------------------------------------------- query

// byteToUnit converts a byte offset of t into a UTF-16 offset.
func byteToUnit(t string, b int) int { return unitsOf(t[:b]) }

// rangesOf finds up to 10 non-overlapping hits per token in the folded text and merges them (UTF-16 offsets).
func rangesOf(lower string, tokens []string) [][2]int {
	var out [][2]int
	for _, t := range tokens {
		from := 0
		tu := unitsOf(t)
		for n := 0; n < 10; n++ {
			i := strings.Index(lower[from:], t)
			if i < 0 {
				break
			}
			i += from
			u := byteToUnit(lower, i)
			out = append(out, [2]int{u, u + tu})
			from = i + len(t)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i][0] != out[j][0] {
			return out[i][0] < out[j][0]
		}
		return out[i][1] < out[j][1]
	})
	var merged [][2]int
	for _, r := range out {
		if n := len(merged); n > 0 && r[0] <= merged[n-1][1] {
			if r[1] > merged[n-1][1] {
				merged[n-1][1] = r[1]
			}
		} else {
			merged = append(merged, r)
		}
	}
	return merged
}

func isHigh(u uint16) bool { return u >= 0xD800 && u <= 0xDBFF }
func isLow(u uint16) bool  { return u >= 0xDC00 && u <= 0xDFFF }

// windowed cuts at most snipUnits around the first hit ("…" marks cut ends), ranges relative to the window.
func windowed(text string, tokens []string) (string, []any) {
	all := rangesOf(fold(text), tokens)
	toAny := func(rs [][2]int, off int) []any {
		out := make([]any, 0, len(rs))
		for _, r := range rs {
			out = append(out, []any{r[0] + off, r[1] + off})
		}
		return out
	}
	n := unitsOf(text)
	if n <= snipUnits {
		return text, toAny(all, 0)
	}
	u := utf16.Encode([]rune(text))
	first := 0
	if len(all) > 0 {
		first = all[0][0]
	}
	start := first - 40
	if m := n - (snipUnits - 1); m < start {
		start = m
	}
	if start < 0 {
		start = 0
	}
	if start == 1 {
		start = 0
	}
	if start > 0 && start < n && isLow(u[start]) {
		start++
	}
	pre := ""
	if start > 0 {
		pre = "…"
	}
	end := start + snipUnits - len(utf16.Encode([]rune(pre)))
	post := ""
	if end < n {
		post = "…"
		end--
	}
	if end > n {
		end = n
	}
	if end-1 >= 0 && end-1 < n && isHigh(u[end-1]) {
		end--
	}
	if end < start {
		end = start
	}
	snippet := pre + string(utf16.Decode(u[start:end])) + post
	off := len(utf16.Encode([]rune(pre))) - start
	var ranges [][2]int
	for _, r := range all {
		lo, hi := r[0], r[1]
		if start > lo {
			lo = start
		}
		if end < hi {
			hi = end
		}
		if hi > lo {
			ranges = append(ranges, [2]int{lo, hi})
		}
	}
	return snippet, toAny(ranges, off)
}

func empty() map[string]any { return map[string]any{"results": []any{}, "truncated": false} }

// Query is query(q, {limit, budgetMs}): {results: [{sid, harness, project, ts, kind, snippet, ranges}], truncated}.
// limit is clamped to 1..50 (the JS default is 50); a NaN budgetMs means the JS default of 150 ms.
func (s *Search) Query(q string, limit int, budgetMs float64) (res map[string]any) {
	defer func() {
		if recover() != nil {
			res = empty()
		}
	}()
	lim := limit
	if lim > 50 {
		lim = 50
	}
	if lim < 1 {
		lim = 1
	}
	// NFC on both sides: a decomposed é (macOS file names) must match the precomposed é the user types. Every token
	// filters; only the first maxTokens are highlighted in the snippet.
	var tokens []string
	seen := map[string]bool{}
	for _, t := range strings.FieldsFunc(fold(nfc.String(q)), isJSSpace) {
		if !seen[t] {
			seen[t] = true
			tokens = append(tokens, t)
			if len(tokens) == maxQTokens {
				break
			}
		}
	}
	if len(tokens) == 0 {
		return empty()
	}
	if math.IsNaN(budgetMs) || math.IsInf(budgetMs, 0) {
		budgetMs = 150
	}
	deadline := s.clock() + budgetMs
	hits := make([]*entry, 0, lim+1)
	truncated := false
	scanned, matched := 0, 0
	for i := len(s.queue) - 1; i >= s.head; i-- {
		if scanned > 0 && scanned%256 == 0 && s.clock() >= deadline {
			truncated = true
			break
		}
		scanned++
		e := s.queue[i]
		if e == nil || e.dead {
			continue
		}
		low := e.folded()
		ok := true
		for _, t := range tokens {
			if !strings.Contains(low, t) {
				ok = false
				break
			}
		}
		if !ok {
			continue
		}
		// Keep the newest lim by ts; ties keep the newer insertion first.
		matched++
		if len(hits) < lim {
			p := len(hits)
			for p > 0 && hits[p-1].ts < e.ts {
				p--
			}
			hits = append(hits, nil)
			copy(hits[p+1:], hits[p:])
			hits[p] = e
		} else if e.ts > hits[lim-1].ts {
			p := lim - 1
			for p > 0 && hits[p-1].ts < e.ts {
				p--
			}
			copy(hits[p+1:], hits[p:lim-1])
			hits[p] = e
		}
	}
	if matched > lim {
		truncated = true
	}
	hl := tokens
	if len(hl) > maxTokens {
		hl = hl[:maxTokens]
	}
	results := make([]any, 0, len(hits))
	for _, e := range hits {
		snippet, ranges := windowed(s.scrub(e.text), hl)
		results = append(results, map[string]any{"sid": e.sid, "harness": e.harness, "project": e.project, "ts": e.ts,
			"kind": kindNames[e.kind], "snippet": snippet, "ranges": ranges})
	}
	return map[string]any{"results": results, "truncated": truncated}
}

// ForgetSession is forgetSession(sid): drops every indexed entry of one session (late hidden-project discovery).
func (s *Search) ForgetSession(sid string) (ok bool) {
	defer func() {
		if recover() != nil {
			ok = false
		}
	}()
	if sid == "" {
		return false
	}
	l := s.bySid[sid]
	if l == nil {
		return false
	}
	// Unlinked first: kill() compacts a list it finds in bySid, and entries that moved would be skipped here.
	delete(s.bySid, sid)
	for _, e := range l.list[l.head:] {
		if e != nil {
			s.kill(e)
		}
	}
	s.compact()
	return true
}
