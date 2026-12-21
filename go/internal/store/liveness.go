// Package store ports src/core/liveness.js (pure status inference) and src/core/store.js (the in-memory,
// idempotent reducer NormalizedEvents -> Sessions).
//
// liveness MAINTAINER NOTES
//   - ComputeStatus() is PURE: no clock reads, no I/O. Pass `now` explicitly.
//   - Statuses: running | waiting | idle | finished.
//     "running"  = recent activity (or the pid registry says busy).
//     "waiting"  = the agent finished a turn and is waiting for the human
//     (registry says waiting, or fresh activity ended with a terminal stop reason).
//     "idle"     = quiet for >= IdleMs but not yet considered done.
//     "finished" = quiet for >= FinishMs, or the owning process is dead and the file is quiet.
//   - A live pid (PidAlive == true) can never yield "finished": an open CLI is idle, not done.
//   - `Exited` (the harness wrote an exit marker after its last activity) yields "finished" at once.
//   - The 20 s GRACE window before a finish is *reported* lives in Store.Tick(), not here.
//   - PidAlive(pid) only probes existence (signal 0 on unix); EPERM means the process exists.
//   - No side effects, no network, never touches agent directories.
package store

import (
	"math"
	"strings"
)

// Config holds the liveness/store thresholds in ms. A zero (or non-finite) field means "use the default"
// (JS: {...DEFAULT_CFG, ...cfg}; nobody configures a 0 ms threshold).
//
// PermissionMs: quiet time on an unstarted tool call before it is shown as "needs approval".
// PendingHoldMs: a session with an unresolved tool call and no sign of a dead process is not finished before this
// much quiet. StallMs: quiet time of a session that should be working before it is shown (and notified) as stalled.
type Config struct {
	IdleMs        float64
	FinishMs      float64
	GraceMs       float64
	PermissionMs  float64
	StallMs       float64
	SpawnWindowMs float64
	PendingHoldMs float64
}

// DefaultCfg is DEFAULT_CFG.
var DefaultCfg = Config{IdleMs: 90_000, FinishMs: 300_000, GraceMs: 20_000, PermissionMs: 45_000, StallMs: 600_000, SpawnWindowMs: 120_000, PendingHoldMs: 1_800_000}

func pick(v, d float64) float64 {
	if v == 0 || math.IsNaN(v) || math.IsInf(v, 0) {
		return d
	}
	return v
}

// Merged returns DefaultCfg overridden by the set fields of c.
func (c Config) Merged() Config {
	d := DefaultCfg
	return Config{
		IdleMs:        pick(c.IdleMs, d.IdleMs),
		FinishMs:      pick(c.FinishMs, d.FinishMs),
		GraceMs:       pick(c.GraceMs, d.GraceMs),
		PermissionMs:  pick(c.PermissionMs, d.PermissionMs),
		StallMs:       pick(c.StallMs, d.StallMs),
		SpawnWindowMs: pick(c.SpawnWindowMs, d.SpawnWindowMs),
		PendingHoldMs: pick(c.PendingHoldMs, d.PendingHoldMs),
	}
}

// IsTerminalStop: stop reasons that mean "the model ended its turn and now waits for the human".
func IsTerminalStop(r string) bool { return r == "end_turn" || r == "stop" || r == "stop_sequence" }

// StatusInput is computeStatus's input. PidAlive nil = unknown (JS null).
type StatusInput struct {
	PidAlive       *bool
	RegistryStatus string
	LastActivityAt float64
	LastStopReason string
	Exited         bool
}

// ComputeStatus returns running|waiting|idle|finished. Only cfg.IdleMs and cfg.FinishMs are read.
func ComputeStatus(in StatusInput, now float64, cfg Config) string {
	idleMs := pick(cfg.IdleMs, DefaultCfg.IdleMs)
	finishMs := pick(cfg.FinishMs, DefaultCfg.FinishMs)
	reg := strings.ToLower(in.RegistryStatus)
	last := in.LastActivityAt
	if math.IsNaN(last) || math.IsInf(last, 0) {
		last = 0
	}
	age := math.Max(0, now-last)
	alive := in.PidAlive != nil && *in.PidAlive
	dead := in.PidAlive != nil && !*in.PidAlive

	// The harness recorded its own process exit after the last activity: done, whatever the clock says.
	if in.Exited && !alive {
		return "finished"
	}
	if alive {
		if reg == "waiting" {
			return "waiting"
		}
		if reg == "busy" || reg == "running" {
			return "running"
		}
	}
	var status string
	switch {
	case age < idleMs:
		if IsTerminalStop(in.LastStopReason) {
			status = "waiting"
		} else {
			status = "running"
		}
	case age < finishMs:
		status = "idle"
	default:
		status = "finished"
	}
	// Dead process + quiet transcript: do not wait for the full finishMs.
	if dead && age >= idleMs {
		return "finished"
	}
	// Live process is never "finished".
	if alive && status == "finished" {
		return "idle"
	}
	return status
}

// Hint is a per-session liveness hint. PidAlive nil = unknown.
type Hint struct {
	PidAlive       *bool
	RegistryStatus string
}

// HintEntry is one registry entry (registry.liveHints()).
type HintEntry struct {
	SessionID      string
	Pid            int
	RegistryStatus string
	UpdatedAt      float64
}

// MergeHints builds per-session liveness hints from registry entries. One session can have several entries (a
// resumed session, or a stale file left by a crashed CLI next to the live one): a live pid wins over a dead one,
// and among equals the newest UpdatedAt wins, so readdir order never decides whether a session is shown finished.
// alive nil means PidAlive.
func MergeHints(list []HintEntry, alive func(pid int) bool) map[string]Hint {
	if alive == nil {
		alive = PidAlive
	}
	type cand struct {
		h  Hint
		up float64
	}
	rank := func(h Hint) int {
		if h.PidAlive == nil {
			return 1
		}
		if *h.PidAlive {
			return 2
		}
		return 0
	}
	num := func(v float64) float64 {
		if math.IsNaN(v) {
			return 0
		}
		return v
	}
	out := map[string]cand{}
	for _, e := range list {
		if e.SessionID == "" {
			continue
		}
		a := alive(e.Pid)
		c := cand{Hint{PidAlive: &a, RegistryStatus: e.RegistryStatus}, e.UpdatedAt}
		prev, ok := out[e.SessionID]
		if !ok || rank(c.h) > rank(prev.h) || (rank(c.h) == rank(prev.h) && num(c.up) > num(prev.up)) {
			out[e.SessionID] = c
		}
	}
	res := make(map[string]Hint, len(out))
	for k, v := range out {
		res[k] = v.h
	}
	return res
}

// PidAlive is an existence probe for a pid (see pid_unix.go / pid_windows.go).
func PidAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	return pidExists(pid) && !isZombie(pid)
}
