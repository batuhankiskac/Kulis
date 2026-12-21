// Package roo ports src/adapters/roo.js: Roo Code (archived upstream, still installed widely) through the shared
// Cline task parser. Confidence: FROM DOCS. See package cline for the layout; Roo records no model id in its task
// files, history_item.json gives cwd, title and the parent task.
package roo

import (
	"kulis/internal/adapters"
	"kulis/internal/adapters/cline"
)

// ID is the adapter id.
const ID = "roo"

// New returns the Roo Code adapter.
func New() adapters.Adapter {
	return cline.NewTaskAdapter(cline.TaskConfig{ID: ID, Label: "Roo Code", Color: "#22d3ee", Extension: "rooveterinaryinc.roo-cline"})
}
