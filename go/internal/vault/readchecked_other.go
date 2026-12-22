//go:build !unix

package vault

import (
	"io"
	"os"

	"kulis/internal/safe"
)

func fileID(fi os.FileInfo) (dev, ino uint64, ok bool) { return 0, 0, false }

// readChecked opens p and reads it only if it is a regular file under the cap (no inode pinning on this platform).
func readChecked(p string, want FileInfo, maxBytes int64) ([]byte, error) {
	if fi, err := os.Lstat(p); err != nil || fi.Mode()&os.ModeSymlink != 0 {
		return nil, errNotRegular
	}
	f, err := safe.OpenShared(p)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil || !regular(fi.Mode()) {
		return nil, errNotRegular
	}
	if fi.Size() > maxBytes {
		return nil, errTooLarge
	}
	return io.ReadAll(io.LimitReader(f, maxBytes))
}
