package harness

import (
	"path/filepath"
	"regexp"
	"strings"
)

// All lists the harnesses in display order. The list is the read allowlist: review a change here as a security change.
var All = []Spec{
	{
		ID: "claude", Label: "Claude Code", Color: "#f08a5d", Confidence: "verified",
		Areas: []Area{
			{Dirs: home(".claude", "projects"), Accept: func(rel []string) bool {
				if ext(last(rel)) == ".jsonl" {
					return true
				}
				return len(rel) == 5 && rel[2] == "workflows" && rel[3] == "scripts" && ext(rel[4]) == ".js"
			}},
			{Dirs: home(".claude", "sessions"), Accept: only(`^\d+\.json$`), Flat: true, Aux: true},
		},
		HomeDirs: []string{".claude", ".claude.json"},
		Commands: []string{"claude"},
	},
	{
		ID: "omp", Label: "oh-my-pi", Color: "#7aa2ff", Confidence: "verified",
		Areas: []Area{
			{Dirs: home(".omp", "agent", "sessions"), Accept: jsonl}, // first: the adapter derives ~/.omp/agent from it
			// Watched for new pointers; the pointers themselves are read in omppointers.go.
			{Dirs: home(".omp", "agent", "custom-session-files"), Accept: noFile, Flat: true},
			{Dirs: ompCustomDirs, Accept: func(rel []string) bool { return len(rel) == 1 && OmpSessionName.MatchString(rel[0]) }, Flat: true},
			{Dirs: ompCustomNested, Accept: jsonl},
			{Dirs: home(".omp", "agent"), Accept: only(`^agent\.db(-wal|-shm)?$`), Flat: true, Aux: true},
			{Dirs: home(".omp", "debug"), Accept: only(`^\d{1,10}\.ready$`), Flat: true, Aux: true}, // start markers: {pid, startedAt}
		},
		HomeDirs:     []string{".omp"},
		Tables:       []string{"model_usage"},
		Commands:     []string{"omp"},
		StartMarkers: true,
	},
	{
		ID: "codex", Label: "Codex", Color: "#4fe3b0", Confidence: "verified",
		Areas: []Area{
			{Dirs: home(".codex", "sessions"), Accept: jsonl},
			{Dirs: home(".codex", "archived_sessions"), Accept: jsonl, Aux: true},
		},
		HomeDirs: []string{".codex"},
		Commands: []string{"codex"},
	},
	{
		ID: "vibe", Label: "Mistral Vibe", Color: "#ffd166", Confidence: "verified",
		Areas: []Area{{Dirs: home(".vibe", "logs", "session"), Accept: func(rel []string) bool {
			for _, part := range rel {
				if part == "active" {
					return false
				}
			}
			b := strings.ToLower(last(rel))
			if strings.HasSuffix(b, ".lock.json") || strings.HasPrefix(b, ".") {
				return false
			}
			return ext(b) == ".json" || ext(b) == ".jsonl"
		}}},
		HomeDirs: []string{".vibe"},
		Commands: []string{"vibe"},
	},
	{
		ID: "agy", Label: "Antigravity", Color: "#c58bff", Confidence: "verified (structure); field meaning inferred",
		Areas: []Area{
			{Dirs: home(".gemini", "antigravity", "conversations"), Accept: anyFile},
			{Dirs: home(".gemini", "antigravity", "brain"), Accept: anyFile},
		},
		HomeDirs: []string{".gemini"},
		Tables:   []string{"gen_metadata", "steps"},
		Commands: []string{"agy"},
	},
	{
		ID: "pi", Label: "pi", Color: "#6ee7b7", Confidence: "from docs",
		Areas: []Area{{
			Dirs: func(env Env) []string {
				if v := env.path("PI_CODING_AGENT_SESSION_DIR"); v != "" {
					return []string{v}
				}
				return []string{filepath.Join(env.pathOr("PI_CODING_AGENT_DIR", ".pi", "agent"), "sessions")}
			},
			Accept: func(rel []string) bool { return len(rel) == 2 && strings.HasSuffix(rel[1], ".jsonl") },
		}},
		EnvVars:  []string{"PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR"},
		HomeDirs: []string{".pi"},
		Commands: []string{"pi"},
	},
	{
		ID: "qwen", Label: "Qwen Code", Color: "#a78bfa", Confidence: "from docs",
		Areas: []Area{{
			Dirs: func(env Env) []string {
				b := env.path("QWEN_RUNTIME_DIR")
				if b == "" {
					b = env.pathOr("QWEN_HOME", ".qwen")
				}
				return []string{filepath.Join(b, "projects")}
			},
			Accept: func(rel []string) bool {
				return len(rel) == 3 && rel[1] == "chats" && strings.HasSuffix(rel[2], ".jsonl")
			},
		}},
		EnvVars:  []string{"QWEN_HOME", "QWEN_RUNTIME_DIR"},
		HomeDirs: []string{".qwen"},
		Commands: []string{"qwen"},
	},
	{
		ID: "gemini", Label: "Gemini CLI", Color: "#60a5fa", Confidence: "partly verified (envelope real, token fields from docs)",
		Areas: []Area{{
			Dirs: func(env Env) []string {
				return []string{filepath.Join(env.pathOr("GEMINI_CLI_HOME", ".gemini"), "tmp")}
			},
			Accept: func(rel []string) bool {
				return len(rel) >= 3 && len(rel) <= 4 && rel[1] == "chats" && geminiName.MatchString(last(rel))
			},
		}},
		EnvVars:  []string{"GEMINI_CLI_HOME"},
		HomeDirs: []string{".gemini"},
		Commands: []string{"gemini"},
	},
	{
		ID: "copilot", Label: "Copilot CLI", Color: "#8b949e", Confidence: "from docs",
		Areas: []Area{{
			Dirs: func(env Env) []string {
				return []string{filepath.Join(env.pathOr("COPILOT_HOME", ".copilot"), "session-state")}
			},
			Accept: func(rel []string) bool { return len(rel) == 2 && rel[1] == "events.jsonl" },
		}},
		EnvVars:  []string{"COPILOT_HOME"},
		HomeDirs: []string{".copilot"},
		Commands: []string{"copilot"},
	},
	{
		ID: "droid", Label: "Factory Droid", Color: "#fb923c", Confidence: "from docs",
		Areas: []Area{{
			Dirs: func(env Env) []string {
				return []string{filepath.Join(env.pathOr("FACTORY_DIR", ".factory"), "sessions")}
			},
			Accept: func(rel []string) bool {
				return len(rel) == 2 && (strings.HasSuffix(rel[1], ".jsonl") || droidSettings.MatchString(rel[1]))
			},
		}},
		EnvVars:  []string{"FACTORY_DIR"},
		HomeDirs: []string{".factory"},
		Commands: []string{"droid"},
	},
	{
		ID: "amp", Label: "Amp", Color: "#f472b6", Confidence: "from docs",
		Areas:    []Area{{Dirs: xdgData("amp", "threads"), Accept: only(`(?i)^T-[0-9a-f-]+\.json$`)}},
		HomeDirs: []string{".local/share/amp", ".config/amp"},
		Commands: []string{"amp"},
	},
	{
		ID: "opencode", Label: "OpenCode", Color: "#38bdf8", Confidence: "from docs",
		Areas:    []Area{{Dirs: xdgData("opencode"), Accept: only(dbName("opencode"))}},
		HomeDirs: []string{".local/share/opencode", ".config/opencode"},
		Tables:   []string{"session", "session_v2", "message", "part"},
		Commands: []string{"opencode"},
	},
	{
		ID: "kilo", Label: "Kilo Code", Color: "#facc15", Confidence: "from docs",
		Areas: []Area{{
			Dirs: func(env Env) []string {
				return append([]string{filepath.Join(env.pathOr("XDG_DATA_HOME", ".local", "share"), "kilo")}, vscodeTasks(env, "kilocode.kilo-code")...)
			},
			Accept: func(rel []string) bool {
				return (len(rel) == 1 && kiloDB.MatchString(rel[0])) || isRooTaskFile(rel)
			},
		}},
		HomeDirs: []string{".local/share/kilo", ".config/kilo"},
		Tables:   []string{"session", "session_v2", "message", "part"},
	},
	{
		ID: "goose", Label: "Goose", Color: "#94a3b8", Confidence: "from docs",
		Areas: []Area{{
			Dirs: func(env Env) []string {
				out := xdgData("goose", "sessions")(env)
				if v := env.path("GOOSE_PATH_ROOT"); v != "" {
					out = append(out, filepath.Join(v, "data", "sessions"))
				}
				return out
			},
			Accept: only(`^sessions\.db(-wal|-shm)?$`),
		}},
		EnvVars:  []string{"GOOSE_PATH_ROOT"},
		HomeDirs: []string{".local/share/goose", ".config/goose"},
		Tables:   []string{"sessions", "usage_ledger"},
		Commands: []string{"goose"},
	},
	{
		ID: "cline", Label: "Cline", Color: "#34d399", Confidence: "from docs",
		Areas: []Area{{
			Dirs: func(env Env) []string {
				d := env.path("CLINE_DATA_DIR")
				if d == "" {
					d = filepath.Join(env.pathOr("CLINE_DIR", ".cline"), "data")
				}
				return append(vscodeTasks(env, "saoudrizwan.claude-dev"), filepath.Join(d, "sessions"))
			},
			Accept: func(rel []string) bool {
				return len(rel) == 2 && clineTask.MatchString(rel[0]) && (rel[1] == "ui_messages.json" || rel[1] == "task_metadata.json" || rel[1] == rel[0]+".json" || rel[1] == rel[0]+".messages.json")
			},
		}},
		EnvVars:  []string{"CLINE_DIR", "CLINE_DATA_DIR"},
		HomeDirs: []string{".cline"},
	},
	{
		ID: "roo", Label: "Roo Code", Color: "#22d3ee", Confidence: "from docs",
		Areas: []Area{{
			Dirs:   func(env Env) []string { return vscodeTasks(env, "rooveterinaryinc.roo-cline") },
			Accept: isRooTaskFile,
		}},
		// No folder of its own: it lives in the storage of VS Code.
	},
}

// sharedEnvVars are read by the helpers below, so by several harnesses.
var sharedEnvVars = []string{"XDG_DATA_HOME", "XDG_CONFIG_HOME", "APPDATA"}

var (
	clineTask     = regexp.MustCompile(`^[A-Za-z0-9_-]{4,80}$`)
	geminiName    = regexp.MustCompile(`\.jsonl?$`)
	droidSettings = regexp.MustCompile(`(?i)^[0-9a-f-]{8,}\.settings\.json$`)
	kiloDB        = regexp.MustCompile(dbName("kilo"))
	vscodeApps    = []string{"Code", "Code - Insiders", "VSCodium", "Cursor", "Windsurf"}
)

// dbName is the pattern of an OpenCode-style database (channel builds: <stem>-<channel>.db) and its side files.
func dbName(stem string) string { return `(?i)^` + stem + `(-[a-z0-9]+)?\.db(-wal|-shm)?$` }

func last(rel []string) string { return rel[len(rel)-1] }

// ext is path.extname(name).toLowerCase(): a leading dot starts a name, not an extension (".jsonl" has none).
func ext(name string) string { return strings.ToLower(filepath.Ext(strings.TrimLeft(name, "."))) }

func anyFile([]string) bool   { return true }
func noFile([]string) bool    { return false }
func jsonl(rel []string) bool { return ext(last(rel)) == ".jsonl" }

func only(pattern string) func([]string) bool {
	re := regexp.MustCompile(pattern)
	return func(rel []string) bool { return len(rel) == 1 && re.MatchString(rel[0]) }
}

func isRooTaskFile(rel []string) bool {
	return len(rel) == 2 && (rel[1] == "ui_messages.json" || rel[1] == "history_item.json")
}

func home(parts ...string) func(Env) []string {
	return func(env Env) []string { return []string{filepath.Join(append([]string{env.Home}, parts...)...)} }
}

func xdgData(parts ...string) func(Env) []string {
	return func(env Env) []string {
		return []string{filepath.Join(append([]string{env.pathOr("XDG_DATA_HOME", ".local", "share")}, parts...)...)}
	}
}

func vscodeTasks(env Env, extension string) []string {
	var conf string
	switch env.Platform {
	case "darwin":
		conf = filepath.Join(env.Home, "Library", "Application Support")
	case "win32":
		conf = env.pathOr("APPDATA", "AppData", "Roaming")
	default:
		conf = env.pathOr("XDG_CONFIG_HOME", ".config")
	}
	out := make([]string, 0, len(vscodeApps))
	for _, app := range vscodeApps {
		out = append(out, filepath.Join(conf, app, "User", "globalStorage", extension, "tasks"))
	}
	return out
}
