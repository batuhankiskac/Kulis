package limits

import (
	"encoding/json"
	"math"

	"kulis/internal/jsx"
	"kulis/internal/planning"
)

// ---------------------------------------------------------------- claude

type winCfg struct {
	label    string
	windowMs float64
}

func strOr(v any, def string) string {
	if s, ok := v.(string); ok {
		return s
	}
	return def
}

func (l *Limits) claudeWindowsCfg() map[string]winCfg {
	w := asMap(asMap(l.providers["claude"])["windows"])
	f, s := asMap(w["five_hour"]), asMap(w["seven_day"])
	fw, sw := numOf(f["windowMs"]), numOf(s["windowMs"])
	if !jsx.IsFinite(fw) {
		fw = 5 * hour
	}
	if !jsx.IsFinite(sw) {
		sw = 7 * day
	}
	return map[string]winCfg{
		"five_hour": {label: strOr(f["label"], "5-hour"), windowMs: fw},
		"seven_day": {label: strOr(s["label"], "Weekly"), windowMs: sw},
	}
}

// calibrate takes calibration samples from a reading not seen before (needs the initial scan: ready). See the JS
// note for the coverage checks; the verdict is remembered per fetchedAtMs so a reading is judged once.
func (l *Limits) calibrate(reading *ClaudeReading, tier string) {
	if !l.ready || reading == nil {
		return
	}
	for _, x := range l.claude.calibrated {
		if x == reading.FetchedAtMs {
			return
		}
	}
	if !jsx.IsFinite(l.firstTs("claude")) {
		return // no local data yet: try again later
	}
	l.claude.calibrated = append(l.claude.calibrated, reading.FetchedAtMs)
	if len(l.claude.calibrated) > 50 {
		l.claude.calibrated = l.claude.calibrated[1:]
	}
	cfgW := l.claudeWindowsCfg()
	type cand struct {
		wid string
		v   float64
	}
	var cands []cand
	for _, wid := range []string{"five_hour", "seven_day"} {
		off, ok := reading.Windows[wid]
		if !ok || !truthy(off.ResetsAt) || off.ResetsAt <= reading.FetchedAtMs {
			continue
		}
		start := off.StartedAt
		if !jsx.IsFinite(start) {
			start = off.ResetsAt - cfgW[wid].windowMs
		}
		if start < l.horizon {
			continue // local data does not cover the whole window (scan horizon)
		}
		share := reading.LocalShare
		if !jsx.IsFinite(share) {
			share = 1
		}
		pctLocal := float64(off.Pct * share)
		if pctLocal < minCalPct {
			continue
		}
		local := l.usd("claude", start, reading.FetchedAtMs)
		if local < 0.01 {
			l.claude.rejected = &rejected{at: reading.FetchedAtMs, why: "uncovered"}
			return
		}
		cands = append(cands, cand{wid, local / pctLocal})
	}
	if len(cands) == 2 && cands[0].v != 0 && cands[1].v != 0 && cands[1].v < cands[0].v {
		cands = cands[:1]
		l.claude.rejected = &rejected{at: reading.FetchedAtMs, why: "week-uncovered"}
	}
	for _, c := range cands {
		xs := l.claude.samples[c.wid]
		// One sample per window instance; the latest reading of an instance replaces the earlier one.
		resetsAt := reading.Windows[c.wid].ResetsAt
		for i, x := range xs {
			if truthy(x.resetsAt) && math.Abs(x.resetsAt-resetsAt) <= sameInstanceMs {
				xs = append(xs[:i:i], xs[i+1:]...)
				break
			}
		}
		xs = append(xs, sample{at: reading.FetchedAtMs, usdPerPct: c.v, tier: tier, resetsAt: resetsAt})
		sortSamples(xs)
		if len(xs) > maxSamples {
			xs = append([]sample(nil), xs[len(xs)-maxSamples:]...)
		}
		l.claude.samples[c.wid] = xs
	}
}

func sortSamples(xs []sample) {
	for i := 1; i < len(xs); i++ { // stable insertion sort (tiny slices)
		for j := i; j > 0 && xs[j].at < xs[j-1].at; j-- {
			xs[j], xs[j-1] = xs[j-1], xs[j]
		}
	}
}

func (l *Limits) usdPerPct(wid, tier string) float64 {
	var vs []float64
	for _, x := range l.claude.samples[wid] {
		if tier == "" || x.tier == "" || x.tier == tier {
			vs = append(vs, x.usdPerPct)
		}
	}
	return median(vs)
}

type span struct{ start, reset float64 } // reset NaN = no known cadence

// fiveHourWindow is [start, reset] of the current 5-hour window, or nil when no window is running.
func (l *Limits) fiveHourWindow(at float64, off *ClaudeWindow, W float64) *span {
	if off != nil && truthy(off.ResetsAt) && off.ResetsAt > at && off.ResetsAt-W <= at {
		return &span{off.ResetsAt - W, off.ResetsAt}
	}
	anchor := at - 30*day
	if off != nil && truthy(off.ResetsAt) && off.ResetsAt <= at {
		anchor = off.ResetsAt
	}
	for guard := 0; guard < 400; guard++ {
		t := l.firstAfter("claude", anchor)
		if !jsx.IsFinite(t) || t > at {
			return nil
		}
		start := float64(math.Floor(t/hour) * hour)
		reset := start + W
		if reset > at {
			return &span{start, reset}
		}
		anchor = reset
	}
	return nil
}

func planOf(usedPct, resetsAt float64, samples []planning.Sample, usdPerPct, medianUsd, now float64) map[string]any {
	return planning.PlanWindow(planning.Window{UsedPct: usedPct, ResetsAt: resetsAt}, planning.PlanOptions{Samples: samples, UsdPerPct: usdPerPct, MedianSessionUsd: medianUsd, Now: now}).Map()
}

func planFromCfg(cfg map[string]any, id string) map[string]any {
	if id == "" {
		return nil
	}
	pc := asMap(asMap(cfg["plans"])[id])
	name, ok := pc["name"].(string)
	if pc == nil || !ok {
		return nil
	}
	return map[string]any{"name": name, "monthlyUsd": jsx.NumOrNull(numOf(pc["monthlyUsd"]))}
}

func (l *Limits) claudeProvider(at, medianUsd float64) map[string]any {
	acct := l.syncClaudeAccount()
	if acct != nil {
		l.logClaude(acct.Reading)
	}
	if l.claude.reading != nil {
		l.logClaude(l.claude.reading)
	}
	tier := l.claude.tier
	reading := l.claude.reading
	l.calibrate(reading, tier)
	cfg := asMap(l.providers["claude"])
	plan := planFromCfg(cfg, tier)
	cfgW := l.claudeWindowsCfg()
	hasLocal := jsx.IsFinite(l.firstTs("claude"))
	if reading == nil && !hasLocal && tier == "" {
		return nil
	}

	windows := []any{}
	anyEstimated, anyPct, calibratedAny, suspect := false, false, false, false
	for _, wid := range []string{"five_hour", "seven_day"} {
		W := cfgW[wid].windowMs
		var off *ClaudeWindow
		if reading != nil {
			if w, ok := reading.Windows[wid]; ok {
				off = &w
			}
		}
		var win *span
		if wid == "seven_day" {
			if off != nil && truthy(off.ResetsAt) {
				reset := off.ResetsAt
				if reset <= at {
					reset += float64(math.Ceil((at-reset+1)/W) * W)
				}
				win = &span{reset - W, reset}
			} else {
				win = &span{at - W, nan} // rolling view: no known cadence
			}
		} else {
			win = l.fiveHourWindow(at, off, W)
		}
		rate := l.usdPerPct(wid, tier)
		if truthy(rate) {
			calibratedAny = true
		}
		localUsd := 0.0
		if win != nil {
			localUsd = l.usd("claude", win.start, at)
		}
		usedPct := nan
		estimated := true
		sameWindow := win != nil && off != nil && truthy(off.ResetsAt) && jsx.IsFinite(win.reset) && math.Abs(off.ResetsAt-win.reset) < minMs && reading.FetchedAtMs >= win.start
		if win == nil {
			usedPct = 0 // no 5-hour window running: nothing counted since the last one ended
		} else if sameWindow {
			age := at - reading.FetchedAtMs
			fresh := age <= freshMs
			if reading.Origin == "live" {
				fresh = age < LiveFreshMs
			}
			delta := l.usd("claude", reading.FetchedAtMs, at)
			usedPct = off.Pct
			if truthy(rate) && !fresh {
				usedPct += delta / rate
			}
			estimated = !fresh
		} else if truthy(rate) {
			usedPct = localUsd / rate
		}
		// Far above 100% cannot be real: the calibration does not fit this machine's usage any more.
		rateUsable := truthy(rate)
		if jsx.IsFinite(usedPct) && usedPct > 125 && estimated {
			usedPct = nan
			rateUsable = false
			suspect = true
		}
		if !jsx.IsFinite(usedPct) {
			usedPct = nan
		} else {
			raw := math.Min(100, math.Max(0, usedPct))
			// 99.96 must not round to a "full" 100: only a real 100 reads as full.
			if raw < 100 {
				usedPct = math.Min(99.9, jsx.RoundTo(raw, 10))
			} else {
				usedPct = 100
			}
			anyPct = true
		}
		if estimated {
			anyEstimated = true
		}
		var projection map[string]any
		pctPerHourV := 0.0
		if rateUsable && jsx.IsFinite(usedPct) && win != nil {
			pctPerHour := l.usd("claude", at-hour, at) / rate
			fullAt := nan
			if usedPct >= 100 {
				fullAt = at
			} else if pctPerHour > 0 {
				fullAt = jsx.Round(at + float64(((100-usedPct)/pctPerHour)*hour))
				if jsx.IsFinite(win.reset) && fullAt >= win.reset {
					fullAt = nan
				}
			}
			pctPerHourV = jsx.RoundTo(pctPerHour, 100)
			projection = map[string]any{"pctPerHour": pctPerHourV, "fullAt": jsx.NumOrNull(fullAt)}
		}
		resetsAt := nan
		if win != nil {
			resetsAt = win.reset
		}
		w := map[string]any{"id": wid, "label": cfgW[wid].label, "usedPct": jsx.NumOrNull(usedPct), "estimated": estimated, "resetsAt": jsx.NumOrNull(resetsAt), "windowMs": W, "projection": nil, "localUsd": jsx.RoundTo(localUsd, 1e4)}
		if projection != nil {
			w["projection"] = projection
		}
		ageMs := nan
		if reading != nil {
			ageMs = math.Max(0, at-reading.FetchedAtMs)
		}
		w["source"] = sourceOf(estimated, reading != nil && reading.Origin == "live", ageMs, !sameWindow)
		w["ageMs"] = jsx.NumOrNull(ageMs)
		// Pace samples: official readings of THIS window instance, then the current value; with only one point the
		// last hour of local usage (projection.pctPerHour) stands in for a second one.
		var samples []planning.Sample
		if win != nil && jsx.IsFinite(win.reset) {
			for _, x := range l.claudeLog {
				xw, ok := x.windows[wid]
				if x.ts >= at-planWindowMs && ok && jsx.IsFinite(xw.ResetsAt) && math.Abs(xw.ResetsAt-win.reset) < instanceTolMs {
					samples = append(samples, planning.Sample{Ts: x.ts, UsedPct: xw.Pct, ResetsAt: nan})
				}
			}
			if jsx.IsFinite(usedPct) {
				has := false
				for _, s := range samples {
					if s.Ts >= at {
						has = true
						break
					}
				}
				if !has {
					samples = append(samples, planning.Sample{Ts: at, UsedPct: usedPct, ResetsAt: nan})
				}
			}
			if len(samples) < 2 && projection != nil && pctPerHourV > 0 && jsx.IsFinite(usedPct) {
				samples = []planning.Sample{{Ts: at - hour, UsedPct: usedPct - pctPerHourV, ResetsAt: nan}, {Ts: at, UsedPct: usedPct, ResetsAt: nan}}
			}
		}
		usable := nan
		if rateUsable {
			usable = rate
		}
		w["planning"] = planOf(usedPct, resetsAt, samples, usable, medianUsd, at)
		windows = append(windows, w)
	}
	var source string
	var note any
	var rej *rejected
	if l.claude.rejected != nil && reading != nil && l.claude.rejected.at == reading.FetchedAtMs {
		rej = l.claude.rejected
	}
	var why string
	switch {
	case suspect:
		why = "Calibration does not fit current local usage; waiting for a fresh official reading"
	case rej != nil:
		why = "Not calibrated: the last official reading (" + ageText(at-reading.FetchedAtMs) + " old) counts usage that is not in local transcripts (other machines, cloud sessions or deleted files)"
	case reading != nil:
		why = "Not calibrated yet: needs an official reading whose window the local transcripts cover"
	default:
		why = "No official reading on this machine; showing local usage only"
	}
	if !anyPct || (suspect && !calibratedAny) {
		source = "none"
		if hasLocal {
			source = "local"
		}
		note = why
	} else if !anyEstimated {
		source = "official"
	} else {
		source = "estimate"
		age := "no official reading"
		if reading != nil {
			age = "last official reading " + ageText(at-reading.FetchedAtMs) + " ago"
		}
		tail := ""
		if calibratedAny {
			if suspect {
				tail = ". " + why
			}
		} else {
			tail = ". " + why
		}
		note = "Estimated from local Claude Code usage; " + age + tail
	}
	if tier != "" && plan == nil {
		prefix := ""
		if s, ok := note.(string); ok && s != "" {
			prefix = s + ". "
		}
		note = prefix + `Plan "` + tier + `" has no price in limits.json`
	}
	var asOf any
	if reading != nil {
		asOf = reading.FetchedAtMs
	}
	return map[string]any{
		"id": "claude", "label": strOr(cfg["label"], "Claude"), "plan": jsx.MapOrNull(plan), "source": source, "asOf": asOf, "note": note,
		"windows": windows, "rates": []any{}, "value": l.planValue(plan, "claude", at),
	}
}

func (l *Limits) planValue(plan map[string]any, group string, at float64) any {
	if plan == nil || plan["monthlyUsd"] == nil {
		return nil
	}
	return map[string]any{"apiEquivalentUsd30d": jsx.RoundTo(l.usd(group, at-30*day, at), 100), "planUsd": plan["monthlyUsd"]}
}

// paceProjection is the pace from consecutive official readings inside the current window (Codex and OpenCode Go).
func paceProjection(aTs, aPct, bTs, bPct, reset, at float64) map[string]any {
	hours := (bTs - aTs) / hour
	if !(hours > 0) {
		return nil
	}
	pctPerHour := math.Max(0, (bPct-aPct)/hours)
	fullAt := nan
	if pctPerHour > 0 {
		fullAt = jsx.Round(bTs + float64(((100-bPct)/pctPerHour)*hour))
	}
	if jsx.IsFinite(fullAt) && jsx.IsFinite(reset) && fullAt >= reset {
		fullAt = nan
	}
	// A pace from old readings is not the current pace: dropped when the newest reading is over 30 min old or fullAt is past.
	if at-bTs <= 30*minMs && (!jsx.IsFinite(fullAt) || fullAt > at) {
		return map[string]any{"pctPerHour": jsx.RoundTo(pctPerHour, 100), "fullAt": jsx.NumOrNull(fullAt)}
	}
	return nil
}

func shownPct(u float64) float64 {
	if u < 100 {
		return math.Min(99.9, jsx.RoundTo(u, 10))
	}
	return jsx.RoundTo(u, 10)
}

// ---------------------------------------------------------------- codex

func (l *Limits) codexProvider(at float64, present func(string) bool, medianUsd float64) map[string]any {
	r := l.codex.reading
	cfg := asMap(l.providers["codex"])
	hasLocal := jsx.IsFinite(l.firstTs("codex"))
	if r == nil && !hasLocal && !present("codex") {
		return nil
	}
	var plan map[string]any
	if r != nil && r.planType != nil {
		plan = planFromCfg(cfg, *r.planType)
	}
	windows := []any{}
	if r != nil {
		for _, id := range []string{"primary", "secondary"} {
			w := r.win(id)
			if w == nil {
				continue
			}
			W := float64(w.windowMinutes * minMs)
			reset := w.resetsAt
			usedPct := w.usedPct
			estimated := false
			if jsx.IsFinite(reset) && reset <= at {
				// Rolled over since the last Codex call: nothing was used here since (other machines are invisible).
				reset += float64(math.Ceil((at-reset+1)/W) * W)
				usedPct = 0
				estimated = true
			}
			var projection map[string]any
			var pts []*codexReading
			for _, x := range l.codex.recent {
				xw := x.win(id)
				if x.ts >= at-2*hour && xw != nil && jsx.IsFinite(w.resetsAt) && jsx.IsFinite(xw.resetsAt) && math.Abs(xw.resetsAt-w.resetsAt) < 2*minMs {
					pts = append(pts, x)
				}
			}
			if !estimated && len(pts) >= 2 {
				a, b := pts[0], pts[len(pts)-1]
				projection = paceProjection(a.ts, a.win(id).usedPct, b.ts, b.win(id).usedPct, reset, at)
			}
			from := at - W
			if jsx.IsFinite(reset) {
				from = reset - W
			}
			win := map[string]any{"id": id, "label": windowLabel(w.windowMinutes), "usedPct": shownPct(usedPct), "estimated": estimated, "resetsAt": jsx.NumOrNull(reset), "windowMs": W, "projection": jsx.MapOrNull(projection), "localUsd": jsx.RoundTo(l.usd("codex", from, at), 1e4)}
			ageMs := math.Max(0, at-r.ts)
			win["source"] = sourceOf(estimated, r.origin == "live", ageMs, estimated)
			win["ageMs"] = ageMs
			var samples []planning.Sample
			if !estimated && jsx.IsFinite(w.resetsAt) {
				for _, x := range l.codex.recent {
					xw := x.win(id)
					if x.ts >= at-planWindowMs && xw != nil && jsx.IsFinite(xw.resetsAt) && math.Abs(xw.resetsAt-w.resetsAt) < instanceTolMs {
						samples = append(samples, planning.Sample{Ts: x.ts, UsedPct: xw.usedPct, ResetsAt: nan})
					}
				}
			}
			win["planning"] = planOf(win["usedPct"].(float64), reset, samples, nan, medianUsd, at)
			windows = append(windows, win)
		}
	}
	source := "none"
	var asOf, note any
	switch {
	case r != nil:
		source = "transcript"
		asOf = r.ts
		if r.planType != nil && *r.planType != "" && plan == nil {
			note = `Plan "` + *r.planType + `" has no price in limits.json`
		}
	case hasLocal:
		source = "local"
	}
	if r == nil {
		note = "No rate-limit reading in recent Codex sessions"
	}
	return map[string]any{
		"id": "codex", "label": strOr(cfg["label"], "Codex"), "plan": jsx.MapOrNull(plan), "source": source, "asOf": asOf, "note": note,
		"windows": windows, "rates": []any{}, "value": l.planValue(plan, "codex", at),
	}
}

// ---------------------------------------------------------------- opencode go

func (l *Limits) goProvider(at float64, present func(string) bool) map[string]any {
	r := l.gor.reading
	cfg := asMap(l.providers["opencode-go"])
	hasLocal := jsx.IsFinite(l.firstTs("opencode-go"))
	if r == nil && !hasLocal && !present("opencode-go") {
		return nil
	}
	windows := []any{}
	if r != nil {
		for _, g := range goWindows {
			w, ok := r.windows[g.id]
			if !ok {
				continue
			}
			reset := w.resetsAt
			usedPct := w.pct
			estimated := false
			if jsx.IsFinite(reset) && reset <= at {
				// Rolled over since the reading: nothing official is known about the new instance.
				usedPct = 0
				estimated = true
				switch g.id {
				case "rolling":
					reset = nan // the next 5-hour window starts at first use
				case "weekly":
					reset += float64(math.Ceil((at-reset+1)/g.fixed) * g.fixed)
				default:
					for i := 0; i < 240 && reset <= at; i++ {
						reset = addMonthsUtc(reset, 1)
					}
				}
			}
			W := g.fixed
			if W == 0 {
				if jsx.IsFinite(reset) {
					W = reset - addMonthsUtc(reset, -1)
				} else {
					W = 30 * day
				}
			}
			var pts []*goReading
			if !estimated && jsx.IsFinite(w.resetsAt) {
				for _, x := range l.gor.recent {
					xw, ok := x.windows[g.id]
					if x.ts >= at-planWindowMs && ok && jsx.IsFinite(xw.resetsAt) && math.Abs(xw.resetsAt-w.resetsAt) < instanceTolMs {
						pts = append(pts, x)
					}
				}
			}
			var projection map[string]any
			if len(pts) >= 2 {
				a, b := pts[0], pts[len(pts)-1]
				projection = paceProjection(a.ts, a.windows[g.id].pct, b.ts, b.windows[g.id].pct, reset, at)
			}
			from := at - W
			if jsx.IsFinite(reset) {
				from = reset - W
			}
			shown := shownPct(usedPct)
			win := map[string]any{"id": g.id, "label": g.label, "usedPct": shown, "estimated": estimated, "resetsAt": jsx.NumOrNull(reset), "windowMs": W, "projection": jsx.MapOrNull(projection), "localUsd": jsx.RoundTo(l.usd("opencode-go", from, at), 1e4)}
			ageMs := math.Max(0, at-r.ts)
			win["source"] = sourceOf(estimated, true, ageMs, estimated)
			win["ageMs"] = ageMs
			samples := make([]planning.Sample, 0, len(pts))
			for _, x := range pts {
				samples = append(samples, planning.Sample{Ts: x.ts, UsedPct: x.windows[g.id].pct, ResetsAt: nan})
			}
			win["planning"] = planOf(shown, reset, samples, nan, nan, at)
			windows = append(windows, win)
		}
	}
	source := "none"
	var asOf, note any
	switch {
	case r != nil:
		source = "official"
		asOf = r.ts
	case hasLocal:
		source = "local"
	}
	if r == nil {
		note = "No live OpenCode Go reading yet (it needs the OpenCode Go API key that omp stores)"
	}
	return map[string]any{
		"id": "opencode-go", "label": strOr(cfg["label"], "OpenCode Go"), "plan": nil, "source": source, "asOf": asOf, "note": note,
		"windows": windows, "rates": []any{}, "value": nil,
	}
}

func (l *Limits) rateProviders(at float64) []any {
	out := []any{}
	for _, rc := range l.rates {
		set := map[string]bool{}
		if ps, ok := rc["providers"].([]any); ok {
			for _, p := range ps {
				set[norm(p)] = true
			}
		} else {
			set[norm(rc["id"])] = true
		}
		used := 0
		seen := false
		for _, u := range l.usage {
			if !set[u.provider] {
				continue
			}
			if u.ts > at-30*day {
				seen = true
			}
			if u.ts > at-minMs && u.ts <= at {
				used++
			}
		}
		if !seen {
			continue
		}
		id, _ := rc["id"].(string)
		var note any
		if s, ok := rc["note"].(string); ok {
			note = s
		}
		out = append(out, map[string]any{
			"id": id, "label": strOr(rc["label"], id), "plan": nil, "source": "local", "asOf": at, "note": note,
			"windows": []any{}, "rates": []any{map[string]any{"id": "rpm", "label": "Requests / min", "used": used, "cap": numOf(rc["perMinute"]), "windowMs": minMs}},
			"value": nil,
		})
	}
	return out
}

// Compute is compute(at, {present, medianSessionUsd}): the /api/limits payload {generatedAt, providers}.
// at NaN means now.
func (l *Limits) Compute(at float64, o ComputeOptions) map[string]any {
	l.mu.Lock()
	defer l.mu.Unlock()
	if !jsx.IsFinite(at) {
		at = l.now()
	}
	present := o.Present
	if present == nil {
		present = func(string) bool { return false }
	}
	med := func(k string) float64 {
		if v, ok := o.MedianSessionUsd[k]; ok && jsx.IsFinite(v) {
			return v
		}
		return nan
	}
	providers := []any{}
	guard := func(f func() map[string]any) {
		defer func() { _ = recover() }() // a broken reading must not take the payload down
		if p := f(); p != nil {
			providers = append(providers, p)
		}
	}
	guard(func() map[string]any { return l.claudeProvider(at, med("claude")) })
	guard(func() map[string]any { return l.codexProvider(at, present, med("codex")) })
	guard(func() map[string]any { return l.goProvider(at, present) })
	for _, id := range l.providerIDs {
		if id == "claude" || id == "codex" || id == "opencode-go" || !present(id) {
			continue
		}
		p := asMap(l.providers[id])
		note := "no local limit data"
		if s, ok := p["note"].(string); ok {
			note = s
		}
		providers = append(providers, map[string]any{"id": id, "label": strOr(p["label"], id), "plan": nil, "source": "none", "asOf": nil, "note": note, "windows": []any{}, "rates": []any{}, "value": nil})
	}
	func() {
		defer func() { _ = recover() }()
		providers = append(providers, l.rateProviders(at)...)
	}()
	return map[string]any{"generatedAt": at, "providers": providers}
}

// ExportState is exportState(): the persistable state (numbers, plan ids, timestamps only), in the shape of
// history.json's `limits` section.
func (l *Limits) ExportState() map[string]any {
	l.mu.Lock()
	defer l.mu.Unlock()
	samples := map[string]any{}
	for _, w := range []string{"five_hour", "seven_day"} {
		xs := []any{}
		for _, s := range l.claude.samples[w] {
			m := map[string]any{"at": s.at, "usdPerPct": s.usdPerPct, "tier": nil}
			if s.tier != "" {
				m["tier"] = s.tier
			}
			if jsx.IsFinite(s.resetsAt) {
				m["resetsAt"] = s.resetsAt
			}
			xs = append(xs, m)
		}
		samples[w] = xs
	}
	var tier, rej any
	if l.claude.tier != "" {
		tier = l.claude.tier
	}
	if l.claude.rejected != nil {
		rej = map[string]any{"at": l.claude.rejected.at, "why": l.claude.rejected.why}
	}
	cal := append([]float64{}, l.claude.calibrated...)
	var codex, gor any
	if r := l.codex.reading; r != nil {
		w := func(x *codexWin) any {
			if x == nil {
				return nil
			}
			return map[string]any{"usedPct": x.usedPct, "windowMinutes": x.windowMinutes, "resetsAt": jsx.NumOrNull(x.resetsAt)}
		}
		m := map[string]any{"ts": r.ts, "planType": nil, "primary": w(r.primary), "secondary": w(r.secondary)}
		if r.planType != nil {
			m["planType"] = *r.planType
		}
		if r.origin != "" {
			m["origin"] = r.origin
		}
		codex = m
	}
	if r := l.gor.reading; r != nil {
		ws := map[string]any{}
		for k, w := range r.windows {
			ws[k] = map[string]any{"pct": w.pct, "resetsAt": jsx.NumOrNull(w.resetsAt)}
		}
		gor = map[string]any{"ts": r.ts, "windows": ws}
	}
	var reading any
	if l.claude.reading != nil {
		reading = l.claude.reading.Map()
	}
	return map[string]any{
		"claude":     map[string]any{"samples": samples, "reading": reading, "tier": tier, "calibrated": cal, "rejected": rej},
		"codex":      map[string]any{"reading": codex},
		"opencodeGo": map[string]any{"reading": gor},
	}
}

// ---------------------------------------------------------------- payload helpers

// SummarizeLimits is summarizeLimits(payload): one entry per window with a percentage, for /api/summary.
func SummarizeLimits(payload any) []any {
	out := []any{}
	for _, pv := range listOf(asMap(generic(payload))["providers"]) {
		p := asMap(pv)
		if p == nil {
			continue
		}
		for _, wv := range listOf(p["windows"]) {
			w := asMap(wv)
			if w == nil || w["usedPct"] == nil {
				continue
			}
			item := map[string]any{
				"id": p["id"], "label": strOr(p["label"], "") + " · " + strOr(w["label"], ""), "window": w["id"],
				"usedPct": w["usedPct"], "resetsAt": w["resetsAt"], "estimated": w["estimated"] == true,
			}
			if s, ok := w["source"].(string); ok {
				item["source"] = s
			}
			out = append(out, item)
		}
	}
	return out
}

func listOf(v any) []any {
	switch x := v.(type) {
	case []any:
		return x
	case []map[string]any:
		out := make([]any, len(x))
		for i, m := range x {
			out[i] = m
		}
		return out
	}
	return nil
}

// generic returns v when it is already a generic map, else its JSON round trip.
func generic(v any) any {
	if m, ok := v.(map[string]any); ok {
		return m
	}
	b, err := json.Marshal(v)
	if err != nil {
		return nil
	}
	var out any
	_ = json.Unmarshal(b, &out)
	return out
}

const coarseMs = 15 * minMs

// LimitsChangeKey is limitsChangeKey(payload): a stable string key for "emit only when changed" checks. Drops
// ageMs/generatedAt and buckets projectedFullAt/fullAt to 15 min, so an idle state yields an identical key.
func LimitsChangeKey(payload any) string {
	b, err := json.Marshal(payload)
	if err != nil {
		return ""
	}
	var v any
	if json.Unmarshal(b, &v) != nil {
		return ""
	}
	var walk func(any) any
	walk = func(x any) any {
		switch t := x.(type) {
		case map[string]any:
			out := make(map[string]any, len(t))
			for k, val := range t {
				switch k {
				case "ageMs", "generatedAt":
					continue
				case "projectedFullAt", "fullAt":
					if f, ok := val.(float64); ok {
						out[k] = jsx.Round(f / coarseMs)
						continue
					}
				}
				out[k] = walk(val)
			}
			return out
		case []any:
			out := make([]any, len(t))
			for i, e := range t {
				out[i] = walk(e)
			}
			return out
		}
		return x
	}
	kb, err := json.Marshal(walk(v))
	if err != nil {
		return ""
	}
	return string(kb)
}
