//go:build darwin

package registry

import "syscall"

func birthOf(st *syscall.Stat_t) float64 {
	b := float64(float64(st.Birthtimespec.Sec)*1e3) + float64(st.Birthtimespec.Nsec)/1e6
	c := float64(float64(st.Ctimespec.Sec)*1e3) + float64(st.Ctimespec.Nsec)/1e6
	if b > 0 && b != c {
		return b
	}
	return 0
}
