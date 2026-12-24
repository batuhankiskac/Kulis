package safe

import (
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"

	"kulis/internal/harness"
)

// testdata/allowlist.txt records which adapter id may read which path, over every combination of the ids, environments
// and path shapes below. It was written by the allowlist of the first Go server and is frozen: a line that is missing
// from the result is a lost source, a new line is a wider allowlist. Neither may happen by accident.

var allowIDs = []string{"claude", "omp", "codex", "vibe", "agy", "pi", "qwen", "gemini", "copilot", "droid", "amp", "opencode", "kilo", "goose",
	"cline", "roo", "claude-account", "claude-credentials", "codex-auth", "omp-auth-db", "project-git", "project-reflog", "no-such-id", ""}

type allowEnv struct {
	name, platform string
	vars           map[string]string // a leading "/" is made absolute for the host
}

var allowEnvs = []allowEnv{
	{"darwin", "darwin", nil},
	{"linux", "linux", nil},
	{"win32", "win32", nil},
	{"none", "", nil},
	{"xdg", "linux", map[string]string{"XDG_DATA_HOME": "/xdg/data", "XDG_CONFIG_HOME": "/xdg/config", "XDG_STATE_HOME": "/xdg/state"}},
	{"xdg-relative", "linux", map[string]string{"XDG_DATA_HOME": "xdg/data", "XDG_CONFIG_HOME": "../config"}},
	{"appdata", "win32", map[string]string{"APPDATA": "/appdata"}},
	{"vars", "darwin", map[string]string{"PI_CODING_AGENT_DIR": "/v/pi", "QWEN_HOME": "/v/qwen", "GEMINI_CLI_HOME": "/v/gemini", "COPILOT_HOME": "/v/copilot",
		"FACTORY_DIR": "/v/factory", "GOOSE_PATH_ROOT": "/v/goose", "CLINE_DIR": "/v/cline"}},
	{"vars2", "darwin", map[string]string{"PI_CODING_AGENT_DIR": "/v/pi", "PI_CODING_AGENT_SESSION_DIR": "/v/pisessions", "QWEN_HOME": "/v/qwen",
		"QWEN_RUNTIME_DIR": "/v/qwenrt", "CLINE_DIR": "/v/cline", "CLINE_DATA_DIR": "/v/clinedata"}},
	{"vars-relative", "linux", map[string]string{"PI_CODING_AGENT_DIR": "v/pi", "PI_CODING_AGENT_SESSION_DIR": "v/pi", "QWEN_HOME": "v/q", "QWEN_RUNTIME_DIR": ".",
		"GEMINI_CLI_HOME": "~/g", "COPILOT_HOME": "c", "FACTORY_DIR": "f", "GOOSE_PATH_ROOT": "g", "CLINE_DIR": "c", "CLINE_DATA_DIR": "d"}},
	{"vars-root", "linux", map[string]string{"PI_CODING_AGENT_SESSION_DIR": "/", "XDG_DATA_HOME": "/"}},
}

// allowDirs are the folders agents use ("~" is the home folder) and some next to them.
func allowDirs() []string {
	out := []string{"~", "/", "/etc", "~/Documents", "~/.ssh/.claude/projects", "/elsewhere/.claude/projects",
		"~/.claude", "~/.claude/projects", "~/.claude/projects2", "~/.claude/sessions", "~/.claude/debug",
		"~/.omp", "~/.omp/agent", "~/.omp/agent/sessions", "~/.omp/debug", "~/.omp/logs",
		"~/.codex", "~/.codex/sessions", "~/.codex/archived_sessions", "~/.codex/log",
		"~/.vibe", "~/.vibe/logs", "~/.vibe/logs/session", "~/.vibe/logs/session/active", "~/.vibe/logs/session/unified",
		"~/.gemini", "~/.gemini/tmp", "~/.gemini/antigravity", "~/.gemini/antigravity/conversations", "~/.gemini/antigravity/brain", "~/.gemini/antigravity/knowledge",
		"~/.pi/agent", "~/.pi/agent/sessions", "~/.qwen", "~/.qwen/projects", "~/.copilot", "~/.copilot/session-state",
		"~/.factory", "~/.factory/sessions", "~/.cline", "~/.cline/data", "~/.cline/data/sessions",
		"/v/pi", "/v/pi/sessions", "/v/pisessions", "/v/qwen/projects", "/v/qwenrt/projects", "/v/gemini/tmp", "/v/gemini/.gemini/tmp", "/v/copilot/session-state",
		"/v/factory/sessions", "/v/goose/data/sessions", "/v/goose/sessions", "/v/cline/data/sessions", "/v/clinedata/sessions", "/v/clinedata/data/sessions"}
	for _, data := range []string{"~/.local/share", "/xdg/data", "~/xdg/data", ""} {
		for _, d := range []string{"/amp", "/amp/threads", "/opencode", "/opencode/storage", "/kilo", "/goose", "/goose/sessions"} {
			out = append(out, data+d)
		}
	}
	for _, conf := range []string{"~/Library/Application Support", "~/AppData/Roaming", "~/.config", "/xdg/config", "/appdata"} {
		for _, x := range []string{"saoudrizwan.claude-dev", "rooveterinaryinc.roo-cline", "kilocode.kilo-code"} {
			for _, app := range []string{"Code", "Code - Insiders", "VSCodium", "Cursor", "Windsurf"} {
				out = append(out, conf+"/"+app+"/User/globalStorage/"+x+"/tasks")
			}
		}
		out = append(out, conf+"/Other/User/globalStorage/kilocode.kilo-code/tasks", conf+"/Code/User/globalStorage/other.extension/tasks")
	}
	return out
}

// allowFiles are the shapes of the names below a folder.
var allowFiles = []string{
	"", "a", "a.jsonl", "a.JSONL", ".jsonl", "a.jsonl.bak", "a.json", "a.JSON", "a.txt", "p/a.jsonl", "p/.jsonl", "p/a.json", "p/a.JSONL", "p/q/a.jsonl", "p/q/r/a.jsonl",
	"p/q/r/s/t/u/a.jsonl", "p/../a.jsonl", "../a.jsonl", "p/../../x/a.jsonl",
	"123.json", "0.json", "12a.json", "123.JSON", "123.key", "p/123.json",
	"p/s/workflows/scripts/x.js", "p/s/workflows/scripts/x.JS", "p/s/workflows/scripts/x.mjs", "p/s/workflows/x.js", "p/s/workflows/scripts/y/x.js", "p/s/other/scripts/x.js", "s/workflows/scripts/x.js",
	"p/s/subagents/workflows/r/journal.jsonl", "p/s/subagents/agent-1.jsonl",
	"77.ready", "12345678901.ready", "x.ready", "p/77.ready",
	"agent.db", "agent.db-wal", "agent.db-shm", "agent.db-journal", "agent.dbx", "p/agent.db", "Agent.db",
	"active/a.json", "p/active/a.json", "p/meta.json", "p/meta.lock.json", "p/.hidden.json", "unified/u/journal/1.jsonl", "unified/u/listing-summary.json", "p/messages.jsonl", "p/x.lock",
	"11111111-1111-1111-1111-111111111111.db", "11111111-1111-1111-1111-111111111111.db-wal", "11111111-1111-1111-1111-111111111111/task.md",
	"p/chats/a.jsonl", "p/chats/a.json", "p/chats/a.JSONL", "p/chats/a.txt", "p/chats/s/a.jsonl", "p/chats/s/t/a.jsonl", "p/logs/a.jsonl", "chats/a.jsonl",
	"s/events.jsonl", "s/Events.jsonl", "s/workspace.yaml", "events.jsonl", "s/t/events.jsonl",
	"p/0123abcd-ef.settings.json", "p/0123ABCD-EF.SETTINGS.JSON", "p/0123.settings.json", "p/settings.json", "0123abcd-ef.settings.json",
	"T-0123-abcd.json", "t-0123-ABCD.JSON", "T-xyz.json", "T-0123.json.bak", "p/T-0123.json", "T-.json",
	"opencode.db", "opencode.db-wal", "opencode.db-shm", "opencode-dev.db", "OpenCode-Dev.DB-WAL", "opencode-a-b.db", "opencode.dbx", "opencode-.db", "p/opencode.db",
	"kilo.db", "kilo.db-wal", "kilo-beta.db-shm", "kilo.db.bak", "\u212Ailo.db", "p/kilo.db",
	"sessions.db", "sessions.db-wal", "sessions.db-shm", "Sessions.db", "sessions.db2", "p/sessions.db",
	"task1/ui_messages.json", "task1/task_metadata.json", "task1/history_item.json", "task1/api_conversation_history.json", "task1/task1.json", "task1/task1.messages.json", "task1/task2.json",
	"abc/ui_messages.json", "a b c d/ui_messages.json", "a b c d/history_item.json", "task1/x/ui_messages.json", "ui_messages.json", "task1/UI_messages.json",
	"auth.json", "p/auth.jsonl", "p/authors.jsonl", "p/config.json", "p/config-1.json", "p/reconfig.json", "p/oauth.json", "p/x-cache.json", "p/whoami.json", "p/.env", "p/id_rsa", "p/a.pem", "p/my-credentials.json",
	"credentials/a.jsonl", "p/.ssh/a.jsonl", "p/oauth/a.jsonl", "p/.AWS/a.jsonl",
	".claude.json", ".claude.json.bak", ".credentials.json", ".credentials.json.bak", "credentials.json", "p/.credentials.json",
	".git", ".git/HEAD", ".git/config", ".git/logs/HEAD", ".git/logs/refs/heads/main", ".git/worktrees/w/HEAD", ".git/worktrees/w/logs/HEAD", ".git/worktrees/w x/HEAD", ".git/worktrees/w/index",
	"logs/HEAD", "HEAD",
}

// coreFiles is one accepted name per source: enough to see which folders an environment opens.
var coreFiles = []string{"123.json", "p/a.jsonl", "77.ready", "agent.db", "p/chats/a.jsonl", "s/events.jsonl", "T-0123-abcd.json", "opencode.db", "kilo.db", "sessions.db",
	"task1/ui_messages.json", "task1/task1.json", ".credentials.json"}

func hostPath(home, p string) string {
	if p == "~" || strings.HasPrefix(p, "~/") {
		return home + filepath.FromSlash(p[1:])
	}
	return abs(p)
}

func (e allowEnv) env(home string) harness.Env {
	vars := map[string]string{}
	for k, v := range e.vars {
		if strings.HasPrefix(v, "/") {
			v = abs(v)
		}
		vars[k] = v
	}
	return harness.Env{Home: home, Platform: e.platform, Vars: vars}
}

// allowHome is not under /home: macOS asks its automounter about every name there.
var allowHome = abs("/h/demo")

// allowedNow lists "id env path" for every allowed combination: every name in the usual folders, and the core names in
// every folder and environment.
func allowedNow() []string {
	lists := make([][]string, len(allowEnvs))
	var wg sync.WaitGroup
	for i, e := range allowEnvs {
		wg.Add(1)
		go func() {
			defer wg.Done()
			en := e.env(allowHome)
			for _, d := range allowDirs() {
				files := coreFiles
				if e.name == "linux" && !strings.HasPrefix(d, "/v/") && !strings.Contains(d, "/xdg/") &&
					(!strings.Contains(d, "globalStorage") || strings.HasPrefix(d, "~/.config/Code/")) {
					files = append(slices.Clone(coreFiles), allowFiles...)
				}
				for _, f := range files {
					p := d
					if f != "" {
						p = strings.TrimSuffix(d, "/") + "/" + f
					}
					h := hostPath(allowHome, p)
					for _, id := range allowIDs {
						if IsAllowedPath(id, h, en) {
							lists[i] = append(lists[i], id+"\t"+e.name+"\t"+p)
						}
					}
				}
			}
		}()
	}
	wg.Wait()
	out := slices.Concat(lists...)
	slices.Sort(out)
	return slices.Compact(out)
}

func diffLines(t *testing.T, want, got []string) {
	t.Helper()
	w, g := map[string]bool{}, map[string]bool{}
	for _, l := range want {
		w[l] = true
	}
	for _, l := range got {
		g[l] = true
		if !w[l] {
			t.Errorf("wider: %s", l)
		}
	}
	for _, l := range want {
		if !g[l] {
			t.Errorf("lost: %s", l)
		}
	}
}

func goldenLines(t *testing.T, name string) []string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("testdata", name))
	if err != nil {
		t.Fatal(err)
	}
	return strings.Split(strings.TrimSpace(strings.ReplaceAll(string(b), "\r\n", "\n")), "\n")
}

func TestAllowlistIsFrozen(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("recorded with POSIX path rules")
	}
	diffLines(t, goldenLines(t, "allowlist.txt"), allowedNow())
}

// linkSources is one folder and one accepted file of every id that reads transcripts or databases.
var linkSources = []struct{ id, dir, file, other string }{
	{"claude", "~/.claude/projects", "p/a.jsonl", "p/b.jsonl"},
	{"claude", "~/.claude/sessions", "12.json", "13.json"},
	{"omp", "~/.omp/agent/sessions", "p/a.jsonl", "p/b.jsonl"},
	{"omp", "~/.omp/agent", "agent.db", "agent.db-wal"},
	{"omp", "~/.omp/debug", "12.ready", "13.ready"},
	{"codex", "~/.codex/sessions", "2026/a.jsonl", "2026/b.jsonl"},
	{"codex", "~/.codex/archived_sessions", "a.jsonl", "b.jsonl"},
	{"vibe", "~/.vibe/logs/session", "s/meta.json", "s/messages.jsonl"},
	{"agy", "~/.gemini/antigravity/conversations", "a.db", "b.db"},
	{"agy", "~/.gemini/antigravity/brain", "u/a.md", "u/b.md"},
	{"pi", "~/.pi/agent/sessions", "p/a.jsonl", "p/b.jsonl"},
	{"qwen", "~/.qwen/projects", "p/chats/a.jsonl", "p/chats/b.jsonl"},
	{"gemini", "~/.gemini/tmp", "p/chats/a.json", "p/chats/b.json"},
	{"copilot", "~/.copilot/session-state", "s/events.jsonl", "t/events.jsonl"},
	{"droid", "~/.factory/sessions", "p/a.jsonl", "p/b.jsonl"},
	{"amp", "~/.local/share/amp/threads", "T-1.json", "T-2.json"},
	{"opencode", "~/.local/share/opencode", "opencode.db", "opencode-dev.db"},
	{"kilo", "~/.local/share/kilo", "kilo.db", "kilo-dev.db"},
	{"kilo", "~/.config/Code/User/globalStorage/kilocode.kilo-code/tasks", "task1/ui_messages.json", "task1/history_item.json"},
	{"goose", "~/.local/share/goose/sessions", "sessions.db", "sessions.db-wal"},
	{"cline", "~/.cline/data/sessions", "task1/task1.json", "task1/task1.messages.json"},
	{"cline", "~/.config/Cursor/User/globalStorage/saoudrizwan.claude-dev/tasks", "task1/ui_messages.json", "task1/task_metadata.json"},
	{"roo", "~/.config/Code/User/globalStorage/rooveterinaryinc.roo-cline/tasks", "task1/ui_messages.json", "task1/history_item.json"},
	{"claude-account", "~", ".claude.json", ".claude.json.real"},
	{"claude-credentials", "~/.claude", ".credentials.json", ".credentials.json.real"},
	{"codex-auth", "~/.codex", "auth.json", "auth.json.real"},
	{"omp-auth-db", "~/.omp/agent", "agent.db", "agent.db.real"},
}

// linksNow lists what a link at an accepted place may lead to, for every source and shape of link.
func linksNow(t *testing.T) []string {
	var out []string
	for _, s := range linkSources {
		for _, shape := range []string{"plain", "folder-moved", "folder-to-denied-name", "file-to-sibling", "file-to-outside", "file-to-secret", "file-dangling", "file-to-other-adapter", "home-moved"} {
			top, err := filepath.EvalSymlinks(t.TempDir())
			must(t, err)
			h := filepath.Join(top, "home")
			must(t, os.MkdirAll(h, 0o755))
			write := func(p string) string {
				must(t, os.MkdirAll(filepath.Dir(p), 0o755))
				must(t, os.WriteFile(p, []byte("{}\n"), 0o600))
				return p
			}
			link := func(target, p string) {
				must(t, os.MkdirAll(filepath.Dir(p), 0o755))
				if err := os.Symlink(target, p); err != nil {
					t.Skipf("symlinks unavailable: %v", err)
				}
			}
			dir := hostPath(h, s.dir)
			file := filepath.Join(dir, filepath.FromSlash(s.file))
			moved := func(to string) {
				if s.dir == "~" {
					write(filepath.Join(to, filepath.FromSlash(s.file)))
					must(t, os.Remove(h))
				} else {
					write(filepath.Join(to, filepath.FromSlash(s.file)))
				}
				link(to, dir)
			}
			switch shape {
			case "plain":
				write(file)
			case "folder-moved":
				moved(filepath.Join(top, "disk", "data"))
			case "folder-to-denied-name":
				moved(filepath.Join(top, "disk", ".ssh"))
			case "file-to-sibling":
				link(write(filepath.Join(dir, filepath.FromSlash(s.other))), file)
			case "file-to-outside":
				link(write(filepath.Join(top, "disk", filepath.FromSlash(s.file))), file)
			case "file-to-secret":
				link(write(filepath.Join(filepath.Dir(file), "auth-secret.key")), file)
			case "file-dangling":
				link(filepath.Join(top, "gone"), file)
			case "file-to-other-adapter":
				link(write(filepath.Join(h, ".claude", "projects", "zz", "z.jsonl")), file)
			case "home-moved":
				real := filepath.Join(top, "real-home")
				must(t, os.Remove(h))
				must(t, os.MkdirAll(real, 0o755))
				link(real, h)
				write(file)
			}
			line := s.id + "\t" + s.dir + "\t" + shape + "\tdenied"
			if IsAllowedPath(s.id, file, harness.Env{Home: h, Platform: "linux"}) {
				line = strings.TrimSuffix(line, "denied") + "allowed"
			}
			out = append(out, line)
		}
	}
	return out
}

func TestAllowlistLinksAreFrozen(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("recorded with POSIX links")
	}
	diffLines(t, goldenLines(t, "allowlist-links.txt"), linksNow(t))
}
