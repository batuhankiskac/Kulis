package kit

import (
	"encoding/json"
	"math"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"unicode/utf16"

	"kulis/internal/adapters/jv"
	"kulis/internal/jsx"
)

const (
	sigClip  = 2048
	errClip  = 200
	maxFiles = 20
)

var volatileKey = regexp.MustCompile(`^(id|uuid|ts|timestamp|time|date|nonce|seed|call_?id|tool_?use_?id|tool_?call_?id|request_?id|message_?id|.*_at|.*At)$`)

// fnv8 is FNV-1a over UTF-16 code units, as 8 hex digits.
func fnv8(units []uint16) string {
	h := uint32(0x811c9dc5)
	for _, c := range units {
		h ^= uint32(c)
		h *= 0x01000193
	}
	s := strconv.FormatUint(uint64(h), 16)
	return strings.Repeat("0", 8-len(s)) + s
}

func u16(s string) []uint16 {
	if jsx.IsASCII(s) {
		out := make([]uint16, len(s))
		for i := 0; i < len(s); i++ {
			out[i] = uint16(s[i])
		}
		return out
	}
	return utf16.Encode([]rune(s))
}

// lessUTF16 is the JS default sort order (UTF-16 code unit comparison).
func lessUTF16(a, b string) bool {
	if jsx.IsASCII(a) && jsx.IsASCII(b) {
		return a < b
	}
	ua, ub := u16(a), u16(b)
	for i := 0; i < len(ua) && i < len(ub); i++ {
		if ua[i] != ub[i] {
			return ua[i] < ub[i]
		}
	}
	return len(ua) < len(ub)
}

// arrayIndex reports whether k is a canonical array index (JS orders those keys first, ascending).
func arrayIndex(k string) (uint64, bool) {
	if k == "" || len(k) > 10 || (len(k) > 1 && k[0] == '0') {
		return 0, false
	}
	n, err := strconv.ParseUint(k, 10, 64)
	if err != nil || n >= 1<<32-1 {
		return 0, false
	}
	return n, true
}

// sigWriter renders JSON.stringify(normalize(v)) as UTF-16 code units, stopping once enough units exist.
type sigWriter struct{ buf []uint16 }

func (w *sigWriter) full() bool { return len(w.buf) > sigClip }

func (w *sigWriter) ascii(s string) {
	for i := 0; i < len(s); i++ {
		w.buf = append(w.buf, uint16(s[i]))
	}
}

const hexd = "0123456789abcdef"

// quote writes a JSON string literal (JSON.stringify escaping, lone surrogates as \udxxx).
func (w *sigWriter) quote(units []uint16) {
	w.buf = append(w.buf, '"')
	for i := 0; i < len(units); i++ {
		c := units[i]
		switch {
		case c == '"':
			w.ascii(`\"`)
		case c == '\\':
			w.ascii(`\\`)
		case c == '\b':
			w.ascii(`\b`)
		case c == '\f':
			w.ascii(`\f`)
		case c == '\n':
			w.ascii(`\n`)
		case c == '\r':
			w.ascii(`\r`)
		case c == '\t':
			w.ascii(`\t`)
		case c < 0x20:
			w.ascii(`\u00` + string(hexd[c>>4]) + string(hexd[c&15]))
		case c >= 0xd800 && c <= 0xdbff:
			if i+1 < len(units) && units[i+1] >= 0xdc00 && units[i+1] <= 0xdfff {
				w.buf = append(w.buf, c, units[i+1])
				i++
			} else {
				w.ascii(`\u` + strconv.FormatUint(uint64(c), 16))
			}
		case c >= 0xdc00 && c <= 0xdfff:
			w.ascii(`\u` + strconv.FormatUint(uint64(c), 16))
		default:
			w.buf = append(w.buf, c)
		}
		if w.full() {
			return
		}
	}
	w.buf = append(w.buf, '"')
}

// normString is v.replace(/\s+/g, ' ').trim().slice(0, SIG_CLIP) as UTF-16 units.
func normString(s string) []uint16 {
	u := u16(jv.Trim(jv.CollapseWS(s)))
	if len(u) > sigClip {
		u = u[:sigClip]
	}
	return u
}

func (w *sigWriter) number(f float64) {
	if math.IsNaN(f) || math.IsInf(f, 0) {
		w.ascii("null")
		return
	}
	w.ascii(jv.NumStr(f))
}

// value writes normalize(r) for a JSON value.
func (w *sigWriter) value(r jv.Raw, depth int) {
	if w.full() {
		return
	}
	switch r.Kind() {
	case jv.Str:
		w.quote(normString(r.S()))
	case jv.Num:
		f, _ := r.Num()
		w.number(f)
	case jv.Bool:
		if r.True() {
			w.ascii("true")
		} else {
			w.ascii("false")
		}
	case jv.Null, jv.Undefined:
		w.ascii("null")
	case jv.Arr:
		if depth > 6 {
			w.ascii(`"~"`)
			return
		}
		w.buf = append(w.buf, '[')
		r.Each(func(i int, v jv.Raw) bool {
			if i >= 64 || w.full() {
				return false
			}
			if i > 0 {
				w.buf = append(w.buf, ',')
			}
			w.value(v, depth+1)
			return true
		})
		w.buf = append(w.buf, ']')
	case jv.Obj:
		if depth > 6 {
			w.ascii(`"~"`)
			return
		}
		// Object.keys (deduplicated, last value wins), sorted, first 64, volatile keys dropped.
		vals := map[string]jv.Raw{}
		var keys []string
		r.Fields(func(k string, v jv.Raw) bool {
			if _, ok := vals[k]; !ok {
				keys = append(keys, k)
			}
			vals[k] = v
			return true
		})
		sort.SliceStable(keys, func(i, j int) bool { return lessUTF16(keys[i], keys[j]) })
		if len(keys) > 64 {
			keys = keys[:64]
		}
		kept := keys[:0:0]
		for _, k := range keys {
			if !volatileKey.MatchString(k) {
				kept = append(kept, k)
			}
		}
		// JS property order of the rebuilt object: array-index keys ascending first, then insertion order.
		sort.SliceStable(kept, func(i, j int) bool {
			ni, oi := arrayIndex(kept[i])
			nj, oj := arrayIndex(kept[j])
			if oi && oj {
				return ni < nj
			}
			return oi && !oj
		})
		w.buf = append(w.buf, '{')
		for i, k := range kept {
			if w.full() {
				break
			}
			if i > 0 {
				w.buf = append(w.buf, ',')
			}
			w.quote(u16(k))
			w.buf = append(w.buf, ':')
			w.value(vals[k], depth+1)
		}
		w.buf = append(w.buf, '}')
	}
}

// ToolSig is the deterministic 8-hex fingerprint of a tool call (name + normalized args; key order and
// whitespace do not matter). args is the raw JSON value (nil = undefined).
func ToolSig(name string, args jv.Raw) (sig string) {
	defer func() {
		if recover() != nil {
			sig = fnv8(u16(name))
		}
	}()
	w := &sigWriter{}
	if s, ok := args.Str(); ok {
		t := jv.Trim(s)
		if (strings.HasPrefix(t, "{") || strings.HasPrefix(t, "[")) && json.Valid([]byte(t)) {
			w.value(jv.Of([]byte(t)), 0)
		} else {
			w.quote(normString(s))
		}
	} else {
		w.value(args, 0)
	}
	body := w.buf
	if len(body) > sigClip {
		body = body[:sigClip]
	}
	units := append(u16(name), 0)
	return fnv8(append(units, body...))
}

// ToolSigString is toolSig(name, s) for arguments that are a JS string.
func ToolSigString(name, s string) string {
	b, _ := json.Marshal(s)
	return ToolSig(name, jv.Raw(b))
}

func isWordByte(c byte) bool {
	return c == '_' || c >= '0' && c <= '9' || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z'
}

func isHexByte(c byte) bool {
	return c >= '0' && c <= '9' || c >= 'a' && c <= 'f' || c >= 'A' && c <= 'F'
}

// maskIDs is replace(/\b[0-9a-f]{8,}\b/gi, '#') then replace(/\d{3,}/g, '#') in one pass. Hex digits are word
// characters, so the first pattern matches exactly the whole ASCII words that are all hex and at least 8 long;
// digit runs never cross a word edge, so the second applies inside the remaining words.
func maskIDs(t string) string {
	var out []byte
	changed := false
	for i := 0; i < len(t); {
		if !isWordByte(t[i]) {
			if changed {
				out = append(out, t[i])
			}
			i++
			continue
		}
		j, hex := i, true
		for j < len(t) && isWordByte(t[j]) {
			hex = hex && isHexByte(t[j])
			j++
		}
		word := t[i:j]
		var repl string
		if hex && j-i >= 8 {
			repl = "#"
		} else {
			repl = maskDigits(word)
		}
		if repl != word && !changed {
			changed = true
			out = append(make([]byte, 0, len(t)), t[:i]...)
		}
		if changed {
			out = append(out, repl...)
		}
		i = j
	}
	if !changed {
		return t
	}
	return string(out)
}

func maskDigits(w string) string {
	var out []byte
	for i := 0; i < len(w); {
		if w[i] < '0' || w[i] > '9' {
			out = append(out, w[i])
			i++
			continue
		}
		j := i
		for j < len(w) && w[j] >= '0' && w[j] <= '9' {
			j++
		}
		if j-i >= 3 {
			out = append(out, '#')
		} else {
			out = append(out, w[i:j]...)
		}
		i = j
	}
	if len(out) == len(w) {
		return w
	}
	return string(out)
}

// ErrorSig fingerprints an error: tool name + the first 200 chars of the normalized text (long digit runs and
// hex ids masked).
func ErrorSig(name, errText string) string {
	t := jv.Trim(jv.CollapseWS(errText))
	t = maskIDs(t)
	u := u16(t)
	if len(u) > errClip {
		u = u[:errClip]
	}
	units := u16("err\x00" + name + "\x00")
	return fnv8(append(units, u...))
}
