// Package roo: Roo Code (archived upstream, still installed widely) through the shared
// Cline task parser. Confidence: FROM DOCS. See package cline for the layout; Roo records no model id in its task
// files, history_item.json gives cwd, title and the parent task.
package roo

import (
	"kulis/internal/adapters"
	"kulis/internal/adapters/cline"
)

const ID = "roo"

func New() adapters.Adapter {
	return cline.NewTaskAdapter(ID, "rooveterinaryinc.roo-cline")
}
