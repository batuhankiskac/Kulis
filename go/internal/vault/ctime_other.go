//go:build !linux && !darwin

package vault

import "os"

// ctimeNs is 0: this platform reports no change time (an edit that keeps size and mtime goes unnoticed).
func ctimeNs(os.FileInfo) int64 { return 0 }
