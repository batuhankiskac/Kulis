//go:build unix

package vault

import (
	"os"
	"syscall"
)

func fileID(fi os.FileInfo) (dev, ino uint64, ok bool) {
	if st, isSys := fi.Sys().(*syscall.Stat_t); isSys {
		return uint64(st.Dev), uint64(st.Ino), true
	}
	return 0, 0, false
}
