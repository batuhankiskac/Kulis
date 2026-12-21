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

// readChecked opens p without following a final symlink and without blocking (a FIFO swapped in after the check
// must not hang the reader), then reads it only if it is still the regular file the check saw and fits the cap.
func readChecked(p string, want FileInfo, maxBytes int64) ([]byte, error) {
	fd, err := syscall.Open(p, syscall.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	defer syscall.Close(fd)
	var st syscall.Stat_t
	if err := syscall.Fstat(fd, &st); err != nil {
		return nil, err
	}
	if st.Mode&syscall.S_IFMT != syscall.S_IFREG || (want.HasID && (uint64(st.Ino) != want.Ino || uint64(st.Dev) != want.Dev)) {
		return nil, errNotRegular
	}
	if st.Size > maxBytes {
		return nil, errTooLarge
	}
	buf := make([]byte, st.Size)
	off := 0
	for off < len(buf) {
		n, err := syscall.Pread(fd, buf[off:], int64(off))
		if err == syscall.EINTR {
			continue
		}
		if n <= 0 || err != nil {
			break
		}
		off += n
	}
	return buf[:off], nil
}
