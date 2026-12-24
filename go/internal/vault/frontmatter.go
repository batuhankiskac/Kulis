package vault

// Frontmatter parsing (the YAML subset and JSON frontmatter) and the privacy test.
//
// The YAML subset fails closed: every construct it cannot read that could hide a privacy flag makes the whole
// block unparseable (then the note is "bad" and hidden under hidePrivate). Values are nil, bool, string, []any
// (YAML lists hold strings and bools) and, for JSON frontmatter, float64 and nested map[string]any too.

import (
	"encoding/json"
	"errors"
	"io"
	"sort"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"

	"kulis/internal/nfc"
)

// FM is a parsed frontmatter object with JS key order (array-index keys ascending first, then insertion order).
type FM struct {
	keys []string
	vals map[string]any
}

func newFM() *FM { return &FM{vals: map[string]any{}} }

func (f *FM) set(k string, v any) {
	if _, ok := f.vals[k]; !ok {
		f.keys = append(f.keys, k)
	}
	f.vals[k] = v
}

// Get returns the value of key k.
func (f *FM) Get(k string) (any, bool) {
	if f == nil {
		return nil, false
	}
	v, ok := f.vals[k]
	return v, ok
}

// Len is the number of keys.
func (f *FM) Len() int {
	if f == nil {
		return 0
	}
	return len(f.keys)
}

func isArrayIndex(k string) bool {
	if k == "" || len(k) > 10 || (len(k) > 1 && k[0] == '0') {
		return false
	}
	for i := 0; i < len(k); i++ {
		if k[i] < '0' || k[i] > '9' {
			return false
		}
	}
	n, err := strconv.ParseUint(k, 10, 64)
	return err == nil && n < 4294967295
}

// Keys lists the keys in Object.keys order.
func (f *FM) Keys() []string {
	if f == nil {
		return nil
	}
	var idx, rest []string
	for _, k := range f.keys {
		if isArrayIndex(k) {
			idx = append(idx, k)
		} else {
			rest = append(rest, k)
		}
	}
	if len(idx) == 0 {
		return rest
	}
	sort.Slice(idx, func(a, b int) bool {
		x, _ := strconv.ParseUint(idx[a], 10, 64)
		y, _ := strconv.ParseUint(idx[b], 10, 64)
		return x < y
	})
	return append(idx, rest...)
}

// Map returns the frontmatter as a plain map (for JSON views and tests).
func (f *FM) Map() map[string]any {
	if f == nil {
		return nil
	}
	m := make(map[string]any, len(f.vals))
	for k, v := range f.vals {
		m[k] = v
	}
	return m
}

var errBad = errors.New("bad frontmatter")

// foldCase is v.normalize('NFKC').replace(/[İı]/g, 'i').toLowerCase().
func foldCase(v string) string {
	s := nfc.NFKC(v)
	if strings.ContainsRune(s, 0x130) || strings.ContainsRune(s, 0x131) {
		s = strings.NewReplacer("\u0130", "i", "\u0131", "i").Replace(s)
	}
	return jsLower(s)
}

func countPrivate(v string) int { return strings.Count(foldCase(v), "private") }

var dqEsc = map[byte]string{'0': "\x00", 'a': "\x07", 'b': "\b", 't': "\t", '\t': "\t", 'n': "\n", 'v': "\v", 'f': "\f",
	'r': "\r", 'e': "\x1b", '"': "\"", '/': "/", '\\': "\\", 'N': "\u0085", '_': "\u00a0", 'L': "\u2028", 'P': "\u2029"}
var dqHex = map[byte]int{'x': 2, 'u': 4, 'U': 8}

// decodeDoubleQuoted decodes a YAML double-quoted scalar (with its quotes); undecodable escapes fail closed.
func decodeDoubleQuoted(v string) (string, error) {
	s := v[1 : len(v)-1]
	var out strings.Builder
	for k := 0; k < len(s); k++ {
		ch := s[k]
		if ch == '"' {
			return "", errBad
		}
		if ch != '\\' {
			out.WriteByte(ch)
			continue
		}
		k++
		if k >= len(s) {
			return "", errBad
		}
		e := s[k]
		if r, ok := dqEsc[e]; ok {
			out.WriteString(r)
			continue
		}
		n := dqHex[e]
		if n == 0 || k+1+n > len(s) {
			return "", errBad
		}
		h := s[k+1 : k+1+n]
		cp, err := strconv.ParseUint(h, 16, 32)
		if err != nil || strings.ContainsAny(h, "+-xX_") || cp > 0x10ffff {
			return "", errBad
		}
		k += n
		// Two \u escapes can spell one character (a surrogate pair), as in JS strings.
		if utf16.IsSurrogate(rune(cp)) && k+7 <= len(s) && s[k+1] == '\\' && s[k+2] == 'u' {
			if lo, err := strconv.ParseUint(s[k+3:k+7], 16, 32); err == nil {
				if r := utf16.DecodeRune(rune(cp), rune(lo)); r != utf8.RuneError {
					cp = uint64(r)
					k += 6
				}
			}
		}
		out.WriteRune(rune(cp))
	}
	return out.String(), nil
}

func unquote(v string) (string, error) {
	if len(v) >= 2 && v[0] == '"' && v[len(v)-1] == '"' {
		out, err := decodeDoubleQuoted(v)
		if err != nil {
			return "", err
		}
		// An escape that spells "private" would balance a dropped flag in the fail-closed net.
		if countPrivate(out) > countPrivate(v) {
			return "", errBad
		}
		return out, nil
	}
	if len(v) >= 2 && v[0] == '\'' && v[len(v)-1] == '\'' {
		return strings.ReplaceAll(v[1:len(v)-1], "''", "'"), nil
	}
	if v != "" && (v[0] == '"' || v[0] == '\'') {
		return "", errBad // unterminated quote
	}
	return v, nil
}

// stripComment drops a ' # comment' outside quotes, in one linear scan.
func stripComment(v string) string {
	var q byte
	opens := true
	prevSpace := false
	for k := 0; k < len(v); {
		r, w := utf8.DecodeRuneInString(v[k:])
		if q != 0 {
			switch {
			case q == '"' && r == '\\':
				if k+w < len(v) {
					_, w2 := utf8.DecodeRuneInString(v[k+w:])
					w += w2
				}
			case q == '\'' && r == '\'' && k+1 < len(v) && v[k+1] == '\'':
				w++
			case r == rune(q):
				q = 0
			}
			prevSpace = false
			k += w
			continue
		}
		if (r == '"' || r == '\'') && opens {
			q = byte(r)
		} else if r == '#' && k > 0 && prevSpace {
			return jsTrimEnd(v[:k])
		}
		sp := isJSSpace(r)
		if !sp {
			opens = r == '[' || r == ','
		}
		prevSpace = sp
		k += w
	}
	return v
}

// scalar reads one YAML scalar: true/false/null/~/empty or a (quoted) string.
func scalar(raw string) (any, error) {
	v := stripComment(jsTrim(raw))
	if len(v) >= 2 && v[0] == '*' {
		if r, _ := utf8.DecodeRuneInString(v[1:]); !isJSSpace(r) && r != '*' {
			return nil, errBad // an alias: the value lives elsewhere
		}
	}
	if v != "" && (v[0] == '"' || v[0] == '\'') {
		s, err := unquote(v)
		if err != nil {
			return nil, err
		}
		return s, nil
	}
	switch v {
	case "true":
		return true, nil
	case "false":
		return false, nil
	case "null", "~", "":
		return nil, nil
	}
	return v, nil
}

func splitInline(inner string) ([]any, error) {
	var parts []string
	var cur strings.Builder
	var q rune
	var closed rune
	blank := true
	for _, ch := range inner {
		prev := closed
		closed = 0
		if q != 0 {
			cur.WriteRune(ch)
			if ch == q {
				q = 0
				closed = ch
				continue
			}
		} else if (ch == '"' || ch == '\'') && (blank || (ch == '\'' && prev == '\'')) {
			q = ch
			cur.WriteRune(ch)
		} else if ch == ',' {
			parts = append(parts, cur.String())
			cur.Reset()
			blank = true
			continue
		} else {
			cur.WriteRune(ch)
		}
		if !isJSSpace(ch) {
			blank = false
		}
	}
	if c := cur.String(); !isBlank(c) {
		parts = append(parts, c)
	}
	out := make([]any, 0, len(parts))
	for _, p := range parts {
		v, err := scalar(p)
		if err != nil {
			return nil, err
		}
		if v == nil {
			continue
		}
		if s, ok := v.(string); ok && s == "" {
			continue
		}
		out = append(out, v)
	}
	return out, nil
}

// keyLine is a matched `key: value` line; hasVal is false when the value group is undefined.
type keyLine struct {
	key, val string
	hasVal   bool
}

// matchKeyLine is the linear-time key/value line matcher.
func matchKeyLine(line string) (keyLine, bool) {
	if line != "" && (line[0] == '"' || line[0] == '\'') {
		// /^("[^"]*"|'[^']*')[ \t]*:(?:\s+(.*))?$/
		if e := strings.IndexByte(line[1:], line[0]); e >= 0 {
			k := line[:e+2]
			r := line[e+2:]
			r = strings.TrimLeft(r, " \t")
			if r != "" && r[0] == ':' {
				r = r[1:]
				if r == "" {
					return keyLine{key: k}, true
				}
				if n := spaceRunLen(r); n > 0 && !hasLineTerm(r[n:]) {
					return keyLine{key: k, val: r[n:], hasVal: true}, true
				}
			}
		}
	}
	if line == "" || startsWithSpace(line) || line[0] == ':' || line[0] == '#' {
		return keyLine{}, false
	}
	c := strings.IndexByte(line, ':')
	if c < 1 {
		return keyLine{}, false
	}
	after := line[c+1:]
	if after != "" && !startsWithSpace(after) {
		return keyLine{}, false
	}
	t := jsTrim(after)
	return keyLine{key: jsTrimEnd(line[:c]), val: t, hasVal: t != ""}, true
}

// stripNodeProps drops leading `&anchor` / `!tag` node properties. needSpace: each must be followed by
// whitespace (the key form) instead of optional whitespace (the value form).
func stripNodeProps(s string, needSpace bool) string {
	for s != "" && (s[0] == '&' || s[0] == '!') {
		k := 1
		for k < len(s) {
			r, w := utf8.DecodeRuneInString(s[k:])
			if isJSSpace(r) || r == ',' || r == '[' || r == ']' || r == '{' || r == '}' {
				break
			}
			k += w
		}
		n := spaceRunLen(s[k:])
		if needSpace && n == 0 {
			return s
		}
		s = s[k+n:]
	}
	return s
}

// isBlockIndicator is /^[|>](?:[1-9][+-]?|[+-][1-9]?)?$/.
func isBlockIndicator(s string) bool {
	if s == "" || (s[0] != '|' && s[0] != '>') {
		return false
	}
	t := s[1:]
	d := func(c byte) bool { return c >= '1' && c <= '9' }
	pm := func(c byte) bool { return c == '+' || c == '-' }
	switch len(t) {
	case 0:
		return true
	case 1:
		return d(t[0]) || pm(t[0])
	case 2:
		return d(t[0]) && pm(t[1]) || pm(t[0]) && d(t[1])
	}
	return false
}

func isCommentLine(l string) bool { // /^\s*#/
	t := l[spaceRunLen(l):]
	return t != "" && t[0] == '#'
}

// listItem is /^\s*-\s+(.*)$/.
func listItem(l string) (string, bool) {
	t := l[spaceRunLen(l):]
	if t == "" || t[0] != '-' {
		return "", false
	}
	t = t[1:]
	n := spaceRunLen(t)
	if n == 0 || hasLineTerm(t[n:]) {
		return "", false
	}
	return t[n:], true
}

func splitLines(s string) []string { // split(/\r?\n/)
	lines := strings.Split(s, "\n")
	for i, l := range lines {
		if i < len(lines)-1 && strings.HasSuffix(l, "\r") {
			lines[i] = l[:len(l)-1]
		}
	}
	return lines
}

func parseYamlSubset(block string) (fm *FM, err error) {
	defer func() {
		if recover() != nil {
			fm, err = nil, errBad
		}
	}()
	lines := splitLines(block)
	data := newFM()
	for i := 0; i < len(lines); i++ {
		line := lines[i]
		if isBlank(line) || isCommentLine(line) || startsWithSpace(line) {
			continue
		}
		if line[0] == '?' && (len(line) == 1 || startsWithSpace(line[1:])) {
			return nil, errBad // explicit key
		}
		m, ok := matchKeyLine(line)
		if !ok {
			continue
		}
		rawKey := stripNodeProps(jsTrim(m.key), true)
		if rawKey != "" && rawKey[0] == '"' {
			inner := rawKey[1:]
			if e := strings.IndexByte(inner, '"'); e >= 0 {
				inner = inner[:e]
			}
			if strings.Contains(inner, "\\") {
				return nil, errBad // a YAML escape in a key this subset cannot decode
			}
		}
		if rawKey == "<<" {
			return nil, errBad
		}
		key, err := unquote(rawKey)
		if err != nil {
			return nil, err
		}
		if key == "__proto__" || key == "constructor" || key == "prototype" {
			continue
		}
		raw := jsTrim(m.val)
		var rest string
		if raw != "" && raw[0] == '#' && (len(raw) == 1 || startsWithSpace(raw[1:])) {
			rest = ""
		} else {
			rest = stripComment(raw)
		}
		rest = stripNodeProps(rest, false)
		switch {
		case rest == "" || isBlockIndicator(rest):
			folded := rest != ""
			var items []any
			var text []string
			j := i + 1
			for ; j < len(lines); j++ {
				l := lines[j]
				inFlow := !folded && len(text) > 0 && text[0] != "" && text[0][0] == '[' && !strings.HasSuffix(text[len(text)-1], "]")
				if !isBlank(l) && !startsWithSpace(l) && l[0] != '#' && !(l[0] == '-' && startsWithSpace(l[1:])) && jsTrim(l) != "-" {
					if !inFlow {
						break
					}
					if _, ok := matchKeyLine(l); ok {
						break
					}
				}
				if li, ok := listItem(l); ok && !folded {
					v, err := scalar(li)
					if err != nil {
						return nil, err
					}
					items = append(items, v)
				} else if folded && startsWithSpace(l) && !isBlank(l) {
					text = append(text, jsTrim(l))
				} else if !folded && !isBlank(l) && !isCommentLine(l) {
					if t := stripComment(jsTrim(l)); t != "" {
						text = append(text, t)
					}
				}
			}
			i = j - 1
			switch {
			case folded:
				data.set(key, strings.Join(text, " "))
			case len(items) > 0:
				data.set(key, items)
			case len(text) > 0:
				v := jsTrim(strings.Join(text, " "))
				if v != "" && v[0] == '[' && strings.HasSuffix(v, "]") {
					list, err := splitInline(v[1 : len(v)-1])
					if err != nil {
						return nil, err
					}
					data.set(key, list)
				} else if v != "" && v[0] == '[' && !strings.Contains(v, "]") {
					return nil, errBad // unclosed flow list
				} else {
					sv, err := scalar(v)
					if err != nil {
						return nil, err
					}
					data.set(key, sv)
				}
			default:
				data.set(key, nil)
			}
		case rest[0] == '[' && !strings.HasSuffix(stripComment(rest), "]"):
			parts := []string{stripComment(rest)}
			open := true
			j := i + 1
			for ; j < len(lines) && open; j++ {
				l := lines[j]
				if !isBlank(l) && !startsWithSpace(l) {
					if _, ok := matchKeyLine(l); ok {
						break
					}
				}
				if !isBlank(l) && !isCommentLine(l) {
					t := stripComment(jsTrim(l))
					parts = append(parts, t)
					open = !strings.HasSuffix(t, "]")
				}
			}
			if open {
				return nil, errBad // unclosed flow list
			}
			i = j - 1
			v := strings.Join(parts, " ")
			list, err := splitInline(v[1 : len(v)-1])
			if err != nil {
				return nil, err
			}
			data.set(key, list)
		case rest[0] == '[':
			s := stripComment(rest)
			list, err := splitInline(s[1 : len(s)-1])
			if err != nil {
				return nil, err
			}
			data.set(key, list)
		case rest[0] == '{':
			data.set(key, rest)
		default:
			v := rest
			var q byte
			if v[0] == '"' || v[0] == '\'' {
				q = v[0]
			}
			j := i + 1
			if q != 0 {
				esc := false
				closeAt := func(p string, from int) int {
					for x := from; x < len(p); x++ {
						if esc {
							esc = false
							continue
						}
						ch := p[x]
						if q == '"' && ch == '\\' {
							esc = true
							continue
						}
						if ch != q {
							continue
						}
						if q == '\'' && x+1 < len(p) && p[x+1] == '\'' {
							x++
							continue
						}
						return x
					}
					return -1
				}
				at := closeAt(rest, 1)
				var tail string
				if at >= 0 {
					v = rest[:at+1]
					tail = rest[at+1:]
				} else {
					parts := []string{rest}
					for ; j < len(lines); j++ {
						t := jsTrim(lines[j])
						if t == "" {
							continue
						}
						chunk := " " + t
						if esc {
							lp := parts[len(parts)-1]
							parts[len(parts)-1] = lp[:len(lp)-1]
							esc = false
							chunk = t
						}
						at = closeAt(chunk, 0)
						if at >= 0 {
							parts = append(parts, chunk[:at+1])
							tail = chunk[at+1:]
							j++
							break
						}
						parts = append(parts, chunk)
					}
					if at < 0 {
						return nil, errBad // unclosed quoted scalar
					}
					v = strings.Join(parts, "")
				}
				// After the closing quote only a spaced comment may follow.
				if n := spaceRunLen(tail); n < len(tail) && (n == 0 || tail[n] != '#' || hasLineTerm(tail[n:])) {
					return nil, errBad
				}
			} else {
				parts := []string{v}
				for ; j < len(lines); j++ {
					l := lines[j]
					if !isBlank(l) && !startsWithSpace(l) {
						break
					}
					if isBlank(l) || isCommentLine(l) {
						continue
					}
					t := stripComment(jsTrim(l))
					if mappingInScalar(t) {
						return nil, errBad // invalid YAML
					}
					parts = append(parts, t)
				}
				v = strings.Join(parts, " ")
			}
			i = j - 1
			sv, err := scalar(v)
			if err != nil {
				return nil, err
			}
			data.set(key, sv)
		}
	}
	// Fail-closed net: a block that mentions "private" more often than the parsed keys and values do held something
	// this subset did not understand.
	if said := countPrivate(block); said > 0 && said > privateInData(data) {
		return nil, errBad
	}
	return data, nil
}

// mappingInScalar is /:(\s|$)/.test(t).
func mappingInScalar(t string) bool {
	for i := 0; i < len(t); i++ {
		if t[i] == ':' && (i+1 == len(t) || startsWithSpace(t[i+1:])) {
			return true
		}
	}
	return false
}

// privateInData counts "private" in the folded JSON.stringify(data) (keys and string values; JSON punctuation
// separates them, so counting per piece gives the same number).
func privateInData(f *FM) int {
	n := 0
	for _, k := range f.keys {
		n += countPrivate(k)
		n += privateInValue(f.vals[k])
	}
	return n
}

func privateInValue(v any) int {
	switch x := v.(type) {
	case string:
		return countPrivate(x)
	case []any:
		n := 0
		for _, e := range x {
			n += privateInValue(e)
		}
		return n
	}
	return 0
}

// jsonObjectEnd is the byte end of a balanced JSON object starting at text[0] == '{' (scan bounded to 200,000
// UTF-16 units), or -1.
func jsonObjectEnd(text string) int {
	depth := 0
	inStr := false
	u := 0
	for i := 0; i < len(text) && u < 200000; i++ {
		c := text[i]
		switch {
		case c < 0x80 || c >= 0xc0 && c < 0xf0:
			u++
		case c >= 0xf0:
			u += 2
		}
		if inStr {
			if c == '\\' {
				// JS skips the next code unit; skip the whole next character (its units are counted the same).
				if i+1 < len(text) {
					r, w := utf8.DecodeRuneInString(text[i+1:])
					u += units(r)
					i += w
				}
			} else if c == '"' {
				inStr = false
			}
		} else if c == '"' {
			inStr = true
		} else if c == '{' {
			depth++
		} else if c == '}' {
			depth--
			if depth == 0 {
				return i + 1
			}
		}
	}
	return -1
}

// parseJSONObject is JSON.parse(s) when the result is a plain object (ordered top-level keys); ok is false when
// JSON.parse would throw, isObj false when it parsed to something else.
func parseJSONObject(s string) (fm *FM, ok bool, isObj bool) {
	dec := json.NewDecoder(strings.NewReader(s))
	tok, err := dec.Token()
	if err != nil {
		return nil, false, false
	}
	if d, isDelim := tok.(json.Delim); !isDelim || d != '{' {
		// A scalar or an array: validate the rest like JSON.parse.
		var rest any
		full := json.NewDecoder(strings.NewReader(s))
		if full.Decode(&rest) != nil || trailing(full) {
			return nil, false, false
		}
		return nil, true, false
	}
	out := newFM()
	for dec.More() {
		kt, err := dec.Token()
		if err != nil {
			return nil, false, false
		}
		k, isStr := kt.(string)
		if !isStr {
			return nil, false, false
		}
		var v any
		if err := dec.Decode(&v); err != nil {
			return nil, false, false
		}
		out.set(k, v)
	}
	if end, err := dec.Token(); err != nil || end != json.Delim('}') {
		return nil, false, false
	}
	if trailing(dec) {
		return nil, false, false
	}
	return out, true, true
}

func trailing(dec *json.Decoder) bool {
	_, err := dec.Token()
	return err != io.EOF
}

// split is the result of splitFrontmatter: data is nil when there is none or it is unparseable; bad marks an
// unparseable block (fail closed).
type split struct {
	data *FM
	rest string
	bad  bool
}

// closeFence finds /(^|\n)(---|\.\.\.)[ \t]*(\r?\n|$)/ in s: the match start and end, or -1.
func closeFence(s string) (int, int) {
	for ls := 0; ls <= len(s); {
		if strings.HasPrefix(s[ls:], "---") || strings.HasPrefix(s[ls:], "...") {
			k := ls + 3
			for k < len(s) && (s[k] == ' ' || s[k] == '\t') {
				k++
			}
			end := -1
			switch {
			case k == len(s):
				end = k
			case s[k] == '\n':
				end = k + 1
			case s[k] == '\r' && k+1 < len(s) && s[k+1] == '\n':
				end = k + 2
			}
			if end >= 0 {
				if ls == 0 {
					return 0, end
				}
				return ls - 1, end
			}
		}
		nl := strings.IndexByte(s[ls:], '\n')
		if nl < 0 {
			break
		}
		ls += nl + 1
	}
	return -1, -1
}

func splitFrontmatter(input string) (sp split) {
	text := strings.TrimPrefix(input, "\ufeff")
	defer func() {
		if recover() != nil {
			sp = split{rest: text, bad: true}
		}
	}()
	// /^---[ \t]*\r?\n/
	if strings.HasPrefix(text, "---") {
		k := 3
		for k < len(text) && (text[k] == ' ' || text[k] == '\t') {
			k++
		}
		if k < len(text) && text[k] == '\r' {
			k++
		}
		if k < len(text) && text[k] == '\n' {
			afterOpen := text[k+1:]
			ci, ce := closeFence(afterOpen)
			if ci < 0 {
				return split{rest: text, bad: true}
			}
			block := afterOpen[:ci]
			rest := afterOpen[ce:]
			if strings.HasPrefix(jsTrim(block), "{") {
				obj, ok, isObj := parseJSONObject(block)
				if !ok {
					return split{rest: text, bad: true}
				}
				if !isObj {
					return split{rest: text}
				}
				return split{data: obj, rest: rest}
			}
			data, err := parseYamlSubset(block)
			if err != nil {
				return split{rest: text, bad: true}
			}
			return split{data: data, rest: rest}
		}
	}
	if strings.HasPrefix(text, "{") {
		if end := jsonObjectEnd(text); end > 0 {
			obj, ok, isObj := parseJSONObject(text[:end])
			if !ok {
				// `{{title}} is a template`, `{foo} bar`: body text. A block plainly meant as a JSON object fails closed.
				t := text[1:]
				t = t[spaceRunLen(t):]
				if t != "" && (t[0] == '"' || t[0] == '\'') {
					return split{rest: text, bad: true}
				}
			}
			if ok && isObj {
				r := text[end:]
				if strings.HasPrefix(r, "\r\n") {
					r = r[2:]
				} else if strings.HasPrefix(r, "\n") {
					r = r[1:]
				}
				return split{data: obj, rest: r}
			}
		}
	}
	return split{rest: text}
}

// ParseFrontmatter is parseFrontmatter: the frontmatter object, or nil when there is none or it is unparseable.
func ParseFrontmatter(text string) *FM { return splitFrontmatter(text).data }

// asList is asList: a list of trimmed non-empty strings from a list or a comma/newline separated string.
func asList(v any) []string {
	switch x := v.(type) {
	case []any:
		var out []string
		for _, e := range x {
			if s, ok := e.(string); ok && !isBlank(s) {
				out = append(out, jsTrim(s))
			}
		}
		return out
	case string:
		if isBlank(x) {
			return nil
		}
		var out []string
		for _, p := range strings.FieldsFunc(x, func(r rune) bool { return r == ',' || r == '\n' }) {
			if t := jsTrim(p); t != "" {
				out = append(out, t)
			}
		}
		return out
	}
	return nil
}

// isPrivate reports whether frontmatter marks a note private (visibility/private/kulis keys, a private tag; keys
// case-insensitive, every spelling counts).
func isPrivate(raw *FM) bool {
	if raw == nil {
		return false
	}
	// A list counts by its items (an Obsidian list property writes `private:` + `- true`).
	var flat func(out []any, v any) []any
	flat = func(out []any, v any) []any {
		l, ok := v.([]any)
		if !ok {
			return append(out, v)
		}
		for _, e := range l {
			out = flat(out, e)
		}
		return out
	}
	all := func(name string) []any {
		var out []any
		for _, k := range raw.Keys() {
			if foldCase(k) == name {
				out = flat(out, raw.vals[k])
			}
		}
		return out
	}
	low := func(v any) (string, bool) {
		if s, ok := v.(string); ok {
			return foldCase(jsTrim(s)), true
		}
		return "", false
	}
	for _, v := range all("visibility") {
		if s, ok := low(v); ok && s == "private" {
			return true
		}
	}
	for _, v := range all("private") {
		if b, ok := v.(bool); ok && b {
			return true
		}
		if f, ok := v.(float64); ok && f == 1 {
			return true
		}
		if s, ok := low(v); ok && (s == "true" || s == "yes" || s == "on" || s == "1") {
			return true
		}
	}
	for _, v := range all("kulis") {
		if s, ok := low(v); ok && s == "private" {
			return true
		}
	}
	for _, v := range append(all("tags"), all("tag")...) {
		for _, t := range asList(v) {
			for _, w := range strings.FieldsFunc(t, isJSSpace) {
				if foldCase(strings.TrimPrefix(w, "#")) == "private" {
					return true
				}
			}
		}
	}
	return false
}
