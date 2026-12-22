package kit

import (
	"encoding/json"
	"regexp"
	"strings"
	"unicode/utf16"
	"unicode/utf8"

	"kulis/internal/adapters/jv"
	"kulis/internal/event"
	"kulis/internal/jsx"
	"kulis/internal/redact"
)

// Plan limits.
const (
	PlanStepsMax = 50
	PlanTextMax  = 120
	metaBytesMax = 256 * 1024
)

var stepStatusOK = map[string]bool{"pending": true, "in_progress": true, "completed": true}

// CleanPlanText strips control characters (tabs/newlines become spaces), collapses whitespace and clips to max
// UTF-16 chars (never ending on half a surrogate pair). max <= 0 means PlanTextMax.
// Secrets are scrubbed first: the first half of one that was cut matches no pattern any more (R100-B6).
func CleanPlanText(v string, max int) string {
	if max <= 0 {
		max = PlanTextMax
	}
	if len(v) > max || strings.ContainsAny(v, "\r\n") { // a text kept whole is scrubbed when it leaves the process
		v = redact.ScrubSecretText(jsx.Head(v, planScrubMax))
	}
	return cleanPlan(v, max)
}

// CleanPlanID is CleanPlanText for an identifier, which must stay as it is.
func CleanPlanID(v string, max int) string { return cleanPlan(v, max) }

// planScrubMax bounds the text that is scrubbed, far above what is kept of it.
const planScrubMax = 16 << 10

func cleanPlan(v string, max int) string {
	if max <= 0 {
		max = PlanTextMax
	}
	var sb strings.Builder
	sb.Grow(len(v))
	prevTab := false
	for _, r := range v {
		if r == '\t' || r == '\n' || r == '\r' {
			if !prevTab {
				sb.WriteByte(' ')
			}
			prevTab = true
			continue
		}
		prevTab = false
		if r <= 0x1f || (r >= 0x7f && r <= 0x9f) {
			continue
		}
		sb.WriteRune(r)
	}
	t := jv.Trim(jv.CollapseWS(sb.String()))
	if jsx.IsASCII(t) {
		if len(t) > max {
			t = t[:max]
		}
		return t
	}
	u := utf16.Encode([]rune(t))
	if len(u) > max {
		u = u[:max]
	}
	if n := len(u); n > 0 && u[n-1] >= 0xd800 && u[n-1] <= 0xdbff {
		u = u[:n-1]
	}
	return string(utf16.Decode(u))
}

// CleanPlanRaw is cleanPlanText for a JSON value ("" unless a string).
func CleanPlanRaw(r jv.Raw, max int) string {
	s, ok := r.Str()
	if !ok {
		return ""
	}
	return CleanPlanText(s, max)
}

func stepStatus(r jv.Raw) string {
	if s, ok := r.Str(); ok && stepStatusOK[s] {
		return s
	}
	return "pending"
}

// idOf: a non-empty string (cleaned, 40 chars) or a non-negative integer; "" = undefined.
func idOf(r jv.Raw) string {
	if s, ok := r.Str(); ok {
		if s == "" {
			return ""
		}
		return CleanPlanID(s, 40)
	}
	if n, ok := r.IsInteger(); ok && n >= 0 {
		f, _ := r.Num()
		return jv.NumStr(f)
	}
	return ""
}

func indexList(r jv.Raw) []int {
	var out []int
	r.Each(func(_ int, v jv.Raw) bool {
		n, ok := v.IsInteger()
		if ok && n >= 1 && n <= 10000 {
			for _, x := range out {
				if x == int(n) {
					return true
				}
			}
			out = append(out, int(n))
		}
		return true
	})
	if len(out) > PlanStepsMax {
		out = out[:PlanStepsMax]
	}
	return out
}

func stepsOf(list jv.Raw, textKeys []string) []event.PlanStep {
	out := []event.PlanStep{}
	list.Each(func(_ int, it jv.Raw) bool {
		if len(out) >= PlanStepsMax {
			return false
		}
		if !it.IsObj() {
			return true
		}
		o := it.Obj()
		text := ""
		for _, k := range textKeys {
			text = CleanPlanRaw(o.Get(k), 0)
			if text != "" {
				break
			}
		}
		if text != "" {
			out = append(out, event.PlanStep{ID: idOf(o.Get("id")), Text: text, Status: stepStatus(o.Get("status"))})
		}
		return true
	})
	return out
}

// firstDefined is `a ?? b`.
func firstDefined(a, b jv.Raw) jv.Raw {
	if !a.Nullish() {
		return a
	}
	return b
}

// NormalizePlan maps a task-list tool call to a plan payload, or nil (see kit.js normalizePlan).
func NormalizePlan(toolName string, input jv.Raw) (p *event.Plan) {
	defer func() {
		if recover() != nil {
			p = nil
		}
	}()
	name := strings.ToLower(toolName)
	if name == "mcp__ccd_turn__wrap_up" {
		return &event.Plan{Source: "tasks", Op: "finish"}
	}
	a := input
	if s, ok := input.Str(); ok {
		if !json.Valid([]byte(s)) {
			return nil
		}
		a = jv.Of([]byte(s))
	}
	if !a.IsObj() {
		return nil
	}
	o := a.Obj()
	switch name {
	case "mcp__ccd_turn__update_plan":
		if items := o.Get("items"); items.IsArr() {
			return &event.Plan{Source: "tasks", Op: "replace", Steps: stepsOf(items, []string{"content", "text", "step"}), HasSteps: true}
		}
		done := indexList(o.Get("done"))
		start := 0
		if n, ok := o.Get("start").IsInteger(); ok && n >= 1 && n <= 10000 {
			start = int(n)
		}
		if o.Get("advance").True() || len(done) > 0 || start != 0 {
			pl := &event.Plan{Source: "tasks", Op: "advance", Start: start}
			if len(done) > 0 {
				pl.Done = done
			}
			return pl
		}
		return nil
	case "todowrite":
		if todos := o.Get("todos"); todos.IsArr() {
			return &event.Plan{Source: "tasks", Op: "replace", Steps: stepsOf(todos, []string{"content", "subject", "activeForm"}), HasSteps: true}
		}
		return nil
	case "taskcreate":
		text := CleanPlanRaw(o.Get("subject"), 0)
		if text == "" {
			text = CleanPlanRaw(o.Get("content"), 0)
		}
		if text == "" {
			text = CleanPlanRaw(o.Get("description"), 0)
		}
		if text == "" {
			return nil
		}
		id := idOf(firstDefined(o.Get("id"), o.Get("taskId")))
		return &event.Plan{Source: "tasks", Op: "upsert", Steps: []event.PlanStep{{ID: id, Text: text, Status: stepStatus(o.Get("status"))}}, HasSteps: true}
	case "taskupdate":
		id := idOf(firstDefined(o.Get("taskId"), o.Get("id")))
		if id == "" {
			return nil
		}
		text := CleanPlanRaw(o.Get("subject"), 0)
		if text == "" {
			text = CleanPlanRaw(o.Get("content"), 0)
		}
		raw := o.Get("status")
		if !raw.Defined() && text == "" {
			return nil
		}
		status := ""
		if raw.S() == "deleted" && raw.IsStr() {
			status = "deleted"
		} else if raw.Defined() {
			status = stepStatus(raw)
		}
		return &event.Plan{Source: "tasks", Op: "upsert", Steps: []event.PlanStep{{ID: id, Text: text, Status: status, Update: true}}, HasSteps: true}
	}
	return nil
}

// ---------------------------------------------------------------- workflow script meta (read as text only)

func isWS(c rune) bool { return jv.IsSpace(c) }

func isIdentStart(c rune) bool {
	return c == '_' || c == '$' || (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z')
}

func isIdentChar(c rune) bool { return isIdentStart(c) || (c >= '0' && c <= '9') }

// at is s[i] or 0 (JS undefined) out of range.
func at(s []rune, i int) rune {
	if i < 0 || i >= len(s) {
		return 0
	}
	return s[i]
}

func indexFrom(s []rune, sub string, from int) int {
	r := []rune(sub)
	if from < 0 {
		from = 0
	}
	for i := from; i+len(r) <= len(s); i++ {
		ok := true
		for j := range r {
			if s[i+j] != r[j] {
				ok = false
				break
			}
		}
		if ok {
			return i
		}
	}
	return -1
}

func skipString(s []rune, i int) int {
	q := s[i]
	for j := i + 1; j < len(s); j++ {
		if s[j] == '\\' {
			j++
		} else if s[j] == q {
			return j
		}
	}
	return len(s)
}

func skipBalanced(s []rune, i int) int {
	depth := 0
	for ; i < len(s); i++ {
		c := s[i]
		switch {
		case c == '"' || c == '\'' || c == '`':
			i = skipString(s, i)
		case c == '/' && at(s, i+1) == '/':
			nl := indexFrom(s, "\n", i)
			if nl == -1 {
				i = len(s)
			} else {
				i = nl
			}
		case c == '/' && at(s, i+1) == '*':
			e := indexFrom(s, "*/", i+2)
			if e == -1 {
				i = len(s)
			} else {
				i = e + 1
			}
		case c == '[' || c == '{' || c == '(':
			depth++
		case c == ']' || c == '}' || c == ')':
			depth--
			if depth == 0 {
				return i + 1
			}
		}
	}
	return len(s)
}

func blockEnd(s []rune, i int) int {
	e := indexFrom(s, "*/", i+2)
	if e < 0 {
		return len(s) - 1
	}
	return e + 1
}

func hexVal(rs []rune) (int, bool) {
	n := 0
	for _, c := range rs {
		d := digitHex(c)
		if d < 0 {
			return 0, false
		}
		n = n*16 + d
	}
	return n, true
}

func digitHex(c rune) int {
	switch {
	case c >= '0' && c <= '9':
		return int(c - '0')
	case c >= 'a' && c <= 'f':
		return int(c-'a') + 10
	case c >= 'A' && c <= 'F':
		return int(c-'A') + 10
	}
	return -1
}

// readString reads the literal at s[i]; ok=false for a template literal with ${}.
func readString(s []rune, i int) (value string, ok bool, end int) {
	end = skipString(s, i)
	lo := i + 1
	if lo > end {
		lo = end
	}
	raw := s[lo:end]
	if s[i] == '`' && indexFrom(raw, "${", 0) >= 0 {
		return "", false, end
	}
	var u []uint16
	for k := 0; k < len(raw); k++ {
		c := raw[k]
		if c != '\\' || k+1 >= len(raw) {
			u = utf16.AppendRune(u, c)
			continue
		}
		g := raw[k+1:]
		if g[0] == 'u' && len(g) > 1 && g[1] == '{' {
			j := 2
			for j < len(g) && j < 8 && digitHex(g[j]) >= 0 {
				j++
			}
			if j > 2 && j < len(g) && g[j] == '}' {
				cp, _ := hexVal(g[2:j])
				if cp <= 0x10ffff {
					u = utf16.AppendRune(u, rune(cp))
				}
				k += j + 1
				continue
			}
		}
		if g[0] == 'u' && len(g) >= 5 {
			if v, okh := hexVal(g[1:5]); okh {
				u = append(u, uint16(v))
				k += 5
				continue
			}
		}
		if g[0] == 'x' && len(g) >= 3 {
			if v, okh := hexVal(g[1:3]); okh {
				u = append(u, uint16(v))
				k += 3
				continue
			}
		}
		switch g[0] {
		case 'n', 't', 'r':
			u = append(u, ' ')
		default:
			u = utf16.AppendRune(u, g[0])
		}
		k++
	}
	return string(utf16.Decode(u)), true, end
}

var (
	reColon     = mustRuneRe(`^[` + jv.SpaceClass + `]*:[` + jv.SpaceClass + `]*`)
	reKeyColon  = mustRuneRe(`^([A-Za-z_$][A-Za-z0-9_$]*)[` + jv.SpaceClass + `]*:[` + jv.SpaceClass + `]*`)
	rePhases    = mustRuneRe(`^phases[` + jv.SpaceClass + `]*:[` + jv.SpaceClass + `]*\[`)
	reMetaStart = mustRuneRe(`export[` + jv.SpaceClass + `]+const[` + jv.SpaceClass + `]+meta[` + jv.SpaceClass + `]*=[` + jv.SpaceClass + `]*\{`)
)

// phaseTitle is the title of one phase element: a string literal or the object's top-level `title` string.
func phaseTitle(el []rune) (string, bool) {
	i := 0
	for {
		for i < len(el) && isWS(el[i]) {
			i++
		}
		if at(el, i) == '/' && at(el, i+1) == '*' {
			i = blockEnd(el, i) + 1
		} else if at(el, i) == '/' && at(el, i+1) == '/' {
			nl := indexFrom(el, "\n", i)
			if nl < 0 {
				i = len(el)
			} else {
				i = nl + 1
			}
		} else {
			break
		}
	}
	c0 := at(el, i)
	if c0 == '"' || c0 == '\'' || c0 == '`' {
		v, ok, _ := readString(el, i)
		return v, ok
	}
	if c0 != '{' {
		return "", false
	}
	depth := 0
	for ; i < len(el); i++ {
		c := el[i]
		if c == '/' && at(el, i+1) == '*' {
			i = blockEnd(el, i)
			continue
		}
		if c == '/' && at(el, i+1) == '/' {
			nl := indexFrom(el, "\n", i)
			if nl < 0 {
				i = len(el)
			} else {
				i = nl
			}
			continue
		}
		switch {
		case c == '"' || c == '\'' || c == '`':
			wasKey := depth == 1
			v, ok, end := readString(el, i)
			if wasKey && ok && v == "title" {
				if m := reColon.find(el, end+1); m >= 0 {
					j := end + 1 + m
					if cj := at(el, j); cj == '"' || cj == '\'' || cj == '`' {
						v2, ok2, _ := readString(el, j)
						return v2, ok2
					}
				}
			}
			i = end
		case c == '[' || c == '{' || c == '(':
			depth++
		case c == ']' || c == '}' || c == ')':
			depth--
		case depth == 1 && isIdentStart(c) && !isIdentChar(at(el, i-1)):
			if g := reKeyColon.submatch(el, i); g != nil {
				if g.g[1] == "title" {
					j := i + g.len
					if cj := at(el, j); cj == '"' || cj == '\'' || cj == '`' {
						v, ok, _ := readString(el, j)
						return v, ok
					}
					return "", false
				}
				i += len([]rune(g.g[1])) - 1
			}
		}
	}
	return "", false
}

// ParseWorkflowMeta returns the ordered phase titles of `export const meta = { phases: [...] }` in a saved
// workflow script, read as text only (never evaluated); nil when absent.
func ParseWorkflowMeta(text string) (titles []string) {
	defer func() {
		if recover() != nil {
			titles = nil
		}
	}()
	if text == "" {
		return nil
	}
	if jsx.Len(text) > metaBytesMax {
		text = jsx.Head(text, metaBytesMax)
	}
	src := []rune(text)
	mi, ml := reMetaStart.index(src)
	if mi < 0 {
		return nil
	}
	objStart := mi + ml - 1
	objEnd := skipBalanced(src, objStart)
	body := src[objStart:objEnd]
	depth := 0
	atIdx := -1
	for i := 0; i < len(body); i++ {
		c := body[i]
		switch {
		case c == '"' || c == '\'' || c == '`':
			i = skipString(body, i)
		case c == '/' && at(body, i+1) == '/':
			nl := indexFrom(body, "\n", i) + 1
			if nl == 0 {
				nl = len(body)
			}
			i = nl - 1
		case c == '/' && at(body, i+1) == '*':
			i = blockEnd(body, i)
		case c == '[' || c == '{' || c == '(':
			depth++
		case c == ']' || c == '}' || c == ')':
			depth--
		case depth == 1 && c == 'p' && indexFrom(body[i:min(len(body), i+6)], "phases", 0) == 0 && !isIdentChar(at(body, i-1)) && rePhases.find(body[i:min(len(body), i+40)], 0) >= 0:
			atIdx = indexFrom(body, "[", i)
		}
		if atIdx >= 0 {
			break
		}
	}
	if atIdx < 0 {
		return nil
	}
	arr := body[atIdx:skipBalanced(body, atIdx)]
	start := 1
	depth = 0
	push := func(end int) {
		if start > end {
			return
		}
		el := arr[start:end]
		if jv.Trim(string(el)) != "" {
			v, _ := phaseTitle(el)
			if t := CleanPlanText(v, 0); t != "" {
				titles = append(titles, t)
			}
		}
	}
	for i := 1; i < len(arr) && len(titles) < PlanStepsMax; i++ {
		c := arr[i]
		switch {
		case c == '"' || c == '\'' || c == '`':
			i = skipString(arr, i)
		case c == '/' && at(arr, i+1) == '/':
			nl := indexFrom(arr, "\n", i) + 1
			if nl == 0 {
				nl = len(arr)
			}
			i = nl - 1
		case c == '/' && at(arr, i+1) == '*':
			i = blockEnd(arr, i)
		case c == '[' || c == '{' || c == '(':
			depth++
		case c == ']' || c == '}' || c == ')':
			depth--
			if depth < 0 {
				push(i)
				i = len(arr) // break
			}
		case c == ',' && depth == 0:
			push(i)
			start = i + 1
		}
	}
	if len(titles) == 0 {
		return nil
	}
	if len(titles) > PlanStepsMax {
		titles = titles[:PlanStepsMax]
	}
	return titles
}

// runeRe runs a Go regexp over a rune slice and reports positions in runes.
type runeRe struct{ re *regexp.Regexp }

func mustRuneRe(src string) runeRe { return runeRe{regexp.MustCompile(src)} }

// find returns the match length (in runes) of an anchored pattern at s[from:], or -1.
func (r runeRe) find(s []rune, from int) int {
	if from > len(s) {
		from = len(s)
	}
	str := string(s[from:])
	loc := r.re.FindStringIndex(str)
	if loc == nil {
		return -1
	}
	return utf8.RuneCountInString(str[loc[0]:loc[1]])
}

// index returns the rune start and rune length of the first match, or -1.
func (r runeRe) index(s []rune) (int, int) {
	str := string(s)
	loc := r.re.FindStringIndex(str)
	if loc == nil {
		return -1, 0
	}
	return utf8.RuneCountInString(str[:loc[0]]), utf8.RuneCountInString(str[loc[0]:loc[1]])
}

type groups struct {
	g   []string
	len int
}

// submatch returns the groups of an anchored match at s[from:], or nil.
func (r runeRe) submatch(s []rune, from int) *groups {
	str := string(s[from:])
	m := r.re.FindStringSubmatch(str)
	if m == nil {
		return nil
	}
	return &groups{g: m, len: utf8.RuneCountInString(m[0])}
}
