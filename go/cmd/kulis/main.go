// Command kulis is the Go build of the Kulis CLI: it parses the command and flags, then runs
// the local server, opens the window, or asks a running server for its status.
//
// Invariants: read-only dashboard; binds 127.0.0.1 only. Exits non-zero on bad flags (2).
package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"os"
	"os/signal"
	"os/user"
	"path/filepath"
	"regexp"
	"runtime"
	"runtime/pprof"
	"strconv"
	"strings"
	"syscall"
	"time"

	"kulis/internal/app"
	"kulis/internal/desktop"
	"kulis/internal/jsx"
)

// defaultPort is where Kulis listens; the macOS app and the packaging script have their own copy.
const defaultPort = 4317

const help = `Kulis - read-only backstage dashboard for AI coding agents

Usage: kulis [command] [options]

Commands:
  (none), app       open Kulis in its own window (macOS app; a chromeless browser window elsewhere)
  serve             run only the local server and print its address
  window            standalone window for the Windows and Linux downloads: start the server, open an app window
                    in its own browser profile, stop when that window closes
  status            ask the running Kulis server what it reports (never starts one)
  uninstall-app     remove ~/Applications/Kulis.app

Options:
  --port <n>        port to listen on (default 4317, 127.0.0.1 only)
  --idle-ms <n>     quiet time before a session counts as idle (default 90000)
  --finish-ms <n>   quiet time before a session counts as finished (default 300000)
  --no-notify       disable native macOS notifications
  --demo            serve synthetic data, touch no agent directories
  --show-paths      show full project paths instead of folder names
  --vault <path>    show this notes folder (Markdown, read-only) in the Brain view
  --json            with status: print one JSON object
  -h, --help        show this help
`

var commands = map[string]bool{"app": true, "serve": true, "window": true, "status": true, "uninstall-app": true}

type opts struct {
	command   string
	flags     []string
	port      *int
	idleMs    *float64
	finishMs  *float64
	noNotify  bool
	demo      bool
	showPaths bool
	json      bool
	vaultPath *string
}

var decimal = regexp.MustCompile(`^\d+(?:\.\d+)?$`)

func fail(msg string) {
	fmt.Fprintln(os.Stderr, msg)
	os.Exit(2)
}

func parse(argv []string) opts {
	o := opts{command: "app"}
	if len(argv) > 0 && commands[argv[0]] {
		o.command = argv[0]
		argv = argv[1:]
	}
	o.flags = append([]string(nil), argv...)
	numArg := func(name, v string, ok bool) float64 {
		if !ok || !decimal.MatchString(v) {
			fail("kulis: " + name + " needs a non-negative number")
		}
		n, err := strconv.ParseFloat(v, 64)
		if err != nil || math.IsInf(n, 0) {
			fail("kulis: " + name + " needs a non-negative number")
		}
		return n
	}
	for i := 0; i < len(argv); i++ {
		flag, inline, hasInline := strings.Cut(argv[i], "=")
		val := func() (string, bool) {
			if hasInline {
				return inline, true
			}
			if i+1 < len(argv) {
				i++
				return argv[i], true
			}
			return "", false
		}
		if hasInline {
			switch flag {
			case "--no-notify", "--demo", "--show-paths", "--json", "-h", "--help":
				fail("kulis: " + flag + " takes no value")
			}
		}
		switch flag {
		case "--port":
			v, ok := val()
			n := numArg(flag, v, ok)
			if n != math.Trunc(n) || n > 65535 {
				fail("kulis: --port needs a whole number from 0 to 65535")
			}
			p := int(n)
			o.port = &p
		case "--idle-ms":
			v, ok := val()
			n := numArg(flag, v, ok)
			o.idleMs = &n
		case "--finish-ms":
			v, ok := val()
			n := numArg(flag, v, ok)
			o.finishMs = &n
		case "--no-notify":
			o.noNotify = true
		case "--demo":
			o.demo = true
		case "--show-paths":
			o.showPaths = true
		case "--json":
			o.json = true
		case "--vault":
			v, ok := val()
			if !ok || v == "" || strings.HasPrefix(v, "--") {
				fail("kulis: --vault needs a folder path")
			}
			o.vaultPath = &v
		case "-h", "--help":
			fmt.Print(help)
			os.Exit(0)
		default:
			fmt.Fprintf(os.Stderr, "kulis: unknown option %s\n\n%s\n", argv[i], help)
			os.Exit(2)
		}
	}
	return o
}

var kindText = map[string]string{"input": "waiting for input", "permission": "waiting for permission", "stalled": "stalled"}

func homeDir() string {
	h, err := os.UserHomeDir()
	if err != nil {
		// No HOME (a system service, cron): the account's own folder, as os.homedir() does. An empty home would read
		// and write relative to the current folder.
		if u, uerr := user.Current(); uerr == nil {
			return u.HomeDir
		}
		return ""
	}
	return h
}

func resolveStatusPort(port *int) int {
	if port != nil {
		if *port < 1 || *port > 65535 {
			fail("kulis: --port needs a whole number from 1 to 65535 for status")
		}
		return *port
	}
	b, err := os.ReadFile(filepath.Join(homeDir(), "Applications", "Kulis.app", "Contents", "Resources", "launch.json"))
	if err == nil {
		var cfg map[string]any
		if json.Unmarshal(b, &cfg) == nil {
			if p, ok := cfg["port"].(float64); ok && p == math.Trunc(p) && p > 0 && p <= 65535 {
				return int(p)
			}
		}
	}
	return defaultPort
}

// getJSON is one bounded loopback GET: (status, body); status 0 = no answer.
func getJSON(port int, path string) (int, any) {
	// A redirect is an answer, never followed: whatever holds the port must not send this request anywhere else.
	c := &http.Client{Timeout: 1500 * time.Millisecond, Transport: &http.Transport{Proxy: nil, DisableKeepAlives: true},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	req, err := http.NewRequest("GET", fmt.Sprintf("http://127.0.0.1:%d%s", port, path), nil)
	if err != nil {
		return 0, nil
	}
	res, err := c.Do(req)
	if err != nil {
		return 0, nil
	}
	defer res.Body.Close()
	b, err := io.ReadAll(io.LimitReader(res.Body, 8<<20+1))
	if err != nil || len(b) > 8<<20 {
		return 0, nil
	}
	var v any
	if json.Unmarshal(b, &v) != nil {
		v = nil
	}
	return res.StatusCode, v
}

func probeStatus(port int) map[string]any {
	st, body := getJSON(port, "/api/summary")
	if m, ok := body.(map[string]any); ok && st == 200 {
		return m
	}
	if st == 404 {
		st2, snap := getJSON(port, "/api/snapshot")
		if m, ok := snap.(map[string]any); ok && st2 == 200 {
			t, _ := m["totals"].(map[string]any)
			n := func(k string) float64 {
				if v, ok := t[k].(float64); ok {
					return v
				}
				return 0
			}
			return map[string]any{"running": n("running"), "waiting": n("waiting"), "attention": []any{}, "today": nil, "limits": []any{}}
		}
	}
	return nil
}

func numOr0(v any) float64 {
	if f, ok := v.(float64); ok && !math.IsNaN(f) && !math.IsInf(f, 0) {
		return f
	}
	return 0
}

func fmtToday(today any) string {
	switch t := today.(type) {
	case nil:
		return "—"
	case float64:
		return fmt.Sprintf("$%.2f", t)
	case map[string]any:
		if usd, ok := t["apiEquivalentUsd"].(float64); ok {
			return fmt.Sprintf("$%.2f", usd)
		}
		return "unpriced"
	}
	return "—"
}

func strOr(vals ...any) string {
	for _, v := range vals {
		if s, ok := v.(string); ok {
			return s
		}
		if v != nil {
			return fmt.Sprint(v)
		}
	}
	return ""
}

func printStatus(port int, s map[string]any) {
	fmt.Printf("Kulis is running at http://127.0.0.1:%d\n", port)
	fmt.Printf("Running: %s · Waiting on you: %s · Today: %s\n", jsx.NumString(numOr0(s["running"])), jsx.NumString(numOr0(s["waiting"])), fmtToday(s["today"]))
	att, _ := s["attention"].([]any)
	for i, x := range att {
		if i >= 12 {
			break
		}
		a, ok := x.(map[string]any)
		if !ok {
			continue
		}
		kind := strOr(a["kind"])
		text, ok := kindText[kind]
		if !ok {
			text = kind
		}
		fmt.Printf("  - %s — %s\n", strOr(a["label"], a["id"], "session"), text)
	}
	lim, _ := s["limits"].([]any)
	for _, x := range lim {
		l, ok := x.(map[string]any)
		if !ok {
			continue
		}
		est := ""
		if b, _ := l["estimated"].(bool); b {
			est = " (est.)"
		}
		fmt.Printf("  - %s: %s%%%s\n", strOr(l["label"], l["id"], "limit"), jsx.NumString(numOr0(l["usedPct"])), est)
	}
}

// addrInUse: 10048 is WSAEADDRINUSE; Go does not map it to syscall.EADDRINUSE on Windows.
func addrInUse(err error) bool {
	var n syscall.Errno
	return errors.Is(err, syscall.EADDRINUSE) || runtime.GOOS == "windows" && errors.As(err, &n) && n == 10048
}

func portTaken(port int) bool {
	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		return true
	}
	ln.Close()
	return false
}

// handleSignals ends the process: at once while Start still runs (nothing new to save, and the saved state, written
// atomically, stays as it was), afterwards through closeApp. A second signal quits without waiting for closeApp, which can
// take seconds (a running token refresh, a slow disk).
func handleSignals(sig <-chan os.Signal, ready <-chan struct{}, closeApp func(), exit func(int)) {
	<-sig
	select {
	case <-ready:
	default:
		exit(0)
		return
	}
	closed := make(chan struct{})
	go func() { closeApp(); close(closed) }()
	select {
	case <-closed:
		exit(0)
	case <-sig:
		exit(130)
	}
}

// lifelineEnv=stdin (set by native/KulisWindow.swift): the process that started us holds the other end of our stdin and
// never writes to it, so its end means that process is gone, also after a crash or a force quit.
const lifelineEnv = "KULIS_LIFELINE"

// followLifeline asks for a normal quit (sig) once in ends, and again after grace in case closing hangs.
func followLifeline(in io.Reader, sig chan<- os.Signal, grace time.Duration) {
	_, _ = io.Copy(io.Discard, in)
	sig <- syscall.SIGTERM
	time.Sleep(grace)
	sig <- syscall.SIGTERM
}

func serve(o *opts, announce bool) (*app.App, int) {
	ao := app.Options{
		Home:      homeDir(),
		Demo:      o.demo,
		Notify:    !o.noNotify,
		ShowPaths: o.showPaths,
		IdleMs:    o.idleMs,
		FinishMs:  o.finishMs,
		VaultPath: o.vaultPath,
		Port:      defaultPort,
		History:   true,
		OnFailure: func(part string) {
			fmt.Fprintf(os.Stderr, "kulis: internal error in %s; the rest goes on\n", part)
		},
	}
	if o.port != nil {
		ao.Port = *o.port
	}
	// Start returns only after the initial scan. A quit during indexing exits at once (quitting Kulis.app must not
	// leave a server working in the background); afterwards it closes the app, which saves the history.
	sig := make(chan os.Signal, 2)
	signal.Notify(sig, os.Interrupt, syscall.SIGTERM)
	if os.Getenv(lifelineEnv) == "stdin" {
		_ = os.Unsetenv(lifelineEnv) // not for the programs we start
		go followLifeline(os.Stdin, sig, 15*time.Second)
	}
	// A reader of our output that goes away must not end the server: with SIGPIPE taken, such a write just fails. (Not
	// ignored: the browser we start would inherit that.)
	signal.Notify(make(chan os.Signal, 1), syscall.SIGPIPE)
	var a *app.App
	ready := make(chan struct{})
	go handleSignals(sig, ready, func() {
		if a != nil {
			a.Close()
		}
	}, os.Exit)
	port := 0
	ao.OnListening = func(p int) {
		port = p
		// native/KulisWindow.swift reads this line to find the port: keep the URL form stable.
		if announce {
			demo := ""
			if o.demo {
				demo = "(demo) "
			}
			fmt.Printf("Kulis %slistening on http://127.0.0.1:%d  - Ctrl+C to quit\n", demo, p)
		}
	}
	var err error
	// KULIS_CPUPROFILE=<file>: profile the start-up (initial scan) for performance work.
	if pf := os.Getenv("KULIS_CPUPROFILE"); pf != "" {
		if f, ferr := os.Create(pf); ferr == nil {
			_ = pprof.StartCPUProfile(f)
			defer func() { pprof.StopCPUProfile(); f.Close() }()
		}
	}
	a, err = app.Start(ao)
	pprof.StopCPUProfile()
	// KULIS_HEAPPROFILE=<file>: write a heap profile once the initial scan is done.
	if hf := os.Getenv("KULIS_HEAPPROFILE"); hf != "" && err == nil {
		if f, ferr := os.Create(hf); ferr == nil {
			runtime.GC()
			_ = pprof.WriteHeapProfile(f)
			f.Close()
		}
	}
	close(ready)
	if err != nil {
		if addrInUse(err) {
			fmt.Fprintf(os.Stderr, "kulis: port %d is already in use (try --port)\n", ao.Port)
		} else {
			fmt.Fprintf(os.Stderr, "kulis: %s\n", err.Error())
		}
		os.Exit(1)
	}
	return a, port
}

func main() {
	o := parse(os.Args[1:])
	switch o.command {
	case "status":
		port := resolveStatusPort(o.port)
		url := fmt.Sprintf("http://127.0.0.1:%d", port)
		s := probeStatus(port)
		if s != nil {
			if o.json {
				b, _ := json.Marshal(map[string]any{"running": true, "port": port, "url": url, "summary": s})
				fmt.Println(string(b))
			} else {
				printStatus(port, s)
			}
			return
		}
		if o.json {
			b, _ := json.Marshal(map[string]any{"running": false, "port": port, "url": url, "error": "not_answering"})
			fmt.Println(string(b))
		} else {
			fmt.Fprintf(os.Stderr, "Kulis is not answering at %s\n", url)
		}
		os.Exit(1)
	case "serve":
		serve(&o, true)
		select {}
	case "window":
		own := o.demo || o.port != nil || o.vaultPath != nil
		var running map[string]any
		if !own {
			running = probeStatus(defaultPort)
		}
		var a *app.App
		url := fmt.Sprintf("http://127.0.0.1:%d", defaultPort)
		if running == nil {
			if o.port == nil && portTaken(defaultPort) {
				zero := 0
				o.port = &zero
			}
			var port int
			a, port = serve(&o, true)
			url = fmt.Sprintf("http://127.0.0.1:%d", port)
		}
		if !desktop.RunAppWindow(url, homeDir()) {
			if a != nil {
				fmt.Fprintf(os.Stderr, "kulis: no Microsoft Edge, Google Chrome, Chromium or Brave found to open the window. Kulis is running at %s - open it in a browser. Ctrl+C to quit\n", url)
				select {}
			}
			fmt.Fprintf(os.Stderr, "kulis: no Microsoft Edge, Google Chrome, Chromium or Brave found. Kulis is already running at %s\n", url)
			os.Exit(3)
		}
		if a != nil {
			desktop.WaitProfileFree(homeDir())
			a.Close()
		}
	case "uninstall-app":
		bundle := filepath.Join(homeDir(), "Applications", "Kulis.app")
		if _, err := os.Stat(bundle); err != nil {
			fmt.Println("Kulis.app is not installed.")
			return
		}
		if err := os.RemoveAll(bundle); err != nil {
			fmt.Fprintf(os.Stderr, "kulis: %s\n", err.Error())
			os.Exit(1)
		}
		fmt.Printf("Removed %s\n", bundle)
	default:
		_, port := serve(&o, false)
		url := fmt.Sprintf("http://127.0.0.1:%d", port)
		if desktop.OpenBrowserWindow(url) {
			fmt.Printf("Kulis is open in its own window (%s). Ctrl+C here stops it.\n", url)
		} else {
			fmt.Printf("Kulis is running at %s  - open it in a browser. Ctrl+C to quit\n", url)
		}
		select {}
	}
}
