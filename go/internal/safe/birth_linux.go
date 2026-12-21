//go:build linux

package safe

// golang.org/x/sys is already required by modernc.org/sqlite; it is used here because the standard syscall
// package has no statx(2), the only Linux call that reports a file's birth time (Node's stat().birthtimeMs).
import "golang.org/x/sys/unix"

// BirthtimeMs is stat(p).birthtimeMs (0 when the filesystem does not record it).
func BirthtimeMs(p string) float64 {
	var st unix.Statx_t
	if err := unix.Statx(unix.AT_FDCWD, p, 0, unix.STATX_BTIME, &st); err != nil {
		return 0
	}
	if st.Mask&unix.STATX_BTIME == 0 {
		return 0
	}
	return float64(float64(st.Btime.Sec)*1e3) + float64(st.Btime.Nsec)/1e6
}
