package safe

import (
	"regexp"
	"strings"

	"kulis/internal/adapters/jv"
	"kulis/internal/jsx"
)

var agentCLIs = map[string]string{
	"omp": "omp", "agy": "agy", "codex": "codex", "claude": "claude", "gemini": "gemini", "vibe": "vibe", "opencode": "opencode",
	"goose": "goose", "amp": "amp", "qwen": "qwen", "droid": "droid", "pi": "pi", "kit": "kit", "copilot": "copilot",
}

// SPAWN_RE / RUN_STYLE of the spawn policy (lookarounds: regexp2 through jsx).
var (
	spawnRe   = jsx.MustRe(`(?:^|[;&|(`+"`"+`\n])[ \t]*(?:(?:do|then|else|nohup|time|exec|caffeinate(?:[ \t]+-\w+)*|sudo|xargs|timeout[ \t]+\S+|env|\w+=(?:\$\(\([^\n]{0,200}?\)\)|\$\([^()\n]{0,200}\)|[^\s;&|$]|\$(?!\())+)[ \t]+)*(?:[\w.~-]*\/)*([a-z]+)(?=[ \t])(?=([^;&|\n]{0,300}))`, "g")
	runStyle  = jsx.MustRe(`(?:^|\s)(?:-p|--print|--prompt|-x|--execute)(?=[\s=]|$)|^(?:\s+-[\w-]+(?:=\S+)?)*\s+(?:exec|run|e)(?=\s|$)|^\s+["']`, "")
	noSession = regexp.MustCompile(`\s--(?:no-session|ephemeral)\b`)
	heredoc   = jsx.MustRe(`<<(?!<)-?[ \t]*(?:'([^']+)'|"([^"]+)"|([\w.-]+))`, "")
	lineCont  = regexp.MustCompile(`\\\r?\n`)
)

// maskShell joins line continuations, drops heredoc bodies and blanks quoted strings (best effort).
func maskShell(text string) string {
	lines := strings.Split(lineCont.ReplaceAllLiteralString(text, " "), "\n")
	kept := make([]string, 0, len(lines))
	tag := ""
	inTag := false
	for _, line := range lines {
		if inTag {
			if jv.Trim(line) == tag {
				inTag = false
			}
			continue
		}
		kept = append(kept, line)
		if h := heredoc.Exec(line); h != nil {
			inTag = true
			switch {
			case h.Has[1]:
				tag = h.Groups[1]
			case h.Has[2]:
				tag = h.Groups[2]
			default:
				tag = h.Groups[3]
			}
		}
	}
	src := []rune(strings.Join(kept, "\n"))
	var out strings.Builder
	out.Grow(len(src))
	var q rune
	depth := 0
	for i := 0; i < len(src); i++ {
		c := src[i]
		switch {
		case q == 0:
			if c == '\\' {
				out.WriteByte(' ')
				i++
				continue
			}
			if c == '\'' || c == '"' {
				q = c
			}
			out.WriteRune(c)
		case q == '\'':
			if c == '\'' {
				q = 0
				out.WriteRune(c)
			} else if c == '\n' {
				out.WriteByte(' ')
			} else {
				out.WriteByte('_')
			}
		case depth > 0:
			if c == '(' {
				depth++
			} else if c == ')' {
				depth--
			}
			out.WriteRune(c)
		case c == '\\':
			out.WriteString("__")
			i++
		case c == '$' && i+1 < len(src) && src[i+1] == '(':
			depth = 1
			out.WriteString("$(")
			i++
		case c == '"':
			q = 0
			out.WriteRune(c)
		case c == '\n':
			out.WriteByte(' ')
		default:
			out.WriteByte('_')
		}
	}
	return out.String()
}

// SpawnedHarnesses returns the harness ids of the agent CLIs a shell command starts (max 8).
func SpawnedHarnesses(command string) (out []string) {
	defer func() {
		if recover() != nil {
			out = nil
		}
	}()
	if command == "" {
		return nil
	}
	if jsx.Len(command) > 20000 {
		command = jsx.Head(command, 20000)
	}
	text := maskShell(command)
	for _, m := range spawnRe.All(text) {
		if len(out) >= 8 {
			break
		}
		h := agentCLIs[m.Groups[1]]
		if h != "" && runStyle.Test(m.Groups[2]) && !noSession.MatchString(m.Groups[2]) {
			out = append(out, h)
		}
	}
	return out
}
