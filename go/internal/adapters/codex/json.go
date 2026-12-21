package codex

import "encoding/json"

// jsonValid reports whether JSON.parse(s) would succeed.
func jsonValid(b []byte) bool { return json.Valid(b) }
