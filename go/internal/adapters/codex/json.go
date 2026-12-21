package codex

import "kulis/internal/adapters/jv"

// jsonValid reports whether JSON.parse(s) would succeed.
func jsonValid(b []byte) bool { return jv.Valid(b) }
