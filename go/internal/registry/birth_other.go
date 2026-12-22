//go:build !darwin && !windows

package registry

import "syscall"

// birthOf: Linux stat(2) reports no birth time (statx would); 0 = unknown, so only dev:ino identify a database.
func birthOf(*syscall.Stat_t) float64 { return 0 }
