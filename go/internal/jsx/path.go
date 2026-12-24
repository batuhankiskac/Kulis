package jsx

import (
	"path/filepath"
	"runtime"
)

// IsAbs is Node's path.isAbsolute for the host: on Windows a rooted path without a drive ("/x", "\x") counts as
// absolute too, which filepath.IsAbs does not accept.
func IsAbs(p string) bool {
	if filepath.IsAbs(p) {
		return true
	}
	return runtime.GOOS == "windows" && p != "" && (p[0] == '/' || p[0] == '\\')
}
