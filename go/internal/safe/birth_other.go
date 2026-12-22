//go:build !linux && !darwin && !windows

package safe

// BirthtimeMs is 0 on platforms where Kulis does not read birth times.
func BirthtimeMs(p string) float64 { return 0 }
