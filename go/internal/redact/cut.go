package redact

import (
	"encoding/json"
	"strings"

	"kulis/internal/jsx"
)

// CutOpts are cutText's options.
type CutOpts struct {
	More  bool // text was already dropped after t (always end in an ellipsis)
	Split bool // that drop split the last token of t
}

func isTokenChar(c rune) bool { return isAlnum(c) || inSet(c, "+/_=-") }

// runStop is /[\s"'<>{}[\]()\\^`|/?#,]|[^\x00-\x7f]/.
func runStop(c rune) bool { return c >= 0x80 || jsx.IsSpace(c) || inSet(c, "\"'<>{}[]()\\^`|/?#,") }

var unfinishedAuthRe = mre(`[A-Za-z][A-Za-z0-9+.-]*://[^` + wsClass + `:/@]*:[^` + wsClass + `/?#]*\z`)

// unfinishedAuth: where to cut back to when cut ends inside a URL credential the scrubber has not seen whole (the
// index right after its '://'), or -1.
func unfinishedAuth(cut units) int {
	if indexOf(cut, "://") < 0 {
		return -1
	}
	m := unfinishedAuthRe.exec(cut, 0)
	if m == nil {
		return -1
	}
	whole := cut[m.idx:m.end]
	// /\\?",\\?"/: `","` or `",\"` somewhere in the match.
	if indexOf(whole, `","`) >= 0 || indexOf(whole, `",\"`) >= 0 {
		return -1
	}
	return m.idx + indexOf(whole, "://") + 3
}

// CutText cuts t to at most n UTF-16 chars with an ellipsis. A token-shaped run (ASCII token characters with a
// letter and a digit) that the cut splits is dropped whole: a secret's first half no longer matches any pattern,
// so showing it would leak most of the secret. CJK text, prose and plain paths keep their head.
func CutText(t string, n int, o CutOpts) string {
	if !o.More && len(t) <= n { // byte length >= UTF-16 length: fast path, then the exact check
		return t
	}
	u := enc(t)
	if !o.More && len(u) <= n {
		return t
	}
	return dec(cutUnits(u, n, o))
}

func cutUnits(t units, n int, o CutOpts) units {
	cut := t
	if len(t) > n-1 {
		cut = t[:max(0, n-1)]
	}
	continues := o.Split
	if len(cut) < len(t) {
		continues = isTokenChar(t[len(cut)])
	}
	if len(cut) > 0 && cut[len(cut)-1] >= 0xD800 && cut[len(cut)-1] <= 0xDBFF {
		cut = cut[:len(cut)-1]
	}
	var m units
	if continues {
		i := len(cut)
		for i > 0 && isTokenChar(cut[i-1]) {
			i--
		}
		if i < len(cut) {
			m = cut[i:]
		}
	}
	if o.Split && !any1(t[len(cut):], jsx.IsSpace) {
		i := len(cut)
		for i > 0 && !runStop(cut[i-1]) {
			i--
		}
		cut = cut[:i]
		if a := unfinishedAuth(cut); a >= 0 {
			cut = cut[:a]
		}
		cut = trimEnd(cut)
	} else if m != nil {
		seg := m
		for k := len(m) - 1; k >= 0; k-- {
			if m[k] == '/' {
				seg = m[k+1:]
				break
			}
		}
		parts := 1
		for _, c := range seg {
			if c == '-' || c == '_' {
				parts++
			}
		}
		if len(seg) >= 8 && any1(seg, isAlpha) && any1(seg, isDigit) && float64(len(seg))/float64(parts) > 6 {
			cut = trimEnd(cut[:len(cut)-len(seg)])
		}
	}
	out := make(units, 0, len(cut)+1)
	out = append(out, cut...)
	return append(out, '…')
}

// Redactor rewrites strings for the API: secrets scrubbed, $HOME -> "~", username -> "user", cut to a snippet.
type Redactor struct {
	homeNorm   units
	homeForms  []units // other spellings of a Windows home folder
	user       units
	showPaths  bool
	maxSnippet int
}

// New is createRedactor({home, username, showPaths}) with the default maxSnippet (160).
func New(home, username string, showPaths bool) *Redactor {
	return NewMax(home, username, showPaths, 160)
}

// NewMax is New with an explicit maxSnippet.
func NewMax(home, username string, showPaths bool, maxSnippet int) *Redactor {
	r := &Redactor{showPaths: showPaths, maxSnippet: maxSnippet}
	if h := enc(home); len(h) > 1 {
		for len(h) > 0 && (h[len(h)-1] == '/' || h[len(h)-1] == '\\') {
			h = h[:len(h)-1]
		}
		if len(h) > 0 {
			r.homeNorm = h
			if indexOf(h, `\`) >= 0 {
				p := dec(h)
				for _, sep := range []string{`\\`, "/"} { // as in JSON text, and as many tools write it
					r.homeForms = append(r.homeForms, enc(strings.ReplaceAll(p, `\`, sep)))
				}
			}
		}
	}
	if u := enc(username); len(u) >= 3 {
		r.user = u
	}
	return r
}

func replaceAllU(s, old, rep units) units {
	i := indexOfU(s, old)
	if i < 0 {
		return s
	}
	out := make(units, 0, len(s))
	for i >= 0 {
		out = append(out, s[:i]...)
		out = append(out, rep...)
		s = s[i+len(old):]
		i = indexOfU(s, old)
	}
	return append(out, s...)
}

var tilde, userWord = units("~"), units("user")

func (r *Redactor) clean(s units) units {
	out := scrubSecrets(s)
	if r.homeNorm != nil {
		out = replaceAllU(out, r.homeNorm, tilde)
	}
	out = r.cutHome(out) // before the user name: a home folder can hold more than that name (R101-D1)
	if r.user != nil {
		out = replaceAllU(out, r.user, userWord)
	}
	for _, f := range r.homeForms { // left over when the folder is not named like the user
		out = replaceAllU(out, f, tilde)
	}
	return scrubBase64(out)
}

// cutHome replaces a home path that the text ends in the middle of. Texts are cut to size before they get here, and the
// rest of the user's name no longer matches (R100-B5).
func (r *Redactor) cutHome(s units) units {
	h := r.homeNorm
	end := len(s)
	if end > 0 && s[end-1] == '…' {
		end--
	}
	dir := len(h)
	for dir > 0 && h[dir-1] != '/' && h[dir-1] != '\\' {
		dir--
	}
	least := dir + 1
	if dir <= 1 { // a home right below the root: "/r" alone says nothing
		least = dir + 3
	}
	for n := min(len(h)-1, end); dir > 0 && n >= least; n-- {
		if string(s[end-n:end]) == string(h[:n]) {
			return cat(s[:end-n], tilde, s[end:])
		}
	}
	return s
}

// Str redacts s and cuts it to the default snippet length.
func (r *Redactor) Str(s string) string { return r.StrN(s, r.maxSnippet) }

// StrN redacts s and cuts it to max UTF-16 chars (plus an ellipsis).
func (r *Redactor) StrN(s string, n int) string {
	u := r.clean(enc(s))
	if len(u) <= n {
		return dec(u)
	}
	return dec(cutUnits(u, n, CutOpts{}))
}

// Path is a project/cwd label: basename only unless showPaths.
func (r *Redactor) Path(p string) string {
	if p == "" {
		return p
	}
	if r.showPaths {
		return r.StrN(p, max(r.maxSnippet, 1024))
	}
	trimmed := strings.TrimRight(p, `\/`)
	if r.homeNorm != nil && trimmed == dec(r.homeNorm) {
		return "~"
	}
	base := trimmed
	if i := strings.LastIndexAny(trimmed, `\/`); i >= 0 {
		base = trimmed[i+1:]
	}
	if base == "" {
		base = trimmed
	}
	return r.Str(base)
}

var pathKeys = map[string]bool{"project": true, "cwd": true, "cwdLabel": true}

// Deep returns a redacted copy of a JSON-like value: strings under keys project/cwd/cwdLabel go through Path, every
// other string through Str. Keys are not rewritten; non-string leaves are copied as-is. Any other Go value (struct,
// typed slice or map) is first converted to plain JSON values (numbers kept exactly as json.Number). The input is
// never mutated.
func (r *Redactor) Deep(v any) any { return r.deep(v, "") }

func (r *Redactor) deep(v any, key string) any {
	switch x := v.(type) {
	case nil:
		return nil
	case string:
		if pathKeys[key] {
			return r.Path(x)
		}
		return r.Str(x)
	case []any:
		out := make([]any, len(x))
		for i, e := range x {
			out[i] = r.deep(e, key)
		}
		return out
	case map[string]any:
		out := make(map[string]any, len(x))
		for k, e := range x {
			out[k] = r.deep(e, k)
		}
		return out
	case bool, float64, float32, int, int8, int16, int32, int64, uint, uint8, uint16, uint32, uint64, json.Number:
		return x
	}
	b, err := json.Marshal(v)
	if err != nil {
		return nil
	}
	d := json.NewDecoder(strings.NewReader(string(b)))
	d.UseNumber()
	var plain any
	if err := d.Decode(&plain); err != nil {
		return nil
	}
	return r.deep(plain, key)
}
