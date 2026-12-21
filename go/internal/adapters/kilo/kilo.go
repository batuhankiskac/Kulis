// Package kilo ports src/adapters/kilo.js: Kilo Code. Two generations, one adapter id:
//   - v7+ (OpenCode fork): <XDG_DATA_HOME | ~/.local/share>/kilo/kilo.db, same schema as OpenCode (package opencode).
//   - legacy (<7, Cline/Roo fork): VS Code globalStorage kilocode.kilo-code/tasks/<id>/{ui_messages,history_item}.json
//     parsed with the shared Cline task parser (package cline).
//
// Confidence: FROM DOCS. Never read: <data>/auth.json, kilo.db tables account/credential (not in the table allowlist).
package kilo

import (
	"strings"

	"kulis/internal/adapters"
	"kulis/internal/adapters/cline"
	"kulis/internal/adapters/opencode"
	"kulis/internal/event"
	"kulis/internal/kit"
)

// ID is the adapter id.
const ID = "kilo"

type adapter struct{ *opencode.Adapter }

var (
	_ adapters.Adapter = adapter{}
	_ adapters.SQLite  = adapter{}
)

// New returns the Kilo Code adapter.
func New() adapters.Adapter {
	return adapter{opencode.NewAdapter(opencode.Config{
		ID: ID, Label: "Kilo Code", Color: "#facc15", DBStem: "kilo",
		ExtraDetect: func(env adapters.Env) (adapters.Detect, bool) {
			return kit.DetectRoots(ID, env, kit.DetectOpts{Present: "Kilo legacy task storage present (Cline-style files, parser written from source)", Absent: "no Kilo storage", Confidence: "from docs"}), true
		},
		ExtraDiscover: func(env adapters.Env, opts adapters.DiscoverOpts) []adapters.SourceRef {
			var out []adapters.SourceRef
			for _, r := range cline.DiscoverTasks(ID, env, opts) {
				if strings.HasSuffix(r.Path, ".json") {
					out = append(out, r)
				}
			}
			return out
		},
	})}
}

// Parse reads legacy task files with the shared Cline parser.
func (adapter) Parse(ref adapters.SourceRef, records []adapters.Record, ctx *adapters.ParseCtx) []event.Event {
	return cline.ParseTask(ID, ref, records, ctx)
}
