//go:build !unix

package vault

import "os"

func fileID(fi os.FileInfo) (dev, ino uint64, ok bool) { return 0, 0, false }
