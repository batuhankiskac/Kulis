package vault

import (
	"os"
	"syscall"
)

// ctimeNs is the time of the last change of any kind: unlike the mtime, no program can set it back.
func ctimeNs(fi os.FileInfo) int64 {
	if st, ok := fi.Sys().(*syscall.Stat_t); ok {
		return int64(st.Ctim.Sec)*1e9 + int64(st.Ctim.Nsec)
	}
	return 0
}
