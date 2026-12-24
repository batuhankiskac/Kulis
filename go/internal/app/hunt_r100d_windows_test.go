package app

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"unsafe"

	"kulis/internal/event"
	"kulis/internal/jsx"
)

// R100-D1, D2, D3, Windows: a hidden project stays hidden in every form an agent may report its folder.
func TestHiddenProjectWindowsForms(t *testing.T) {
	w, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	byPath, byName := filepath.Join(w, "work", "customer alpha"), filepath.Join(w, "work", "secretproj with a long name")
	for _, d := range []string{filepath.Join(byPath, "src"), filepath.Join(byName, ".git"), filepath.Join(byName, "src"), filepath.Join(w, "work", "open")} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	cfg, _ := json.Marshal(map[string]any{"projects": []string{"Secretproj with a long name"}, "paths": []string{strings.ToLower(filepath.ToSlash(byPath))}})
	a := startHidden(t, string(cfg))
	short := func(p string) string {
		in, err := syscall.UTF16PtrFromString(p)
		if err != nil {
			t.Fatal(err)
		}
		buf := make([]uint16, 1024)
		n, _, _ := syscall.NewLazyDLL("kernel32.dll").NewProc("GetShortPathNameW").Call(uintptr(unsafe.Pointer(in)), uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
		if n == 0 || int(n) >= len(buf) {
			return p
		}
		return syscall.UTF16ToString(buf[:n])
	}
	hid := map[string]string{}
	for k, d := range map[string]string{"path": byPath, "name": byName} {
		src := filepath.Join(d, "src")
		hid["hid-plain-"+k] = src
		hid["hid-slash-"+k] = strings.ToUpper(filepath.ToSlash(src))
		hid["hid-drive-"+k] = strings.ToLower(src[:1]) + src[1:]
		hid["hid-long-"+k] = `\\?\` + src
		hid["hid-short-"+k] = short(src)
	}
	if out, err := exec.Command("cmd", "/c", "mklink", "/J", filepath.Join(w, "dev"), filepath.Join(w, "work")).CombinedOutput(); err == nil {
		hid["hid-junction-path"] = filepath.Join(w, "dev", filepath.Base(byPath), "src")
		hid["hid-junction-name"] = filepath.Join(w, "dev", filepath.Base(byName), "src")
	} else {
		t.Logf("no junctions here: %v %s", err, out)
	}
	ev := func(id, cwd string) event.Event {
		return event.Event{Key: id, Harness: "claude", SessionID: id, Ts: jsx.NowMs(), Type: "message", Role: "user", Text: "zzmarker", Cwd: cwd}
	}
	evs := []event.Event{ev("vis", filepath.Join(w, "work", "open"))}
	for id, cwd := range hid {
		evs = append(evs, ev(id, cwd))
	}
	a.ingestLocked(evs)
	a.mu.Lock()
	defer a.mu.Unlock()
	for id, cwd := range hid {
		if a.store.Get(id) != nil {
			t.Errorf("%s is shown (%s)", id, cwd)
		}
	}
	if a.store.Get("vis") == nil {
		t.Error("the other project is hidden too")
	}
}
