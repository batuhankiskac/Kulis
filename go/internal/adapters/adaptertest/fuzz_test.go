package adaptertest_test

import (
	"encoding/json"
	"fmt"
	"math/rand"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"testing"

	"kulis/internal/adapters/adaptertest"
)

// Record templates per adapter (synthetic; shapes from the JS fixtures and adapter notes).
var templates = map[string][]string{
	"claude": {
		`{"type":"user","uuid":"u1","sessionId":"s1","cwd":"/home/demo/acme-api","gitBranch":"feat/x","timestamp":"2026-01-15T10:00:00.000Z","message":{"role":"user","content":"Add a health endpoint"}}`,
		`{"type":"assistant","uuid":"a1","requestId":"req_1","sessionId":"s1","cwd":"/home/demo/acme-api","timestamp":"2026-01-15T10:00:01.000Z","message":{"id":"msg_1","model":"claude-sonnet-4-5","role":"assistant","stop_reason":null,"content":[{"type":"text","text":"Looking at the router."}],"usage":{"input_tokens":10,"output_tokens":50,"cache_creation_input_tokens":100,"cache_read_input_tokens":200,"cache_creation":{"ephemeral_1h_input_tokens":40}}}}`,
		`{"type":"assistant","uuid":"a2","requestId":"req_1","sessionId":"s1","timestamp":"2026-01-15T10:00:02.500Z","message":{"id":"msg_1","model":"claude-sonnet-4-5","stop_reason":"tool_use","content":[{"type":"tool_use","id":"toolu_1","name":"Edit","input":{"file_path":"src/router.ts","old_string":"a","new_string":"b"}},{"type":"tool_use","id":"toolu_2","name":"Bash","input":{"command":"cd x && omp -p \"fix it\" | tee log","description":"run"}}],"usage":{"input_tokens":10,"output_tokens":42}}}`,
		`{"type":"user","uuid":"r1","sessionId":"s1","timestamp":"2026-01-15T10:00:04Z","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_1","content":"ok"},{"type":"tool_result","tool_use_id":"toolu_2","is_error":true,"content":[{"type":"text","text":"exit 1234567 at 0xdeadbeef00"}]}]}}`,
		`{"type":"assistant","uuid":"a3","sessionId":"s1","timestamp":"2026-01-15T10:00:09Z","message":{"id":"msg_2","model":"claude-opus-4-1","content":[{"type":"tool_use","id":"toolu_3","name":"TodoWrite","input":{"todos":[{"content":"Write tests","status":"in_progress"},{"content":"Ship","status":"pending","id":7}]}},{"type":"tool_use","id":"toolu_4","name":"Task","input":{"run_in_background":true,"prompt":"explore"}},{"type":"tool_use","id":"toolu_5","name":"Workflow","input":{"name":"w"}},{"type":"tool_use","id":"toolu_6","name":"mcp__ccd_turn__update_plan","input":{"done":[1,2],"start":3}}],"usage":{"input_tokens":3,"output_tokens":30}}}`,
		`{"type":"user","uuid":"r2","sessionId":"s1","timestamp":"2026-01-15T10:00:10Z","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_5","content":"started in subagents/workflows/run_42 ok"}]}}`,
		`{"type":"user","uuid":"n1","sessionId":"s1","timestamp":"2026-01-15T10:00:11Z","message":{"role":"user","content":"<task-notification>\n<tool-use-id>toolu_4</tool-use-id>\n<status>completed</status></task-notification>"}}`,
		`{"type":"queue-operation","uuid":"q1","sessionId":"s1","timestamp":"2026-01-15T10:00:12Z","content":"<task-notification><tool-use-id> toolu_9 </tool-use-id></task-notification>"}`,
		`{"type":"progress","uuid":"p1","sessionId":"s1","timestamp":"2026-01-15T10:00:13Z","parentToolUseID":"toolu_2","data":{"type":"bash_progress"}}`,
		`{"type":"progress","uuid":"p2","sessionId":"s1","timestamp":"2026-01-15T10:00:13Z","data":{"type":"hook_progress"}}`,
		`{"type":"summary","summary":"Health endpoint work","leafUuid":"a2"}`,
		`{"type":"ai-title","aiTitle":"A title","sessionId":"s1"}`,
		`{"type":"user","uuid":"m1","isMeta":true,"sessionId":"s1","message":{"content":"meta"}}`,
		`{"type":"user","uuid":"m2","sessionId":"s1","timestamp":"2026-01-15T10:00:20Z","message":{"content":[{"type":"text","text":"<system-reminder>x</system-reminder>"},{"type":"text","text":"real prompt here"}]}}`,
		`{"type":"assistant","uuid":"a9","sessionId":"other","timestamp":"2026-01-15T10:01:00Z","message":{"id":"msg_9","model":"<synthetic>","content":"plain","usage":{"output_tokens":5}}}`,
	},
	"codex": {
		`{"timestamp":"2026-01-15T10:00:00Z","ordinal":0,"type":"session_meta","payload":{"id":"x","cwd":"/home/demo/acme-api","timestamp":"2026-01-15T09:59:00Z","model_provider":"openai","source":{"subagent":{"thread_spawn":{"parent_thread_id":"p-1"}}},"git":{"branch":"main"},"agent_nickname":"scout","agent_path":"/a/b"}}`,
		`{"timestamp":"2026-01-15T10:00:01Z","ordinal":1,"type":"turn_context","payload":{"turn_id":"t1","cwd":"/home/demo/acme-api","model":"gpt-5-codex"}}`,
		`{"timestamp":"2026-01-15T10:00:02Z","ordinal":2,"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"# Files mentioned by the user:\n## a.js: /x/a.js\n## My request for Codex:\nplease fix <image name=[Image #1]></image>"}]}}`,
		`{"timestamp":"2026-01-15T10:00:03Z","ordinal":3,"type":"response_item","payload":{"type":"function_call","name":"shell","call_id":"c1","arguments":"{\"command\":[\"apply_patch\",\"*** Begin Patch\\n*** Update File: src/a.js\\n@@\\n*** End Patch\"]}"}}`,
		`{"timestamp":"2026-01-15T10:00:04Z","ordinal":4,"type":"response_item","payload":{"type":"function_call_output","call_id":"c1","output":"{\"output\":\"nope\",\"metadata\":{\"exit_code\":2}}"}}`,
		`{"timestamp":"2026-01-15T10:00:05Z","ordinal":5,"type":"token_usage_record","payload":{"response_id":"r1","usage":{"input_tokens":120,"cached_input_tokens":20,"output_tokens":30,"cache_write_input_tokens":4}}}`,
		`{"timestamp":"2026-01-15T10:00:06Z","ordinal":6,"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":150},"last_token_usage":{"input_tokens":120,"cached_input_tokens":20,"output_tokens":30}},"rate_limits":{"primary":{"used_percent":42.5,"window_minutes":300,"resets_at":1768478400},"secondary":{"used_percent":120,"window_minutes":10080,"resets_in_seconds":3600},"plan_type":"Plus"}}}`,
		`{"timestamp":"2026-01-15T10:00:07Z","ordinal":7,"type":"event_msg","payload":{"type":"thread_settings_applied","thread_settings":{"model":"gpt-5.1"}}}`,
		`{"timestamp":"2026-01-15T10:00:08Z","ordinal":8,"type":"event_msg","payload":{"type":"task_complete","turn_id":"t1"}}`,
		`{"timestamp":"2026-01-15T10:00:09Z","ordinal":9,"type":"response_item","payload":{"type":"custom_tool_call","name":"apply_patch","call_id":"c2","input":"*** Begin Patch\n*** Add File: lib/b.js\n+x\n*** End Patch"}}`,
		`{"timestamp":"2026-01-15T10:00:10Z","ordinal":10,"type":"response_item","payload":{"type":"custom_tool_call_output","call_id":"c2","output":"command exited with code 3"}}`,
		`{"timestamp":"2026-01-15T10:00:11Z","ordinal":11,"type":"response_item","payload":{"type":"web_search_call"}}`,
		`{"timestamp":"2026-01-15T10:00:12Z","ordinal":12,"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Done, fixed."}]}}`,
		`{"timestamp":"2026-01-15T10:00:13Z","ordinal":13,"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"# AGENTS.md instructions for /x\n\n<INSTRUCTIONS>be nice</INSTRUCTIONS>"}]}}`,
		`{"timestamp":"2026-01-15T10:00:14Z","ordinal":14,"type":"compacted","payload":{"message":"x"}}`,
	},
	"omp": {
		`{"type":"title","v":1,"title":"Demo omp session","source":"auto","updatedAt":"2026-01-15T10:00:00Z"}`,
		`{"type":"session","version":3,"id":"sess-1","timestamp":"2026-01-15T10:00:00Z","cwd":"/home/demo/moon-cafe","parentSession":"parent-1"}`,
		`{"type":"model_change","id":"m1","parentId":null,"timestamp":"2026-01-15T10:00:01Z","model":"nvidia/meta/llama-3.3-70b-instruct"}`,
		`{"type":"message","id":"p1","timestamp":"2026-01-15T10:00:02Z","message":{"role":"user","content":[{"type":"text","text":"Build the menu page"},{"type":"image"}]}}`,
		`{"type":"message","id":"p2","timestamp":"2026-01-15T10:00:04Z","message":{"role":"assistant","provider":"nvidia","model":"meta/llama","stopReason":"toolUse","duration":1800,"ttft":300,"content":[{"type":"text","text":"Reading files"},{"type":"toolCall","id":"tc1","name":"edit","arguments":{"path":"menu.html"}},{"type":"toolCall","id":"tc2","name":"bash","arguments":{"command":"codex exec 'do it' && claude -p hi"}}],"usage":{"input":1000,"output":200,"cacheRead":50,"cacheWrite":0,"reasoningTokens":12,"cost":{"total":0.0123}}}}`,
		`{"type":"message","id":"p3","timestamp":"2026-01-15T10:00:05Z","message":{"role":"toolResult","toolCallId":"tc2","isError":true,"content":[{"type":"text","text":"boom 12345"}]}}`,
		`{"type":"message","id":"p4","timestamp":"2026-01-15T10:00:06Z","message":{"role":"assistant","stopReason":"error","errorStatus":"429","errorMessage":"Rate limited, retry later","model":"glm"}}`,
		`{"type":"model_usage","id":"mu1","timestamp":"2026-01-15T10:00:07Z","purpose":"title","provider":"mistral","model":"tiny-model","usage":{"input":30,"output":8,"cost":0.0004},"duration":900,"stopReason":"stop","errorStatus":503}`,
		`{"type":"title_change","id":"t1","timestamp":"2026-01-15T10:00:08Z","title":"Menu page build"}`,
		`{"type":"custom","id":"c1","customType":"tool_execution_start","timestamp":"2026-01-15T10:00:09Z","data":{"toolCallId":"tc1"}}`,
		`{"type":"custom","id":"c2","customType":"session_exit","timestamp":"2026-01-15T10:00:10Z"}`,
		`{"type":"custom","id":"c3","customType":"session_activation"}`,
		`{"type":"thinking_level_change","id":"x"}`,
		`{"type":"message","id":"p5","message":{"role":"assistant","content":"plain text answer","usage":{"input":"12","output":1e300}}}`,
	},
}

var leaves = []any{"", "x", " spaced\ttext\n", "ünïcödé ✓ 😀", 0, -1, 1.5, 1e300, true, false, nil, []any{}, map[string]any{}, []any{"a", 1, nil},
	map[string]any{"a": 1}, "2026-01-15T10:00:00Z", "2026-01-15 10:00:00", "1768471200", 1768471200, 1768471200000.0, "tool_use", "text",
	"tool_result", "user", "assistant", "error", "toolCall", "Bash", "Edit", "apply_patch", "/home/demo/p/a.js", "rel/b.js", "C:\\w\\c.js",
	strings.Repeat("word ", 60), "<system-reminder>x</system-reminder>", "<command-name>/x</command-name>", "codex exec go", "omp -p x --no-session",
	"\u00a0\u2003 nbsp \u3000", "  ", "0x1F", " 42 ", "1e3", "Infinity", 1e21, 123456789012.5, -0.0, 4294967295.0, "7",
	"<image>", "<task-notification><tool-use-id>t1</tool-use-id>", "---", "TaskCreate", "TaskUpdate", "deleted", "completed",
	map[string]any{"type": "text", "text": "hi"}, map[string]any{"type": "tool_use", "id": "z", "name": "Write", "input": map[string]any{"path": "/a"}},
	[]any{map[string]any{"type": "text", "text": "a"}, map[string]any{"type": "tool_result", "tool_use_id": "q", "is_error": true}},
	map[string]any{"total": 0.5}, map[string]any{"exit_code": 1}, map[string]any{"subagent": map[string]any{"parentThreadId": "pp"}},
	"file:///C:/x/y.js", "C:/proj", "\\\\srv\\share\\f.js", "../up/x.js", "*** Begin Patch\n*** Delete File: z.js\n*** End Patch"}

func mutate(r *rand.Rand, v any, depth int) any {
	switch x := v.(type) {
	case map[string]any:
		keys := make([]string, 0, len(x))
		for k := range x {
			keys = append(keys, k)
		}
		if len(keys) == 0 || r.Intn(6) == 0 {
			return leaves[r.Intn(len(leaves))]
		}
		sortStrings(keys)
		k := keys[r.Intn(len(keys))]
		switch r.Intn(5) {
		case 0:
			delete(x, k)
		case 1:
			x[k] = leaves[r.Intn(len(leaves))]
		default:
			x[k] = mutate(r, x[k], depth+1)
		}
		return x
	case []any:
		if len(x) == 0 || r.Intn(6) == 0 {
			return leaves[r.Intn(len(leaves))]
		}
		i := r.Intn(len(x))
		if r.Intn(4) == 0 {
			return append(x[:i], x[i+1:]...)
		}
		x[i] = mutate(r, x[i], depth+1)
		return x
	}
	return leaves[r.Intn(len(leaves))]
}

func sortStrings(s []string) {
	for i := 1; i < len(s); i++ {
		for j := i; j > 0 && s[j] < s[j-1]; j-- {
			s[j], s[j-1] = s[j-1], s[j]
		}
	}
}

// TestNodeFuzzDiff mutates synthetic records at random and compares the Go adapters with the JS ones.
// Opt-in (needs node): KULIS_NODE_DIFF=1 [KULIS_FUZZ_N=2000] go test -run NodeFuzzDiff.
func TestNodeFuzzDiff(t *testing.T) {
	if os.Getenv("KULIS_NODE_DIFF") == "" {
		t.Skip("set KULIS_NODE_DIFF=1 to fuzz against the Node adapters")
	}
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node not found")
	}
	n := 600
	if s := os.Getenv("KULIS_FUZZ_N"); s != "" {
		n, _ = strconv.Atoi(s)
	}
	seed := int64(42)
	if s := os.Getenv("KULIS_FUZZ_SEED"); s != "" {
		seed, _ = strconv.ParseInt(s, 10, 64)
	}
	r := rand.New(rand.NewSource(seed))
	for _, id := range []string{"claude", "codex", "omp"} {
		var cases []adaptertest.Case
		for i := 0; i < n; i++ {
			var lines []adaptertest.Line
			off := int64(0)
			for _, tpl := range templates[id] {
				var v any
				if err := json.Unmarshal([]byte(tpl), &v); err != nil {
					t.Fatal(err)
				}
				for m := r.Intn(7); m > 0; m-- {
					v = mutate(r, v, 0)
				}
				b, _ := json.Marshal(v)
				s := strings.ReplaceAll(string(b), "1e+300", "1e999")
				lines = append(lines, adaptertest.Line{Line: s, Offset: off})
				off += int64(len(s)) + 1
			}
			ref := adaptertest.Ref{AdapterID: id, Kind: "jsonl", SessionHint: fmt.Sprintf("s%d", i)}
			if i%5 == 1 {
				ref.ParentHint = "parent-x"
			}
			if i%7 == 2 {
				ref.SessionHint = ""
				ref.Path = "/home/demo/x/rollout-1.jsonl"
			}
			ctx := adaptertest.Ctx{Now: 1.77e12, MtimeMs: 1.769e12}
			split := 1 + r.Intn(len(lines))
			cases = append(cases, adaptertest.Case{Name: fmt.Sprintf("%s#%d", id, i), Adapter: id, Ref: ref,
				Batches: []adaptertest.Batch{{Ctx: ctx, Lines: lines[:split]}, {Ctx: ctx, Lines: lines[split:]}}})
		}
		want, err := adaptertest.RunNode(cases)
		if err != nil {
			t.Fatal(err)
		}
		bad := 0
		for i, c := range cases {
			got := adaptertest.RunGo(adapterByID[id], c)
			if d := adaptertest.Diff(want[i], got); d != "" {
				bad++
				if bad <= 4 {
					b, _ := json.Marshal(c.Batches)
					t.Errorf("%s:\n%s\ninput: %.3000s", c.Name, d, b)
				}
			}
		}
		t.Logf("%s: %d fuzz cases, %d differ", id, len(cases), bad)
	}
}
