// Package perf ports src/core/perf.js: per-call token speed, error classification, cache and context-fill
// helpers, and the sparse log-bucket histograms stats.js keeps per model cell. Pure functions.
package perf

import (
	"math"
	"regexp"
	"sort"
	"strconv"
)

const (
	WarnPct = 80
	CritPct = 95

	maxTps           = 2000
	minTps           = 0.1
	maxTtftMs        = 600000
	minPrefillTtftMs = 50
	maxErrChars      = 120
)

// SpeedInput is the subset of a usage record callSpeed reads.
type SpeedInput struct {
	In, Out     int64
	DurationMs  *float64
	TtftMs      *float64
	SpeedBasis  string
	StopReason  string
	ErrorStatus *int
}

// Speed is one call's speed sample.
type Speed struct {
	Tps        float64
	TtftMs     *float64
	PrefillTps *float64
	Basis      string
}

func finite(v float64) bool { return !math.IsNaN(v) && !math.IsInf(v, 0) }

// CallSpeed returns the speed of one call or nil (see perf.js callSpeed).
func CallSpeed(r SpeedInput) *Speed {
	basis := r.SpeedBasis
	if basis != "measured" && basis != "estimated" {
		return nil
	}
	if r.StopReason == "error" || r.ErrorStatus != nil {
		return nil
	}
	out := float64(r.Out)
	if out <= 0 || r.DurationMs == nil || !finite(*r.DurationMs) || *r.DurationMs <= 0 {
		return nil
	}
	dur := *r.DurationMs
	if basis == "estimated" {
		tps := out / (dur / 1000)
		if !(tps >= minTps && tps <= maxTps) {
			return nil
		}
		return &Speed{Tps: tps, Basis: basis}
	}
	if r.TtftMs == nil || !finite(*r.TtftMs) {
		return nil
	}
	ttft := *r.TtftMs
	if ttft < 0 || ttft > maxTtftMs || dur <= ttft {
		return nil
	}
	tps := out / ((dur - ttft) / 1000)
	if !(tps >= minTps && tps <= maxTps) {
		return nil
	}
	s := &Speed{Tps: tps, TtftMs: &ttft, Basis: basis}
	if ttft >= minPrefillTtftMs && r.In > 0 {
		p := float64(r.In) / (ttft / 1000)
		s.PrefillTps = &p
	}
	return s
}

// ErrClass is an error classification.
type ErrClass struct {
	Kind   string
	Status *int
}

var (
	reTimeout    = regexp.MustCompile(`(?i)time(d)?[\s-]?out|etimedout`)
	reOverloaded = regexp.MustCompile(`(?i)overloaded`)
)

// ClassifyError classifies a failed call; nil when it is not an error ('aborted' and normal stops are not).
func ClassifyError(stopReason string, errorStatus *int, errorText string) *ErrClass {
	if errorStatus == nil && stopReason != "error" {
		return nil
	}
	if errorStatus != nil {
		st := *errorStatus
		s := &st
		switch {
		case st == 429:
			return &ErrClass{"rate_limit", s}
		case st >= 520 && st <= 530:
			return &ErrClass{"tunnel", s}
		case st >= 500 && st <= 599:
			return &ErrClass{"server", s}
		case st == 401 || st == 403:
			return &ErrClass{"auth", s}
		case st >= 400 && st <= 499:
			return &ErrClass{"client", s}
		}
		if reTimeout.MatchString(errorText) {
			return &ErrClass{"timeout", s}
		}
		if reOverloaded.MatchString(errorText) {
			return &ErrClass{"overloaded", s}
		}
		return &ErrClass{"other", s}
	}
	if reTimeout.MatchString(errorText) {
		return &ErrClass{"timeout", nil}
	}
	if reOverloaded.MatchString(errorText) {
		return &ErrClass{"overloaded", nil}
	}
	return &ErrClass{"other", nil}
}

// CacheRatio is cacheRead / (in + cacheRead + cacheWrite); nil without prompt tokens.
func CacheRatio(in, cacheRead, cacheWrite float64) *float64 {
	c := func(v float64) float64 {
		if finite(v) && v > 0 {
			return v
		}
		return 0
	}
	d := c(in) + c(cacheRead) + c(cacheWrite)
	if d <= 0 {
		return nil
	}
	r := c(cacheRead) / d
	return &r
}

// Rates are list prices per million tokens (pricing.Pricer.Rates).
type Rates struct {
	InputPerM     *float64
	CacheReadPerM *float64
}

// CacheSavingsUsd is the notional USD saved by cache reads vs the input price; nil when a price is unknown.
func CacheSavingsUsd(cacheRead float64, r *Rates) *float64 {
	if r == nil || r.InputPerM == nil || r.CacheReadPerM == nil || !finite(*r.InputPerM) || !finite(*r.CacheReadPerM) {
		return nil
	}
	cr := 0.0
	if finite(cacheRead) && cacheRead > 0 {
		cr = cacheRead
	}
	v := float64(cr*(*r.InputPerM-*r.CacheReadPerM)) / 1e6
	return &v
}

// ContextFill is {tokens, window, pct, level} as a JSON view.
func ContextFill(tokens float64, window *float64) map[string]any {
	tk := 0.0
	if finite(tokens) && tokens > 0 {
		tk = tokens
	}
	if window == nil || !finite(*window) || *window <= 0 {
		return map[string]any{"tokens": tk, "window": nil, "pct": nil, "level": "unknown"}
	}
	raw := float64(100*tk) / *window
	pct := math.Round(float64(raw*10)) / 10
	level := "ok"
	if raw >= CritPct {
		level = "crit"
	} else if raw >= WarnPct {
		level = "warn"
	}
	return map[string]any{"tokens": tk, "window": *window, "pct": pct, "level": level}
}

// ---------------------------------------------------------------- histograms

const (
	TpsBins  = 24
	TtftBins = 24
)

type rng struct {
	n      int
	lo, hi float64
}

func rangeOf(kind string) rng {
	if kind == "ttft" {
		return rng{TtftBins, minPrefillTtftMs, maxTtftMs}
	}
	return rng{TpsBins, 1, maxTps}
}

// Hist is a sparse {bin: count} histogram (JSON keys are the bin numbers).
type Hist map[int]int64

// HistNew returns an empty histogram.
func HistNew() Hist { return Hist{} }

// BinOf is the bin index for v (clamped to the edge bins; NaN/non-positive land in bin 0).
func BinOf(kind string, v float64) int {
	r := rangeOf(kind)
	if !finite(v) || v <= r.lo {
		return 0
	}
	if v >= r.hi {
		return r.n - 1
	}
	b := int(math.Floor(float64(math.Log(v/r.lo) / math.Log(r.hi/r.lo) * float64(r.n))))
	if b > r.n-1 {
		b = r.n - 1
	}
	return b
}

// HistAddBin adds sign to bin (deleting it at <= 0) and returns bin.
func HistAddBin(h Hist, bin int, sign int64) int {
	next := h[bin] + sign
	if next > 0 {
		h[bin] = next
	} else {
		delete(h, bin)
	}
	return bin
}

// HistAdd adds v's bin.
func HistAdd(h Hist, kind string, v float64, sign int64) int {
	return HistAddBin(h, BinOf(kind, v), sign)
}

// HistQuantile is quantile p in [0,1] with geometric interpolation inside the bin; nil when empty.
func HistQuantile(h Hist, kind string, p float64) *float64 {
	r := rangeOf(kind)
	var bins []int
	for b, c := range h {
		if b >= 0 && b < r.n && c > 0 {
			bins = append(bins, b)
		}
	}
	sort.Ints(bins)
	var total int64
	for _, b := range bins {
		total += h[b]
	}
	if total == 0 {
		return nil
	}
	target := float64(math.Min(math.Max(p, 0), 1) * float64(total))
	ratio := r.hi / r.lo
	acc := 0.0
	for _, b := range bins {
		c := float64(h[b])
		if acc+c >= target {
			frac := math.Min(math.Max((target-acc)/c, 0), 1)
			v := float64(r.lo * math.Pow(ratio, (float64(b)+frac)/float64(r.n)))
			return &v
		}
		acc += c
	}
	v := r.hi
	return &v
}

// HistMerge returns a + b (new map).
func HistMerge(a, b Hist) Hist {
	out := Hist{}
	for k, v := range a {
		out[k] = v
	}
	for k, v := range b {
		out[k] += v
	}
	return out
}

// HistFromJSON validates a persisted {binIndex: positive integer} object (JS histValid) and converts it.
func HistFromJSON(obj any) (Hist, bool) {
	m, ok := obj.(map[string]any)
	if !ok {
		return nil, false
	}
	h := Hist{}
	for k, v := range m {
		n, err := strconv.Atoi(k)
		if err != nil || n < 0 || n >= 64 || strconv.Itoa(n) != k && !allDigits(k) {
			return nil, false
		}
		f, ok := num(v)
		if !ok || f <= 0 || f != math.Trunc(f) {
			return nil, false
		}
		h[n] = int64(f)
	}
	return h, true
}

func allDigits(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

func num(v any) (float64, bool) {
	switch x := v.(type) {
	case float64:
		return x, finite(x)
	case int:
		return float64(x), true
	case int64:
		return float64(x), true
	case interface{ Float64() (float64, error) }:
		f, err := x.Float64()
		return f, err == nil && finite(f)
	}
	return 0, false
}
