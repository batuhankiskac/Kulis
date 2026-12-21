package notifier

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf16"
)

// Exec starts one native sender process: argv only (never a shell), extra environment entries ("K=V", appended
// to the current environment so they win), killed after timeout, fire-and-forget. Injectable for tests.
type Exec func(name string, args []string, env []string, timeout time.Duration)

// DefaultExec runs the command in a goroutine with exec.CommandContext (SIGKILL on timeout); errors (a missing
// notify-send, a failing script) are swallowed: no native notification, nothing else.
func DefaultExec(name string, args []string, env []string, timeout time.Duration) {
	go func() {
		defer func() { _ = recover() }()
		ctx, cancel := context.WithTimeout(context.Background(), timeout)
		defer cancel()
		cmd := exec.CommandContext(ctx, name, args...)
		if env != nil {
			cmd.Env = append(os.Environ(), env...)
		}
		hideWindow(cmd)
		_ = cmd.Run()
	}()
}

// OsascriptTimeout kills a hung osascript (a permission prompt, a wedged UI agent).
const OsascriptTimeout = 10 * time.Second

// NativeTimeout kills the other native senders.
const NativeTimeout = 10 * time.Second

// PowershellAUMID is Windows PowerShell's own AppUserModelID: the fallback toast source.
const PowershellAUMID = `{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe`

// KulisAUMID is the AppUserModelID the installer's Start menu shortcut carries.
const KulisAUMID = "Kulis.Kulis"

// ToastScript is the FIXED PowerShell script: title, body and app id arrive only through environment variables.
var ToastScript = strings.Join([]string{
	"$ErrorActionPreference = 'Stop'",
	"[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null",
	"[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null",
	"$title = [Security.SecurityElement]::Escape($env:KULIS_NOTE_TITLE)",
	"$body = [Security.SecurityElement]::Escape($env:KULIS_NOTE_BODY)",
	"$xml = New-Object Windows.Data.Xml.Dom.XmlDocument",
	`$xml.LoadXml('<toast><visual><binding template="ToastText02"><text id="1">' + $title + '</text><text id="2">' + $body + '</text></binding></visual></toast>')`,
	"$toast = New-Object Windows.UI.Notifications.ToastNotification $xml",
	"[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($env:KULIS_NOTE_APPID).Show($toast)",
}, "; ")

// isCtl matches the JS class [\u0000-\u001f\u007f].
func isCtl(r rune) bool { return r <= 0x1f || r == 0x7f }

// stripCtl replaces each run of control characters with one space.
func stripCtl(s string) string {
	var b strings.Builder
	in := false
	for _, r := range s {
		if isCtl(r) {
			if !in {
				b.WriteByte(' ')
			}
			in = true
			continue
		}
		in = false
		b.WriteRune(r)
	}
	return b.String()
}

// EscapeAppleScript makes s safe inside a double-quoted AppleScript literal (single line, no control chars).
func EscapeAppleScript(s string) string {
	s = stripCtl(s)
	s = strings.ReplaceAll(s, `\`, `\\`)
	return strings.ReplaceAll(s, `"`, `\"`)
}

// jsSpace is the JS String.prototype.trim whitespace set.
func jsSpace(r rune) bool {
	switch r {
	case '\t', '\n', '\v', '\f', '\r', ' ', 0xa0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff:
		return true
	}
	return r >= 0x2000 && r <= 0x200a
}

// clip strips control chars, trims, and cuts to max UTF-16 units with an ellipsis (never half a surrogate pair).
func clip(s string, max int) string {
	t := strings.TrimFunc(stripCtl(s), jsSpace)
	u := utf16.Encode([]rune(t))
	if len(u) <= max {
		return t
	}
	end := max - 1
	if c := u[end-1]; c >= 0xd800 && c <= 0xdbff {
		end--
	}
	return string(utf16.Decode(u[:end])) + "…"
}

// OsascriptSend shows a macOS notification through osascript.
func OsascriptSend(title, body string, run Exec) {
	defer func() { _ = recover() }()
	if run == nil {
		run = DefaultExec
	}
	script := `display notification "` + EscapeAppleScript(clip(body, 200)) + `" with title "` + EscapeAppleScript(clip(title, 80)) + `"`
	run("osascript", []string{"-e", script}, nil, OsascriptTimeout)
}

// NotifySendSend shows a Linux notification through notify-send (plain argv).
func NotifySendSend(title, body string, run Exec) {
	defer func() { _ = recover() }()
	if run == nil {
		run = DefaultExec
	}
	run("notify-send", []string{"--app-name=Kulis", clip(title, 80), clip(body, 200)}, nil, NativeTimeout)
}

// WindowsAppID picks the toast AppUserModelID: Kulis.Kulis when the installer's Start menu shortcut exists under
// appData, else the Windows PowerShell one. exists defaults to a stat.
func WindowsAppID(exists func(string) bool, appData string) (id string) {
	defer func() {
		if recover() != nil {
			id = PowershellAUMID
		}
	}()
	if exists == nil {
		exists = func(p string) bool { _, err := os.Stat(p); return err == nil }
	}
	if appData != "" && exists(filepath.Join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Kulis.lnk")) {
		return KulisAUMID
	}
	return PowershellAUMID
}

// PowershellSend shows a Windows toast through the fixed ToastScript; the text travels only in the environment.
// exists and appData are for WindowsAppID (appData "" = the APPDATA environment variable).
func PowershellSend(title, body string, run Exec, exists func(string) bool, appData string) {
	defer func() { _ = recover() }()
	if run == nil {
		run = DefaultExec
	}
	if appData == "" {
		appData = os.Getenv("APPDATA")
	}
	appID := WindowsAppID(exists, appData)
	run("powershell.exe",
		[]string{"-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-Command", ToastScript},
		[]string{"KULIS_NOTE_TITLE=" + clip(title, 80), "KULIS_NOTE_BODY=" + clip(body, 200), "KULIS_NOTE_APPID=" + appID},
		NativeTimeout)
}

// senderFor returns the native sender of a JS platform name, or nil when unsupported.
func senderFor(platform string) func(title, body string) {
	switch platform {
	case "darwin":
		return func(t, b string) { OsascriptSend(t, b, nil) }
	case "linux":
		return func(t, b string) { NotifySendSend(t, b, nil) }
	case "win32":
		return func(t, b string) { PowershellSend(t, b, nil, nil, "") }
	}
	return nil
}
