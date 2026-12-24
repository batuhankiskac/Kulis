package jsx

import "runtime"

// Platform is this system in the names of Node's process.platform: darwin | linux | win32.
func Platform() string {
	if runtime.GOOS == "windows" {
		return "win32"
	}
	return runtime.GOOS
}
