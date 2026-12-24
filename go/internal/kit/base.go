package kit

import (
	"strings"

	"kulis/internal/adapters"
	"kulis/internal/harness"
	"kulis/internal/safe"
)

// Base is what every adapter embeds: its entry of the harness table as adapter methods, so name, colour, folders and
// allowlist have one source. Detect here only looks for the folders; an adapter that can say more has its own.
type Base struct {
	Spec            harness.Spec
	present, absent string
}

// NewBase returns the Base of the harness id. present and absent are the reasons Detect gives (unused by adapters
// with their own Detect).
func NewBase(id, present, absent string) Base {
	spec, ok := harness.Get(id)
	if !ok {
		spec.ID = id // not in the table: it finds and reads nothing
	}
	return Base{spec, present, absent}
}

func (b Base) ID() string         { return b.Spec.ID }
func (b Base) Label() string      { return b.Spec.Label }
func (b Base) Color() string      { return b.Spec.Color }
func (b Base) Confidence() string { return b.Spec.Confidence }

// Roots are the folders that hold sessions (never nil).
func (b Base) Roots(env harness.Env) []string {
	if env.Home == "" {
		return []string{}
	}
	return append([]string{}, b.Spec.Dirs(env)...)
}

// Root is the first of Roots, "" without a home folder.
func (b Base) Root(env harness.Env) string {
	if r := b.Roots(env); len(r) > 0 {
		return r[0]
	}
	return ""
}

// Detect reports whether one of the folders exists.
func (b Base) Detect(env harness.Env) adapters.Detect {
	for _, r := range b.Roots(env) {
		if safe.DirExists(r) {
			reason := b.present
			if short, _, _ := strings.Cut(b.Spec.Confidence, " ("); short != "verified" { // the details are in Confidence itself
				reason += " [" + short + "]"
			}
			return adapters.Detect{State: "ok", Reason: reason}
		}
	}
	return adapters.Detect{State: "absent", Reason: b.absent}
}
