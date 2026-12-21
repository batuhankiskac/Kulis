package store

import (
	"math"
	"os"
	"syscall"
	"testing"
)

const nowL = 1_700_000_000_000

var cfgL = Config{IdleMs: 90_000, FinishMs: 300_000}

func bp(b bool) *bool { return &b }

func sAge(age float64, in StatusInput) string {
	in.LastActivityAt = nowL - age
	return ComputeStatus(in, nowL, cfgL)
}

func TestLivenessRunningIdleFinished(t *testing.T) {
	for _, c := range []struct {
		age  float64
		want string
	}{{0, "running"}, {10_000, "running"}, {91_000, "idle"}, {200_000, "idle"}, {301_000, "finished"}, {3_600_000, "finished"}} {
		if g := sAge(c.age, StatusInput{}); g != c.want {
			t.Errorf("age %v: %s want %s", c.age, g, c.want)
		}
	}
}

func TestLivenessDefaults(t *testing.T) {
	for _, c := range []struct {
		age  float64
		want string
	}{{10_000, "running"}, {120_000, "idle"}, {400_000, "finished"}} {
		if g := ComputeStatus(StatusInput{LastActivityAt: nowL - c.age}, nowL, Config{}); g != c.want {
			t.Errorf("default age %v: %s", c.age, g)
		}
	}
}

func TestLivenessWaiting(t *testing.T) {
	if g := sAge(30_000, StatusInput{PidAlive: bp(true), RegistryStatus: "waiting"}); g != "waiting" {
		t.Fatal(g)
	}
	r := sAge(120_000, StatusInput{PidAlive: bp(true), LastStopReason: "end_turn"})
	if r != "waiting" && r != "idle" {
		t.Fatal(r)
	}
}

func TestLivenessDeadPid(t *testing.T) {
	q := cfgL.IdleMs + 5_000
	if g := sAge(q, StatusInput{PidAlive: bp(false)}); g != "finished" {
		t.Fatal(g)
	}
	if g := sAge(q, StatusInput{PidAlive: bp(true)}); g == "finished" {
		t.Fatal(g)
	}
	if g := sAge(q, StatusInput{}); g == "finished" {
		t.Fatal(g)
	}
	if g := sAge(1_000, StatusInput{PidAlive: bp(true)}); g != "running" {
		t.Fatal(g)
	}
	if g := sAge(3_600_000, StatusInput{PidAlive: bp(false), RegistryStatus: "busy"}); g != "finished" {
		t.Fatal(g)
	}
}

func TestLivenessMonotonic(t *testing.T) {
	order := map[string]int{"running": 0, "idle": 1, "finished": 2}
	prev := -1
	for age := 0.0; age < 700_000; age += 7_000 {
		s := sAge(age, StatusInput{})
		o, ok := order[s]
		if !ok || o < prev {
			t.Fatalf("age %v: %s", age, s)
		}
		prev = o
	}
}

func TestLivenessCustomCfg(t *testing.T) {
	c := Config{IdleMs: 1000, FinishMs: 2000}
	for _, x := range []struct {
		age  float64
		want string
	}{{500, "running"}, {1500, "idle"}, {2500, "finished"}} {
		if g := ComputeStatus(StatusInput{LastActivityAt: nowL - x.age}, nowL, c); g != x.want {
			t.Errorf("%v: %s", x.age, g)
		}
	}
	// exited without a live pid finishes at once; NaN lastActivityAt reads as 0
	if g := ComputeStatus(StatusInput{LastActivityAt: nowL, Exited: true}, nowL, c); g != "finished" {
		t.Fatal(g)
	}
	if g := ComputeStatus(StatusInput{LastActivityAt: math.NaN()}, nowL, c); g != "finished" {
		t.Fatal(g)
	}
}

func TestPidAlive(t *testing.T) {
	if !PidAlive(os.Getpid()) {
		t.Fatal("own pid")
	}
	if PidAlive(1<<22 + 12345) {
		t.Fatal("absurd pid")
	}
	for _, p := range []int{0, -1} {
		if PidAlive(p) {
			t.Fatal(p)
		}
	}
	if !isUnix() {
		return
	}
	saved := killProbe
	defer func() { killProbe = saved }()
	killProbe = func(int) error { return syscall.Errno(0x1) } // EPERM on linux and darwin
	if !PidAlive(1) {
		t.Fatal("EPERM counts as alive")
	}
	killProbe = func(int) error { return syscall.Errno(0x3) } // ESRCH
	if PidAlive(1) {
		t.Fatal("ESRCH is dead")
	}
}

func TestMergeHints(t *testing.T) {
	alive := func(pid int) bool { return pid == 2 }
	dead := HintEntry{SessionID: "s", Pid: 1, RegistryStatus: "idle", UpdatedAt: 200}
	live := HintEntry{SessionID: "s", Pid: 2, RegistryStatus: "waiting", UpdatedAt: 100}
	for _, list := range [][]HintEntry{{dead, live}, {live, dead}} {
		h := MergeHints(list, alive)["s"]
		if h.PidAlive == nil || !*h.PidAlive || h.RegistryStatus != "waiting" {
			t.Fatalf("%+v", h)
		}
	}
	a := HintEntry{SessionID: "t", Pid: 2, RegistryStatus: "idle", UpdatedAt: 100}
	b := HintEntry{SessionID: "t", Pid: 2, RegistryStatus: "busy", UpdatedAt: 300}
	if g := MergeHints([]HintEntry{b, a}, alive)["t"].RegistryStatus; g != "busy" {
		t.Fatal("newest of equals wins", g)
	}
}
