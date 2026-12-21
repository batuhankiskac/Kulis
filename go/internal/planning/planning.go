// Package planning is the port of src/core/planning.js: pure limit-aware planning math (PlanWindow,
// MedianSessionUsd) and the limit alert tracker (NewLimitAlerts).
//
// Invariants (see the JS header): PlanWindow and MedianSessionUsd are pure; unknown stays nil, never 0. Numeric
// inputs use NaN (or ±Inf) for JS null/undefined/non-finite, because JS treats every non-finite number as
// "unknown" here (fin()). Outputs use pointers, nil = JS null.
package planning

import (
	"math"
	"sort"
)

// AlertLevels are the usage levels (percent) that fire a limit alert once per window instance.
var AlertLevels = []float64{80, 95}

const (
	maxInstances     = 50
	hour             = 3_600_000.0
	instanceTolMs    = 120_000.0
	staleResetMs     = 15 * 60_000.0
	paceFloorPctPerH = 0.05
)

func r1(x float64) float64 { return JSRound(float64(x*10)) / 10 }
func r2(x float64) float64 { return JSRound(float64(x*100)) / 100 }

// Fin reports whether v is a finite number (JS fin() !== null).
func Fin(v float64) bool { return !math.IsNaN(v) && !math.IsInf(v, 0) }

func ptr(v float64) *float64 { return &v }

// MedianSessionUsd is the median of the finite, non-negative costs; nil for none. nil entries are ignored.
func MedianSessionUsd(costs []*float64) *float64 {
	xs := make([]float64, 0, len(costs))
	for _, c := range costs {
		if c != nil && Fin(*c) && *c >= 0 {
			xs = append(xs, *c)
		}
	}
	return medianOf(xs)
}

// MedianOf is MedianSessionUsd over plain numbers (NaN/Inf/negative entries are ignored).
func MedianOf(costs []float64) *float64 {
	xs := make([]float64, 0, len(costs))
	for _, c := range costs {
		if Fin(c) && c >= 0 {
			xs = append(xs, c)
		}
	}
	return medianOf(xs)
}

func medianOf(xs []float64) *float64 {
	if len(xs) == 0 {
		return nil
	}
	sort.Float64s(xs)
	m := len(xs) >> 1
	if len(xs)%2 == 1 {
		return ptr(xs[m])
	}
	return ptr((xs[m-1] + xs[m]) / 2)
}

// Window is the part of a limit window PlanWindow reads. NaN = unknown.
type Window struct {
	UsedPct  float64
	ResetsAt float64
}

// Sample is one reading of a window instance. ResetsAt NaN = not given (trusted as current).
type Sample struct {
	Ts       float64
	UsedPct  float64
	ResetsAt float64
}

// PlanOptions are planWindow's options. NaN = JS null/undefined.
type PlanOptions struct {
	Samples          []Sample
	UsdPerPct        float64
	MedianSessionUsd float64
	Now              float64
}

// Plan is planWindow's result; nil fields are JS null.
type Plan struct {
	RemainingPct        *float64 `json:"remainingPct"`
	ProjectedFullAt     *float64 `json:"projectedFullAt"`
	ResetsAt            *float64 `json:"resetsAt"`
	ExhaustsBeforeReset *bool    `json:"exhaustsBeforeReset"`
	RemainingUsd        *float64 `json:"remainingUsd"`
	TypicalSessions     *float64 `json:"typicalSessions"`
}

// Map is the JSON view of p (every key present, nil = null).
func (p Plan) Map() map[string]any {
	m := map[string]any{}
	put := func(k string, v *float64) {
		if v == nil {
			m[k] = nil
		} else {
			m[k] = *v
		}
	}
	put("remainingPct", p.RemainingPct)
	put("projectedFullAt", p.ProjectedFullAt)
	put("resetsAt", p.ResetsAt)
	put("remainingUsd", p.RemainingUsd)
	put("typicalSessions", p.TypicalSessions)
	if p.ExhaustsBeforeReset == nil {
		m["exhaustsBeforeReset"] = nil
	} else {
		m["exhaustsBeforeReset"] = *p.ExhaustsBeforeReset
	}
	return m
}

// PlanWindow is planWindow(window, {samples, usdPerPct, medianSessionUsd, now}).
func PlanWindow(w Window, o PlanOptions) Plan {
	var out Plan
	used, usedOK := w.UsedPct, Fin(w.UsedPct)
	resetsAt, resetOK := w.ResetsAt, Fin(w.ResetsAt)
	now, nowOK := o.Now, Fin(o.Now)
	if usedOK {
		out.RemainingPct = ptr(r1(math.Max(0, 100-used)))
	}
	pts := make([]Sample, 0, len(o.Samples))
	for _, s := range o.Samples {
		if !Fin(s.Ts) || !Fin(s.UsedPct) {
			continue
		}
		// only samples of the CURRENT window instance; a sample without resetsAt is trusted
		if resetOK && Fin(s.ResetsAt) && !(math.Abs(s.ResetsAt-resetsAt) < instanceTolMs) {
			continue
		}
		pts = append(pts, s)
	}
	sort.SliceStable(pts, func(i, j int) bool { return pts[i].Ts < pts[j].Ts })
	var fullAt *float64
	enough := len(pts) >= 2 && pts[len(pts)-1].Ts > pts[0].Ts
	if usedOK && nowOK {
		if used >= 100 {
			out.ProjectedFullAt, fullAt = ptr(now), ptr(now)
		} else if enough {
			a, b := pts[0], pts[len(pts)-1]
			pacePerH := float64(float64((b.UsedPct-a.UsedPct)/(b.Ts-a.Ts)) * hour)
			if pacePerH > 0 {
				fullAt = ptr(JSRound(now + float64(((100-used)/pacePerH)*hour)))
			}
			if pacePerH >= paceFloorPctPerH {
				out.ProjectedFullAt = fullAt
			}
		}
	}
	if resetOK && usedOK && !(nowOK && resetsAt <= now) {
		if fullAt != nil {
			v := *fullAt < resetsAt
			out.ExhaustsBeforeReset = &v
		} else if enough {
			v := false
			out.ExhaustsBeforeReset = &v
		}
	}
	if resetOK {
		out.ResetsAt = ptr(resetsAt)
	}
	if out.RemainingPct != nil && Fin(o.UsdPerPct) && o.UsdPerPct > 0 {
		out.RemainingUsd = ptr(r2(float64(*out.RemainingPct * o.UsdPerPct)))
	}
	med := o.MedianSessionUsd
	if out.RemainingUsd != nil && Fin(med) && med > 0 {
		// + 1e-9: decimal dollars divide to just under a whole number.
		out.TypicalSessions = ptr(math.Floor(*out.RemainingUsd/med + 1e-9))
	}
	return out
}
