package kit

import (
	"runtime"
	"strings"
)

func isPathSep(c byte) bool { return c == '/' || (runtime.GOOS == "windows" && c == '\\') }

// Basename is Node's path.basename(p) on the host: '/' always separates, and '\' does too on Windows.
func Basename(p string) string {
	end := len(p)
	for end > 0 && isPathSep(p[end-1]) {
		end--
	}
	start := end
	for start > 0 && !isPathSep(p[start-1]) {
		start--
	}
	return p[start:end]
}

// BasenameExt is path.basename(p, ext): ext is removed when the name ends with it and is not only ext.
func BasenameExt(p, ext string) string {
	b := Basename(p)
	if ext != "" && b != ext && strings.HasSuffix(b, ext) {
		b = b[:len(b)-len(ext)]
	}
	return b
}
