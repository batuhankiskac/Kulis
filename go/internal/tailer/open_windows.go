//go:build windows

package tailer

import "io/fs"

// inodeOf: Windows has no inode in FileInfo; 0 disables the identity check (size and tail checks remain).
func inodeOf(fs.FileInfo) uint64 { return 0 }
