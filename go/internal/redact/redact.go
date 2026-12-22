// Package redact scrubs every string that leaves the process (applied at the API boundary). Port of
// src/core/redact.js; see that file's header for the invariants and every rule's rationale. The behaviour is the
// JS behaviour exactly (pinned by testdata/corpus.json, generated from the JS redactor):
//   - order inside Str: prefix-anchored secrets, then auth schemes, CLI flag values and NAME=value assignments,
//     then $HOME -> "~", username -> "user", the base64 heuristic, and truncation (CutText);
//   - all lengths, indexes and bounded scans count UTF-16 code units, like JS.
//
// Pure, no I/O.
package redact

import (
	"sort"
	"strings"
)

var redacted = units("[redacted]")

// ci spells an ASCII word case-insensitively ([Aa][Bb]...), which is what JS /i (without /u) does for ASCII.
func ci(w string) string {
	var b strings.Builder
	for i := 0; i < len(w); i++ {
		c := w[i]
		switch {
		case c >= 'a' && c <= 'z':
			b.WriteString("[" + string(c-32) + string(c) + "]")
		case c >= 'A' && c <= 'Z':
			b.WriteString("[" + string(c) + string(c+32) + "]")
		default:
			b.WriteByte(c)
		}
	}
	return b.String()
}

const (
	nw  = `(?<![A-Za-z0-9_])` // \b before a word character
	ws  = `[` + wsClass + `]`
	nws = `[^` + wsClass + `]`
)

type secretPattern struct {
	re     rx
	need   string // literal the text must contain for a match to be possible ("" = no prefilter)
	group1 bool   // the pattern has a first capture group kept in front of "[redacted]"
}

// SECRET_PATTERNS (redact.js). The hex pattern is applied by scrubHex (same result, no regex).
var secretPatterns = []secretPattern{
	{mre(`(https://hooks\.slack\.com/(?:services|workflows|triggers)/)[A-Za-z0-9/_-]+`), "https://hooks.slack.com/", true},
	{mre(`-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----|\z)`), "-----BEGIN ", false},
	{mre(`(?<![A-Za-z0-9+.-])([A-Za-z][A-Za-z0-9+.-]*://[^` + wsClass + `:/@]*:)[^` + wsClass + `/?#]+(?=@[^` + wsClass + `/@?#]*(?:[` + wsClass + `/?#]|\z))`), "://", true},
	{mre(nw + `sk-[A-Za-z0-9_-]{8,}`), "sk-", false},
	{mre(nw + `(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}`), "gh", false},
	{mre(nw + `github_pat_[A-Za-z0-9_]{20,}`), "github_pat_", false},
	{mre(nw + `(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9_])`), "IA", false},
	{mre(nw + `glpat-[A-Za-z0-9_-]{16,}`), "glpat-", false},
	{mre(nw + `npm_[A-Za-z0-9]{30,}`), "npm_", false},
	{mre(nw + `hf_[A-Za-z]{30,}`), "hf_", false},
	{mre(nw + `xox[abprs]-[A-Za-z0-9-]{10,}`), "xox", false},
	{mre(nw + `eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*`), "eyJ", false},
	// R100-B7: formats that neither the hex rule nor the base64 heuristic recognises (one letter case, or parts split by
	// '.', '-' or '/').
	{mre(nw + `dapi[0-9a-f]{32}(?:-[0-9]{1,2})?(?![A-Za-z0-9_])`), "dapi", false},
	{mre(nw + `AGE-SECRET-KEY-1[0-9A-Z]{40,}`), "AGE-SECRET-KEY-1", false},
	{mre(nw + `NRAK-[A-Z0-9]{20,}`), "NRAK-", false},
	{mre(nw + `gl(?:rt|dt|ptt|agent|soat|cbt|ft|imt|ffct)-[A-Za-z0-9_-]{16,}`), "gl", false},
	{mre(nw + `(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}`), "k_", false},
	{mre(nw + `pat-[a-z]{2}[0-9]-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}`), "pat-", false},
	{mre(nw + `(?=[A-Za-z_-]{0,27}[0-9])[MNO][A-Za-z0-9_-]{23,27}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,}`), ".", false},
	{mre(nw + `(AccountKey=)[A-Za-z0-9+/]{40,}={0,2}`), "AccountKey=", true},
}

// scrubHex is /(?<![0-9A-Za-z])[0-9a-fA-F]{32,}(?![0-9A-Za-z])/g: a match is exactly a maximal alphanumeric run
// that is all hex and 32+ long.
func scrubHex(s units) units {
	var out units
	last := 0
	for i := 0; i < len(s); {
		if !isAlnum(s[i]) {
			i++
			continue
		}
		j := i
		hex := true
		for j < len(s) && isAlnum(s[j]) {
			c := s[j]
			if !(isDigit(c) || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')) {
				hex = false
			}
			j++
		}
		if hex && j-i >= 32 {
			out = append(out, s[last:i]...)
			out = append(out, redacted...)
			last = j
		}
		i = j
	}
	if last == 0 {
		return s
	}
	return append(out, s[last:]...)
}

func isB64(c rune) bool { return isAlnum(c) || c == '+' || c == '/' || c == '_' || c == '-' }

// isThreadID reports a "T-<lowercase uuid>" run, the session id of an Amp thread. The capital T alone made it look
// like a token, so every Amp session was sent under the same id "[redacted]" (R99-C2). Bare uuids are kept anyway.
func isThreadID(m units) bool {
	if len(m) != 38 || m[0] != 'T' || m[1] != '-' {
		return false
	}
	for i, c := range m[2:] {
		if i == 8 || i == 13 || i == 18 || i == 23 {
			if c != '-' {
				return false
			}
		} else if !isDigit(c) && (c < 'a' || c > 'f') {
			return false
		}
	}
	return true
}

func looksLikeToken(m units) bool {
	return len(m) >= 32 && !isThreadID(m) && any1(m, isUpper) && any1(m, isLower) && any1(m, isDigit)
}

// scrubBase64 is s.replace(/[A-Za-z0-9+/_-]{32,}={0,2}/g, ...): every maximal run of 32+ such chars (plus up to two
// '='). A run with '/' is judged per '/'-separated segment.
func scrubBase64(s units) units {
	var out units
	last := 0
	for i := 0; i < len(s); {
		if !isB64(s[i]) {
			i++
			continue
		}
		j := i
		for j < len(s) && isB64(s[j]) {
			j++
		}
		if j-i < 32 {
			i = j
			continue
		}
		for k := 0; k < 2 && j < len(s) && s[j] == '='; k++ {
			j++
		}
		m := s[i:j]
		var rep units
		if indexOf(m, "/") < 0 {
			if looksLikeToken(m) {
				rep = redacted
			} else {
				rep = m
			}
		} else {
			start := 0
			for k := 0; k <= len(m); k++ {
				if k == len(m) || m[k] == '/' {
					seg := m[start:k]
					if looksLikeToken(seg) {
						rep = append(rep, redacted...)
					} else {
						rep = append(rep, seg...)
					}
					if k < len(m) {
						rep = append(rep, '/')
					}
					start = k + 1
				}
			}
		}
		out = append(out, s[last:i]...)
		out = append(out, rep...)
		last = j
		i = j
	}
	if last == 0 {
		return s
	}
	return append(out, s[last:]...)
}

// ---- auth schemes

var (
	authScheme   = mre(nw + `(` + ci("bearer") + `|` + ci("basic") + `)(` + ws + `+)([A-Za-z0-9._~+/-]{1,4096}=*)(?![A-Za-z0-9._~+/=-])`)
	headerBefore = mre(`(?:` + ci("authorization") + `\\?["']?[ \t]*[:=]|(?:^|[` + wsClass + `"'])(?:-[Hh]|--` + ci("header") + `))[ \t]*\\?["']?\z`)
	headerAuth   = mre(`(` + ci("authorization") + `\\?["']?[ \t]*(?:=>|[:=])[ \t]*(?:\[[ \t]*)?\\?["']?)(` + ci("token") + `|` + ci("apikey") + `|` + ci("api-key") + `|` + ci("key") + `|` + ci("bot") + `)([ \t]+)[^\r\n\\"',;]+(?:(?<==)"[^"\r\n]*"[^\r\n\\"',;]*)*`)
)

// hasRun12 is /[A-Za-z0-9]{12}/.
func hasRun12(v units) bool {
	n := 0
	for _, c := range v {
		if isAlnum(c) {
			n++
			if n >= 12 {
				return true
			}
		} else {
			n = 0
		}
	}
	return false
}

// paddedB64 is /^[A-Za-z0-9+/]{8,}={1,2}$/.
func paddedB64(v units) bool {
	i := 0
	for i < len(v) && (isAlnum(v[i]) || v[i] == '+' || v[i] == '/') {
		i++
	}
	if i < 8 {
		return false
	}
	eq := len(v) - i
	if eq < 1 || eq > 2 {
		return false
	}
	for k := i; k < len(v); k++ {
		if v[k] != '=' {
			return false
		}
	}
	return true
}

func tokenShaped(v units) bool {
	return (len(v) >= 16 && any1(v, isAlpha) && any1(v, isDigit) && hasRun12(v)) || paddedB64(v)
}

func scrubAuthSchemes(s units) units {
	if containsFold(s, "authorization") {
		s = headerAuth.replaceAll(s, func(m *match) units {
			return cat(m.g(s, 1), m.g(s, 2), m.g(s, 3), redacted)
		})
	}
	if !containsFold(s, "bearer") && !containsFold(s, "basic") {
		return s
	}
	return authScheme.replaceAll(s, func(m *match) units {
		off := m.idx
		from := off - 40
		if from < 0 {
			from = 0
		}
		header := headerBefore.test(append(units(nil), s[from:off]...))
		label := m.g(s, 1)
		if !header && (!(eqStr(label, "Bearer") || eqStr(label, "Basic")) || !tokenShaped(m.g(s, 3))) {
			return s[m.idx:m.end]
		}
		return cat(label, m.g(s, 2), redacted)
	})
}

// ---- secret assignments

var assign = mre(`(?<![A-Za-z0-9_.$-])([A-Za-z0-9_.-]{1,128})(\\?["']?)([ \t]*)(=|:)(?![=>:])([ \t]*)`)

func set(words ...string) map[string]bool {
	m := make(map[string]bool, len(words))
	for _, w := range words {
		m[w] = true
	}
	return m
}

var (
	secretWords    = set("password", "passwd", "pass", "pwd", "passphrase", "secret", "token", "credential", "credentials", "apikey", "secretkey", "accesskey", "privatekey", "authkey")
	secretSuffixes = []string{"password", "passwd", "passphrase", "secret", "token", "apikey", "secretkey", "accesskey", "privatekey", "authkey"}
	keyPrefixes    = set("api", "access", "private", "auth", "secret", "signing", "encryption", "master")
	metaWords      = set("count", "counts", "limit", "limits", "max", "min", "budget", "usage", "total", "used", "type", "id", "ids", "len", "length", "size",
		"file", "path", "dir", "name", "field", "prompt", "reset", "url", "uri", "endpoint", "expiry", "expires", "expiration", "ttl", "header", "kind",
		"rate", "ratio", "pct", "percent", "threshold", "score", "mode", "policy", "required", "enabled", "label", "hint", "placeholder", "env", "var", "ref", "arn", "source", "provider", "format", "pattern", "regex", "rule")
	reserved = set("true", "false", "null", "none", "nil", "undefined", "yes", "no", "on", "off", "string", "str", "bytes", "int", "integer", "number",
		"float", "bool", "boolean", "any", "object", "optional", "required", "secretstr", "function", "new", "this", "self", "await", "async", "return",
		"lambda", "void", "unknown", "never", "redacted", "hidden", "masked", "empty", "unset", "xxx", "xxxx", "...")
	tightLiterals = set("true", "false", "null", "none", "nil", "undefined", "yes", "no", "on", "off", "redacted", "empty", "unset", "xxx", "xxxx", "...")
)

// nameWords: name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[_.-]+/).filter(Boolean). Names are
// ASCII (they come from [A-Za-z0-9_.-] / [A-Za-z][\w-] matches).
func nameWords(name units) []string {
	var b []byte
	for i := 0; i < len(name); i++ {
		c := name[i]
		b = append(b, byte(lower1(c)))
		// The JS regex consumes the pair, so "aBC" becomes "a_bC" (the next pair starts after 'B').
		if (isLower(c) || isDigit(c)) && i+1 < len(name) && isUpper(name[i+1]) {
			b = append(b, '_', byte(lower1(name[i+1])))
			i++
		}
	}
	return strings.FieldsFunc(string(b), func(r rune) bool { return r == '_' || r == '.' || r == '-' })
}

func lastSegment(name units) units {
	for i := len(name) - 1; i >= 0; i-- {
		if name[i] == '.' {
			return name[i+1:]
		}
	}
	return name
}

func isSecretWord(x string) bool {
	if secretWords[x] {
		return true
	}
	for _, suf := range secretSuffixes {
		if len(x) > len(suf) && strings.HasSuffix(x, suf) {
			return true
		}
	}
	return false
}

func isSecretName(name units) bool {
	w := nameWords(lastSegment(name))
	if len(w) > 1 && (w[0] == "env" || w[0] == "var") {
		w = w[1:]
	}
	if len(w) == 0 {
		return false
	}
	for _, x := range w {
		if metaWords[x] {
			return false
		}
	}
	for i, x := range w {
		if isSecretWord(x) {
			return true
		}
		if x == "key" && i > 0 && keyPrefixes[w[i-1]] {
			return true
		}
	}
	return false
}

// isReference: /^(?:\$|%|\{\{|<|\*{0,3}$)/ or /^(?:process\.env|os\.environ|env\.)/.
func isReference(v units) bool {
	if len(v) > 0 && (v[0] == '$' || v[0] == '%' || v[0] == '<') {
		return true
	}
	if hasPrefix(v, "{{") {
		return true
	}
	if len(v) <= 3 && all1(v, func(c rune) bool { return c == '*' }) {
		return true
	}
	return hasPrefix(v, "process.env") || hasPrefix(v, "os.environ") || hasPrefix(v, "env.")
}

// identChain reports whether v is /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/ and returns its number of parts and
// the last part.
func identChain(v units) (int, units) {
	if len(v) == 0 {
		return 0, nil
	}
	parts := 0
	start := 0
	for i := 0; i <= len(v); i++ {
		if i == len(v) || v[i] == '.' {
			p := v[start:i]
			if len(p) == 0 || !isIdent0(p[0]) || !all1(p[1:], isIdent) {
				return 0, nil
			}
			parts++
			start = i + 1
			if i == len(v) {
				return parts, p
			}
		}
	}
	return 0, nil
}

func isCode(v units) bool {
	if indexOf(v, "(") >= 0 {
		return true
	}
	n, _ := identChain(v)
	return n >= 2
}

func isCall(v units) bool {
	i := indexOf(v, "(")
	if i < 0 {
		return false
	}
	n, _ := identChain(v[:i])
	return n >= 1
}

func secretShaped(v units) bool {
	return any1(v, func(c rune) bool { return isDigit(c) || inSet(c, "!@#%^&*+=~?/\\|") })
}

func namesItself(v, name units) bool {
	n, last := identChain(v)
	return n >= 1 && string(last) == string(lastSegment(name))
}

func keepTight(v, name units) bool {
	if len(v) == 0 || hasPrefix(v, "[redacted]") {
		return true
	}
	if tightLiterals[jsLower(v)] || isReference(v) || isCall(v) || namesItself(v, name) {
		return true
	}
	return jsLower(name) == "pass" && all1(v, isDigit)
}

func keepLoose(v, name units) bool {
	if len(v) < 4 || hasPrefix(v, "[redacted]") {
		return true
	}
	lv := v
	for len(lv) > 0 && (lv[len(lv)-1] == ',' || lv[len(lv)-1] == ';') {
		lv = lv[:len(lv)-1]
	}
	low := jsLower(lv)
	if reserved[low] || isReference(v) || isCode(v) || namesItself(v, name) {
		return true
	}
	return !secretShaped(v)
}

var configProse = set("invalid", "incorrect", "expired", "missing", "wrong", "changed", "updated", "set", "saved", "okay", "valid",
	"default", "needed", "accepted", "rejected", "revoked", "generated", "rotated", "sensitive", "secret", "password", "token", "unknown",
	"disabled", "enabled", "none", "nothing", "removed", "deleted", "pending", "present", "absent", "stored", "encrypted", "example", "todo", "tbd")

const lineLook = 64

func atLineStart(s units, i int) bool {
	from := i - lineLook
	if from < 0 {
		from = 0
	}
	head := sl(s, from, i)
	nl := -1
	for k := len(head) - 1; k >= 0; k-- {
		if head[k] == '\n' {
			nl = k
			break
		}
	}
	if nl < 0 && from > 0 {
		return false
	}
	rest := head[nl+1:]
	// /^[ \t]*(?:-[ \t]+)?$/
	k := 0
	for k < len(rest) && (rest[k] == ' ' || rest[k] == '\t') {
		k++
	}
	if k == len(rest) {
		return true
	}
	if rest[k] != '-' {
		return false
	}
	k++
	if k == len(rest) {
		return false
	}
	for k < len(rest) && (rest[k] == ' ' || rest[k] == '\t') {
		k++
	}
	return k == len(rest)
}

func atLineEnd(s units, i int) bool {
	for k := i; k < len(s) && k < i+lineLook; k++ {
		if s[k] == '\n' {
			return true
		}
		if s[k] != ' ' && s[k] != '\t' && s[k] != '\r' {
			return false
		}
	}
	return i+lineLook >= len(s)
}

func configLineSecret(s units, nameStart int, name, v units, vEnd int) bool {
	if len(v) < 4 || len(v) > 64 || !all1(v, isAlpha) {
		return false
	}
	for k := 0; k+1 < len(v); k++ {
		if isLower(v[k]) && isUpper(v[k+1]) {
			return false
		}
	}
	low := jsLower(v)
	if reserved[low] || configProse[low] || low == jsLower(name) {
		return false
	}
	for _, w := range nameWords(name) {
		if w == low {
			return false
		}
	}
	return atLineStart(s, nameStart) && atLineEnd(s, vEnd)
}

const quotedMax = 256

func valueStop(c rune) bool { return isJSSpace(c) || inSet(c, "\"'`&;,<>)]}") }
func tightStop(c rune) bool { return isJSSpace(c) || inSet(c, "\"'`&;") }

// trimTightTrail is v.replace(/[)\]}>,.]+$/, ”).
func trimTightTrail(v units) units {
	for len(v) > 0 && inSet(v[len(v)-1], ")]}>,.") {
		v = v[:len(v)-1]
	}
	return v
}

func scrubAssignments(s units) units {
	if indexOf(s, "=") < 0 && indexOf(s, ":") < 0 {
		return s
	}
	var out units
	last := 0
	lastIndex := 0
	for {
		m := assign.exec(s, lastIndex)
		if m == nil {
			break
		}
		lastIndex = m.end
		name := m.g(s, 1)
		op := m.g(s, 4)
		ws1, ws2 := m.g(s, 3), m.g(s, 5)
		vStart := m.end
		if !isSecretName(name) || startsWithAt(s, vStart, "[redacted]") {
			continue
		}
		q := at(s, vStart)
		if q == '\\' && (at(s, vStart+1) == '"' || at(s, vStart+1) == '\'') {
			eq := at(s, vStart+1)
			i := vStart + 2
			lim := min(len(s), vStart+2+quotedMax)
			esc := false
			for i < lim && s[i] != '\n' {
				outer := s[i] == '\\' && (at(s, i+1) == '\\' || at(s, i+1) == eq)
				c := s[i]
				if outer {
					c = at(s, i+1)
				}
				if esc {
					esc = false
				} else if c == '\\' {
					esc = true
				} else if c == eq && outer {
					break
				}
				if outer {
					i += 2
				} else {
					i++
				}
			}
			inner := sl(s, vStart+2, i)
			if !(isBlank(inner) || hasPrefix(inner, "[redacted]") || isReference(inner)) {
				out = append(out, sl(s, last, vStart+2)...)
				out = append(out, redacted...)
				last = i
			}
			lastIndex = max(lastIndex, i)
			continue
		}
		if q == '"' || q == '\'' {
			i := vStart + 1
			lim := min(len(s), vStart+1+quotedMax)
			for i < lim && s[i] != q && s[i] != '\n' {
				if s[i] == '\\' && i+1 < lim && s[i+1] != '\n' {
					i += 2
				} else {
					i++
				}
			}
			i = min(i, lim)
			inner := sl(s, vStart+1, i)
			if !(isBlank(inner) || hasPrefix(inner, "[redacted]") || isReference(inner)) {
				out = append(out, sl(s, last, vStart+1)...)
				out = append(out, redacted...)
				last = i
			}
			lastIndex = max(lastIndex, i)
			continue
		}
		tight := eqStr(op, "=") && len(ws1) == 0 && len(ws2) == 0
		stop := valueStop
		if tight {
			stop = tightStop
		}
		vEnd := vStart
		for vEnd < len(s) && vEnd-vStart < 512 && !stop(s[vEnd]) {
			vEnd++
		}
		v := s[vStart:vEnd]
		if tight {
			v = trimTightTrail(v)
		}
		var keep bool
		if tight {
			keep = keepTight(v, name)
		} else {
			keep = keepLoose(v, name) && !configLineSecret(s, m.idx, name, v, vStart+len(v))
		}
		if !keep {
			out = append(out, sl(s, last, vStart)...)
			out = append(out, redacted...)
			last = vStart + len(v)
		}
		lastIndex = max(lastIndex, vEnd)
	}
	if last == 0 {
		return s
	}
	return append(out, s[last:]...)
}

// ---- CLI flag values

const valueAlt = `(?:"(?:[^"\n]{1,256}(?:"|\z)|")|'(?:[^'\n]{1,256}(?:'|\z)|')|\\[^\n]|[^` + wsClass + `"'\x60|;&\\]{1,256})`

var (
	userFlag     = mre(`(?<![A-Za-z0-9_-])(?:-u|--user|--auth)(?:[ \t]+|=)(["']?)([^` + wsClass + `:"'$\x60]{1,128}):(?!//)`)
	userFlagSkip = mre(`(?:^|[` + wsClass + `;|&(])(?:docker|podman|nerdctl|kubectl|sudo|runuser|su)(?=` + ws + `)`)
	mysqlCmd     = mre(`(?<![A-Za-z0-9_.-])(?:mysql|mariadb)[A-Za-z0-9_-]{0,32}(?![A-Za-z0-9_.-])`)
	gluedP       = mre(`(^|[ \t])-p(?!\[redacted\])(` + valueAlt + `{1,16})`)
	sshpass      = mre(`(?<![A-Za-z0-9_.-])(sshpass(?:[ \t]+-[^` + wsClass + `\-p]` + nws + `{0,64}){0,8}[ \t]+-p[ \t]*)(` + valueAlt + `{1,16})`)
	longFlag     = mre(`(?<![A-Za-z0-9_-])--([A-Za-z][A-Za-z0-9_-]{0,63})([ \t]+)`)

	flagSkipWords = set("no", "stdin", "stdout", "interactive", "skip", "disable", "without", "show", "hide", "change", "update",
		"command", "cmd", "helper", "store", "cache", "manager", "min", "prompt")
	flagProse = set("option", "options", "flag", "flags", "argument", "arguments", "arg", "args", "parameter", "param", "switch",
		"is", "was", "are", "to", "and", "or", "the", "a", "an", "with", "for", "from", "in", "on", "of", "if", "when", "instead", "value",
		"values", "also", "must", "should", "can", "will", "not", "as", "that", "which", "here", "there", "then", "only", "field", "variable",
		"works", "does", "did", "has", "had", "but", "so", "it", "its", "this")
)

// isVarRef is \$(?:\w+|\{\w+\}) over the whole of v.
func isVarRef(v units) bool {
	if len(v) < 2 || v[0] != '$' {
		return false
	}
	r := v[1:]
	if all1(r, isWord) {
		return true
	}
	return len(r) >= 3 && r[0] == '{' && r[len(r)-1] == '}' && all1(r[1:len(r)-1], isWord)
}

// varOnly is /^("?)\$(?:\w+|\{\w+\})\1$/.
func varOnly(v units) bool {
	if isVarRef(v) {
		return true
	}
	return len(v) >= 2 && v[0] == '"' && v[len(v)-1] == '"' && isVarRef(v[1:len(v)-1])
}

func flagValue(s units, i int) (int, int) {
	q := at(s, i)
	if q == '"' || q == '\'' {
		k := i + 1
		for k < len(s) && k-i <= 256 && s[k] != q && s[k] != '\n' {
			k++
		}
		return i + 1, k
	}
	k := i
	for k < len(s) && k-i < 256 && !(isJSSpace(s[k]) || inSet(s[k], "\"'`&;|")) {
		k++
	}
	v := trimTightTrail(s[i:k])
	return i, i + len(v)
}

func keepFlagValue(v units) bool {
	if len(v) == 0 || hasPrefix(v, "[redacted]") || v[0] == '-' || isReference(v) {
		return true
	}
	low := jsLower(v)
	if reserved[low] || tightLiterals[low] || flagProse[low] {
		return true
	}
	for _, p := range []string{"id=", "src=", "source=", "env=", "type=", "target="} {
		if hasPrefix(v, p) {
			return true
		}
	}
	return false
}

type span struct{ a, b int }

func applySpans(s units, spans []span) units {
	if len(spans) == 0 {
		return s
	}
	sort.SliceStable(spans, func(i, j int) bool { return spans[i].a < spans[j].a })
	var out units
	last := 0
	for _, sp := range spans {
		if sp.a < last {
			continue
		}
		out = append(out, sl(s, last, sp.a)...)
		out = append(out, redacted...)
		last = sp.b
	}
	return append(out, sl(s, last, len(s))...)
}

func allDigits(v units) bool { return len(v) > 0 && all1(v, isDigit) }

func shortOpt(str units, i int) bool {
	return i >= 2 && str[i-2] == '-' && isAlpha(str[i-1]) && (i == 2 || isJSSpace(str[i-3]))
}

func quotedSpan(vStart int, val units) span {
	if val[0] == '"' || val[0] == '\'' {
		end := vStart + len(val)
		if len(val) > 1 && (val[len(val)-1] == '"' || val[len(val)-1] == '\'') {
			end--
		}
		return span{vStart + 1, end}
	}
	return span{vStart, vStart + len(val)}
}

func scrubFlags(s units) units {
	if indexOf(s, "-") < 0 {
		return s
	}
	var spans []span
	for li := 0; ; {
		m := userFlag.exec(s, li)
		if m == nil {
			break
		}
		li = m.end
		q := m.g(s, 1)
		user := m.g(s, 2)
		vStart := m.end
		vEnd := vStart
		if len(q) > 0 {
			for vEnd < len(s) && vEnd-vStart < 256 && s[vEnd] != q[0] && s[vEnd] != '\n' {
				vEnd++
			}
		} else {
			for vEnd < len(s) && vEnd-vStart < 256 && !(isJSSpace(s[vEnd]) || inSet(s[vEnd], "\"'`")) {
				vEnd++
			}
		}
		pass := s[vStart:vEnd]
		if len(pass) == 0 || hasPrefix(pass, "[redacted]") || isReference(pass) || string(pass) == string(user) || (allDigits(user) && allDigits(pass)) {
			continue
		}
		from := max(0, m.idx-256)
		head := s[from:m.idx]
		nl := -1
		for k := len(head) - 1; k >= 0; k-- {
			if head[k] == '\n' {
				nl = k
				break
			}
		}
		if userFlagSkip.test(head[nl+1:]) {
			continue
		}
		spans = append(spans, span{vStart, vEnd})
		li = max(li, vEnd)
	}
	for li := 0; ; {
		m := mysqlCmd.exec(s, li)
		if m == nil {
			break
		}
		li = m.end
		start := m.end
		end := start
		var q rune
		for ; end < len(s) && end-start < 4096; end++ {
			c := s[end]
			if c == '\n' {
				break
			}
			if c == '\\' && q != '\'' {
				end++
				continue
			}
			if q != 0 {
				if c == q {
					q = 0
				}
			} else if (c == '"' || c == '\'') && (end == start || isJSSpace(s[end-1]) || inSet(s[end-1], "=($\"'\\") || shortOpt(s, end)) {
				q = c
			} else if c == '|' || c == ';' || c == '&' {
				break
			}
		}
		seg := sl(s, start, end)
		for gi := 0; ; {
			g := gluedP.exec(seg, gi)
			if g == nil {
				break
			}
			gi = g.end
			val := g.g(seg, 2)
			if varOnly(val) {
				continue
			}
			vStart := start + g.idx + len(g.g(seg, 1)) + 2
			spans = append(spans, quotedSpan(vStart, val))
		}
		li = max(li, end)
	}
	for li := 0; ; {
		m := sshpass.exec(s, li)
		if m == nil {
			break
		}
		li = m.end
		val := m.g(s, 2)
		if hasPrefix(val, "[redacted]") || varOnly(val) {
			continue
		}
		vStart := m.idx + len(m.g(s, 1))
		spans = append(spans, quotedSpan(vStart, val))
	}
	for li := 0; ; {
		m := longFlag.exec(s, li)
		if m == nil {
			break
		}
		li = m.end
		name := m.g(s, 1)
		if !isSecretName(name) {
			continue
		}
		skip := false
		for _, w := range nameWords(name) {
			if flagSkipWords[w] {
				skip = true
				break
			}
		}
		if skip {
			continue
		}
		vAt := m.end
		if startsWithAt(s, vAt, "[redacted]") {
			continue
		}
		a, b := flagValue(s, vAt)
		v := sl(s, a, b)
		quoted := a != vAt
		var keep bool
		if quoted {
			keep = isBlank(v) || hasPrefix(v, "[redacted]") || isReference(v)
		} else {
			keep = keepFlagValue(v)
		}
		if keep {
			continue
		}
		spans = append(spans, span{a, b})
		li = max(li, b)
	}
	return applySpans(s, spans)
}

func scrubSecrets(s units) units {
	out := s
	for _, p := range secretPatterns {
		if p.need != "" && indexOf(out, p.need) < 0 {
			continue
		}
		cur := out
		g1 := p.group1
		out = p.re.replaceAll(cur, func(m *match) units {
			if g1 && m.has(1) {
				return cat(m.g(cur, 1), redacted)
			}
			return redacted
		})
	}
	out = scrubHex(out)
	return scrubAssignments(scrubFlags(scrubAuthSchemes(out)))
}

// ScrubSecretText scrubs secrets only (no home/user rewriting), for adapters that clip text before it reaches the
// redactor.
func ScrubSecretText(s string) string {
	return dec(scrubBase64(scrubSecrets(enc(s))))
}
