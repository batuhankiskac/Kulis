package safe

import (
	"regexp"
	"strings"
	"unicode/utf8"

	"kulis/internal/adapters/jv"
	"kulis/internal/redact"
)

const (
	runMax     = 1024
	runKeep    = 512
	tokenReach = 4096
)

// units is the UTF-16 length of r.
func units(r rune) int {
	if r >= 0x10000 {
		return 2
	}
	return 1
}

// headEnd is the byte index where the whitespace-collapsed text reaches target UTF-16 chars.
func headEnd(s string, target int) int {
	n := 0
	inWs := true
	for i := 0; i < len(s); {
		r, w := utf8.DecodeRuneInString(s[i:])
		if jv.IsSpace(r) {
			if !inWs {
				n++
				inWs = true
			}
		} else {
			n += units(r)
			inWs = false
		}
		i += w
		if n >= target {
			return i
		}
	}
	return len(s)
}

// shrinkRuns shrinks whitespace runs of runMax+ chars to their last runKeep chars (plus one line break when the
// dropped part had one).
func shrinkRuns(s string) string {
	var sb strings.Builder
	last := 0
	changed := false
	for i := 0; i < len(s); {
		r, w := utf8.DecodeRuneInString(s[i:])
		if !jv.IsSpace(r) {
			i += w
			continue
		}
		j := i
		cnt := 0
		for j < len(s) {
			r2, w2 := utf8.DecodeRuneInString(s[j:])
			if !jv.IsSpace(r2) {
				break
			}
			cnt++
			j += w2
		}
		if cnt >= runMax {
			keepFrom := j
			for c := 0; c < runKeep; c++ {
				_, w2 := utf8.DecodeLastRuneInString(s[:keepFrom])
				keepFrom -= w2
			}
			nl := strings.Contains(s[i:keepFrom], "\n")
			sb.WriteString(s[last:i])
			if nl {
				sb.WriteByte('\n')
			}
			sb.WriteString(s[keepFrom:j])
			last = j
			changed = true
		}
		i = j
	}
	if !changed {
		return s
	}
	sb.WriteString(s[last:])
	return sb.String()
}

// Clip collapses whitespace and truncates to at most n chars (with an ellipsis); secrets are scrubbed first,
// on a bounded head that still has its line structure and whole tokens.
func Clip(raw string, n int) string {
	if raw == "" {
		return ""
	}
	end := headEnd(raw, n*4+512)
	split := false
	if end < len(raw) {
		j := end
		u := 0
		for j < len(raw) && u < tokenReach {
			r, w := utf8.DecodeRuneInString(raw[j:])
			if jv.IsSpace(r) {
				break
			}
			j += w
			u += units(r)
		}
		if j < len(raw) {
			r, _ := utf8.DecodeRuneInString(raw[j:])
			split = !jv.IsSpace(r)
		}
		end = j
	}
	k := end
	for k < len(raw) {
		r, w := utf8.DecodeRuneInString(raw[k:])
		if !jv.IsSpace(r) {
			break
		}
		k += w
	}
	more := k < len(raw)
	head := shrinkRuns(raw[:end])
	t := jv.Trim(jv.CollapseWS(redact.ScrubSecretText(head)))
	return redact.CutText(t, n, redact.CutOpts{More: more, Split: split})
}

// ClipRaw is clip(v) for a JSON value: null/undefined -> "", strings as-is, anything else String(v).
func ClipRaw(r jv.Raw, n int) string {
	if r.Nullish() {
		return ""
	}
	if s, ok := r.Str(); ok {
		return Clip(s, n)
	}
	return Clip(r.JSString(), n)
}

// ---------------------------------------------------------------- injected wrappers

var wrapperTags = map[string]bool{}

func init() {
	for _, t := range []string{
		// Claude Code
		"system-reminder", "task-notification", "local-command-caveat", "local-command-stdout", "local-command-stderr",
		"command-name", "command-message", "command-args", "command-contents", "bash-input", "bash-stdout", "bash-stderr",
		"user-prompt-submit-hook", "tools-used-before-summary", "persisted-output", "tool_use_error",
		"ide_opened_file", "ide_selection", "ide_diagnostics", "session-start-hook",
		// Codex
		"environment_context", "user_instructions", "instructions", "developer_instructions", "skills_instructions",
		"permissions instructions", "plugins_instructions", "apps_instructions", "app-context", "recommended_plugins",
		"multi_agent_mode", "multi_agent_role", "collaboration_mode", "send_user_message_question_reply", "turn_aborted",
		"subagent_notification", "image_resize_notice", "codex_internal_context", "model_switch", "skill", "image",
		"user_shell_command",
	} {
		wrapperTags[t] = true
	}
}

const ws = jv.SpaceClass

var (
	wrapOpen    = regexp.MustCompile(`^<([A-Za-z][A-Za-z0-9_-]*)((?:[` + ws + `][^<>]{0,300})?)/?>`)
	attrChars   = regexp.MustCompile(`[="'\[\]]`)
	sepChars    = regexp.MustCompile(`[-_ ]`)
	childOnNext = regexp.MustCompile(`^[ \t]*\n[` + ws + `]*<`)
)

// IsInjectedWrapper reports whether raw is an agent-injected wrapper (<system-reminder>..., <command-name>,
// <environment_context>, ...) rather than a real prompt that merely starts with '<'.
func IsInjectedWrapper(raw string) bool {
	s := jv.Trim(raw)
	m := wrapOpen.FindStringSubmatch(s)
	if m == nil {
		return false
	}
	first := m[1]
	rest := jv.Trim(m[2])
	full := first
	if rest != "" && !attrChars.MatchString(rest) {
		full = first + " " + jv.CollapseWS(rest)
	}
	known := ""
	if wrapperTags[strings.ToLower(full)] {
		known = full
	} else if wrapperTags[strings.ToLower(first)] {
		known = first
	}
	if known != "" {
		if sepChars.MatchString(known) {
			return true
		}
		after := s[len(m[0]):]
		if attrChars.MatchString(rest) || after == "" || childOnNext.MatchString(after) {
			return true
		}
		if strings.Contains(strings.ToLower(s), "</"+strings.ToLower(known)+">") {
			return true
		}
	}
	names := []string{full}
	if first != full {
		names = append(names, first)
	}
	for _, name := range names {
		cl := "</" + name + ">"
		i := strings.Index(s, cl)
		if i > 0 && i+len(cl) == len(s) {
			return true
		}
	}
	return false
}
