//go:build windows

package setupstatus

// executable: Windows has no executable bit (the PATHEXT lookup decides), so this is never consulted there.
func executable(string) error { return nil }
