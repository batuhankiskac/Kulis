// Package desktop opens the Kulis window off macOS: a Chromium-family browser in --app mode (port of the window
// parts of src/desktop.js). The macOS bundle (install-app, KulisWindow.swift) is still built by the Node CLI.
//
// Invariant: the only process started here is a Chromium-family browser, with an argument array, never a shell.
package desktop

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// Platform is runtime.GOOS in Node's names (darwin | linux | win32).
func Platform() string {
	if runtime.GOOS == "windows" {
		return "win32"
	}
	return runtime.GOOS
}

var chromium = map[string][]string{
	"darwin": {"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge", "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser", "/Applications/Chromium.app/Contents/MacOS/Chromium"},
	"linux":  {"/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge", "/usr/bin/brave-browser", "/snap/bin/chromium"},
	"win32":  {`C:\Program Files\Google\Chrome\Application\chrome.exe`, `C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`, `C:\Program Files\Microsoft\Edge\Application\msedge.exe`},
}

// FindChromium returns a browser that can open a chromeless --app window, or "".
func FindChromium() string {
	for _, p := range chromium[Platform()] {
		if st, err := os.Stat(p); err == nil && !st.IsDir() {
			return p
		}
	}
	return ""
}

// OpenBrowserWindow opens url in a chromeless window; true once the browser started (or handed off cleanly).
func OpenBrowserWindow(url string) bool {
	bin := FindChromium()
	if bin == "" {
		return false
	}
	cmd := exec.Command(bin, "--app="+url, "--new-window")
	if err := cmd.Start(); err != nil {
		return false
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	select {
	case err := <-done:
		return err == nil
	case <-time.After(1500 * time.Millisecond):
		return true
	}
}

// WindowProfileDir is where the standalone window keeps its own browser profile.
func WindowProfileDir(home string) string {
	switch Platform() {
	case "win32":
		base := os.Getenv("LOCALAPPDATA")
		if base == "" {
			base = filepath.Join(home, "AppData", "Local")
		}
		return filepath.Join(base, "Kulis", "window")
	case "darwin":
		return filepath.Join(home, "Library", "Application Support", "Kulis", "window")
	}
	base := os.Getenv("XDG_CONFIG_HOME")
	if base == "" {
		base = filepath.Join(home, ".config")
	}
	return filepath.Join(base, "kulis", "window")
}

// WaitProfileFree waits until no browser uses the window profile. A browser that finds the profile open hands its window
// to the running one and exits at once, so the server behind that window must live until the running one is gone.
func WaitProfileFree(home string) {
	for profileInUse(WindowProfileDir(home)) {
		time.Sleep(500 * time.Millisecond)
	}
}

// profileInUse reads the lock Chromium keeps in a profile that is open: a link named "<host>-<pid>", on Windows a file
// that nobody else can open for writing. A lock left by a browser that is gone does not count.
func profileInUse(dir string) bool {
	if Platform() == "win32" {
		f, err := os.OpenFile(filepath.Join(dir, "lockfile"), os.O_WRONLY, 0)
		if err == nil {
			f.Close()
		}
		var n syscall.Errno
		return errors.As(err, &n) && n == 32 // ERROR_SHARING_VIOLATION
	}
	link, err := os.Readlink(filepath.Join(dir, "SingletonLock"))
	if err != nil {
		return false
	}
	pid, err := strconv.Atoi(link[strings.LastIndexByte(link, '-')+1:])
	if err != nil || pid <= 0 {
		return false
	}
	p, err := os.FindProcess(pid)
	return err == nil && p.Signal(syscall.Signal(0)) == nil
}

// AppWindowArgs are the browser flags for the standalone window.
func AppWindowArgs(url, profileDir string) []string {
	return []string{"--app=" + url, "--user-data-dir=" + profileDir, "--no-first-run", "--no-default-browser-check", "--new-window"}
}

// RunAppWindow starts the standalone window and waits for the browser process to exit. opened is false when no
// browser could be started.
func RunAppWindow(url, home string) (opened bool) {
	bin := FindChromium()
	if bin == "" {
		return false
	}
	cmd := exec.Command(bin, AppWindowArgs(url, WindowProfileDir(home))...)
	if err := cmd.Start(); err != nil {
		return false
	}
	_ = cmd.Wait()
	return true
}
