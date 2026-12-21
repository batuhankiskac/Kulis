package vault

// Port of src/core/vault-search.js: pure, bounded full-text search over vault notes (title, path and body).
//
// Invariants: pure (no I/O, no clock); FoldText is length-preserving in UTF-16 units, so an index into the folded
// text is the same index into the original. All indexes and ranges this file reports are UTF-16 code units, as
// in the JS reference. Bounds: MaxQuery chars, MaxTerms terms, MaxLimit results, about SnippetChars per snippet,
// at most maxCount occurrences counted per note. Snippets are plain text.

import (
	"sort"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	MaxQuery     = 200
	MaxTerms     = 8
	MaxLimit     = 100
	DefaultLimit = 50
	SnippetChars = 160
	maxCount     = 99
)

// ClipUnits is clipUnits: the first n UTF-16 units of s without leaving half of a surrogate pair at the end.
func ClipUnits(s string, n int) string { return jsHead(s, n) }

// FoldText is foldText: NFC, then U+0130 to 'i', then the JS lower case (length-preserving).
func FoldText(s string) string {
	s = nfc(s)
	if strings.ContainsRune(s, 0x130) {
		s = strings.ReplaceAll(s, "\u0130", "i")
	}
	return jsLower(s)
}

func isCJK(r rune) bool {
	return unicode.In(r, unicode.Han, unicode.Hiragana, unicode.Katakana, unicode.Hangul)
}

// ParseQuery is parseQuery: distinct folded terms (longest first, at most MaxTerms), or nil when the query is too
// short (one Latin letter; one Han/kana/Hangul character is a whole word).
func ParseQuery(q string) []string {
	s := jsTrim(FoldText(ClipUnits(q, MaxQuery)))
	if jsLen(s) < 2 {
		cjk := false
		for _, r := range s {
			if isCJK(r) {
				cjk = true
			}
		}
		if !cjk {
			return nil
		}
	}
	seen := map[string]bool{}
	var terms []string
	for _, t := range strings.FieldsFunc(s, isJSSpace) {
		if !seen[t] {
			seen[t] = true
			terms = append(terms, t)
		}
	}
	sort.SliceStable(terms, func(a, b int) bool { return jsLen(terms[a]) > jsLen(terms[b]) })
	if len(terms) > MaxTerms {
		terms = terms[:MaxTerms]
	}
	return terms
}

func countOf(hay, term string) int {
	n := 0
	for i := strings.Index(hay, term); i >= 0 && n < maxCount; {
		n++
		j := strings.Index(hay[i+len(term):], term)
		if j < 0 {
			break
		}
		i += len(term) + j
	}
	return n
}

// RangesIn is rangesIn: sorted, merged [start, end) UTF-16 ranges of every term inside text.
func RangesIn(text string, terms []string) [][2]int {
	hay := FoldText(text)
	var out [][2]int
	for _, t := range terms {
		if t == "" {
			continue
		}
		for i := strings.Index(hay, t); i >= 0 && len(out) < 50; {
			a := byteToUnits(hay, i)
			out = append(out, [2]int{a, a + jsLen(t)})
			j := strings.Index(hay[i+len(t):], t)
			if j < 0 {
				break
			}
			i += len(t) + j
		}
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i][0] != out[j][0] {
			return out[i][0] < out[j][0]
		}
		return out[i][1] > out[j][1]
	})
	merged := make([][2]int, 0, len(out))
	for _, r := range out {
		if n := len(merged); n > 0 && r[0] <= merged[n-1][1] {
			if r[1] > merged[n-1][1] {
				merged[n-1][1] = r[1]
			}
			continue
		}
		merged = append(merged, r)
	}
	return merged
}

// Snippet is a plain-text window with the UTF-16 ranges of the terms inside it.
type Snippet struct {
	Snippet string
	Ranges  [][2]int
}

// MakeSnippet is makeSnippet(text, at, terms, width): a whitespace-collapsed window of text around UTF-16 index at.
func MakeSnippet(text string, at int, terms []string, width int) Snippet {
	if width <= 0 {
		width = SnippetChars
	}
	srcLen := jsLen(text)
	pos := at
	if pos < 0 {
		pos = 0
	}
	if pos > srcLen {
		pos = srcLen
	}
	a := pos - width/3
	if a < 0 {
		a = 0
	}
	b := a + width*2
	if b > srcLen {
		b = srcLen
	}
	// Work on the raw window [a, b) only (a few hundred units), as UTF-16 like the reference.
	lead := a > 0
	winStart := unitsToByte(text, a)
	if lead {
		pre := text[winStart:unitsToByte(text, pos)]
		if ws := strings.IndexFunc(pre, isJSSpace); ws >= 0 {
			_, w := utf8.DecodeRuneInString(pre[ws:])
			a += byteToUnits(pre, ws) + 1
			winStart += ws + w
		}
	}
	// a may sit inside a surrogate pair only when the JS code would skip the low half; unitsToByte rounds down,
	// so move past that character instead.
	if byteToUnits(text, winStart) < a {
		_, w := utf8.DecodeRuneInString(text[winStart:])
		winStart += w
	}
	winEnd := unitsToByte(text, b)
	if winEnd < winStart {
		winEnd = winStart
	}
	raw := jsTrimStart(collapseSpace(text[winStart:winEnd]))
	snippet := raw
	rawLen := jsLen(raw)
	if rawLen > width {
		snippet = jsHead(raw, width)
	}
	tail := b < srcLen || rawLen > width
	var sb strings.Builder
	if lead {
		sb.WriteString("… ")
	}
	sb.WriteString(jsTrimEnd(snippet))
	if tail {
		sb.WriteString(" …")
	}
	s := sb.String()
	return Snippet{Snippet: s, Ranges: RangesIn(s, terms)}
}

// collapseSpace is s.replace(/\s+/g, ' ').
func collapseSpace(s string) string {
	var sb strings.Builder
	sb.Grow(len(s))
	in := false
	for _, r := range s {
		if isJSSpace(r) {
			if !in {
				sb.WriteByte(' ')
				in = true
			}
			continue
		}
		in = false
		sb.WriteRune(r)
	}
	return sb.String()
}

// SearchNote is one note handed to SearchNotes. Fold/Text are the folded and original body; HasBody is false
// when the body is not indexed (too large or over the budget).
type SearchNote struct {
	ID      string
	Title   string
	Text    string
	Fold    string
	HasBody bool
	MtimeMs float64
}

// SearchHit is one result row ({id, t, snippet, ranges, n, inTitle}).
type SearchHit struct {
	ID      string   `json:"id"`
	T       string   `json:"t"`
	Snippet string   `json:"snippet"`
	Ranges  [][2]int `json:"ranges"`
	N       int      `json:"n"`
	InTitle bool     `json:"inTitle"`
}

// SearchResult is {results, total, truncated}.
type SearchResult struct {
	Results   []SearchHit
	Total     int
	Truncated bool
}

// SearchNotes is searchNotes(notes, q, {limit}); limit <= 0 means the default.
func SearchNotes(notes []SearchNote, q string, limit int) SearchResult {
	terms := ParseQuery(q)
	lim := DefaultLimit
	if limit > 0 {
		lim = limit
	}
	if lim > MaxLimit {
		lim = MaxLimit
	}
	if len(terms) == 0 {
		return SearchResult{Results: []SearchHit{}}
	}
	type hit struct {
		nd     *SearchNote
		tt     int
		first  int // byte offset in Fold, -1 when no body hit
		n      int
		inTitl bool
	}
	var hits []hit
	for k := range notes {
		nd := &notes[k]
		head := FoldText(nd.Title + "\n" + nd.ID)
		body := ""
		if nd.HasBody {
			body = nd.Fold
		}
		tt, first, n, ok := 0, -1, 0, true
		for _, t := range terms {
			h := strings.Contains(head, t)
			at := -1
			if body != "" {
				at = strings.Index(body, t)
			}
			if !h && at < 0 {
				ok = false
				break
			}
			if h {
				tt++
			}
			if at >= 0 {
				if first < 0 || at < first {
					first = at
				}
				if n < maxCount {
					n += countOf(body, t)
				}
			}
		}
		if !ok {
			continue
		}
		if n > maxCount {
			n = maxCount
		}
		hits = append(hits, hit{nd: nd, tt: tt, first: first, n: n, inTitl: tt == len(terms)})
	}
	sort.SliceStable(hits, func(i, j int) bool {
		x, y := hits[i], hits[j]
		if x.tt != y.tt {
			return x.tt > y.tt
		}
		if x.n != y.n {
			return x.n > y.n
		}
		if mx, my := orZero(x.nd.MtimeMs), orZero(y.nd.MtimeMs); mx != my {
			return mx > my
		}
		return jsLess(x.nd.ID, y.nd.ID)
	})
	nres := len(hits)
	if nres > lim {
		nres = lim
	}
	results := make([]SearchHit, 0, nres)
	for _, h := range hits[:nres] {
		text := ""
		if h.nd.HasBody {
			text = h.nd.Text
		}
		at := 0
		if h.first >= 0 {
			at = byteToUnits(h.nd.Fold, h.first)
		}
		s := MakeSnippet(text, at, terms, SnippetChars)
		t := h.nd.Title
		results = append(results, SearchHit{ID: h.nd.ID, T: t, Snippet: s.Snippet, Ranges: s.Ranges, N: h.n, InTitle: h.inTitl})
	}
	return SearchResult{Results: results, Total: len(hits), Truncated: len(hits) > len(results)}
}

func orZero(f float64) float64 {
	if f != f {
		return 0
	}
	return f
}
