//go:build darwin

package safe

import (
	"os"
	"syscall"
)

// BirthtimeMs is the file's birth time (0 when unknown).
func BirthtimeMs(p string) float64 {
	fi, err := os.Stat(p)
	if err != nil {
		return 0
	}
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !ok {
		return 0
	}
	return float64(float64(st.Birthtimespec.Sec)*1e3) + float64(st.Birthtimespec.Nsec)/1e6
}
