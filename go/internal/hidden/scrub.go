package hidden

import (
	"encoding/json"
	"math"
	"strings"

	"kulis/internal/jsx"
)

func finiteNum(v any) (float64, bool) {
	var f float64
	switch x := v.(type) {
	case float64:
		f = x
	case float32:
		f = float64(x)
	case int:
		f = float64(x)
	case int64:
		f = float64(x)
	case int32:
		f = float64(x)
	case uint64:
		f = float64(x)
	default:
		return 0, false
	}
	return f, !math.IsNaN(f) && !math.IsInf(f, 0)
}

// safeClone is a JSON-safe bounded deep copy: non-finite numbers and values deeper than 20 levels become nil,
// Go integer types become float64, other Go values go through a JSON round trip.
func safeClone(v any, depth int) any {
	switch x := v.(type) {
	case nil:
		return nil
	case string, bool:
		return x
	case float64, float32, int, int64, int32, uint64:
		if n, ok := finiteNum(x); ok {
			return n
		}
		return nil
	}
	if depth > 20 {
		return nil
	}
	switch x := v.(type) {
	case map[string]any:
		if x == nil {
			return nil
		}
		out := make(map[string]any, len(x))
		for k, e := range x {
			if k == "__proto__" {
				continue
			}
			out[k] = safeClone(e, depth+1)
		}
		return out
	case []any:
		if x == nil {
			return nil
		}
		out := make([]any, len(x))
		for i, e := range x {
			out[i] = safeClone(e, depth+1)
		}
		return out
	}
	b, err := json.Marshal(v)
	if err != nil {
		return nil
	}
	var g any
	if json.Unmarshal(b, &g) != nil {
		return nil
	}
	return safeClone(g, depth)
}

func cloneObj(v any) map[string]any {
	if m, ok := jsx.Object(safeClone(v, 0)); ok {
		return m
	}
	return map[string]any{}
}

// countBuckets recomputes day-cell calls/tokens from kept bucket rows (numeric, positive fields only).
func countBuckets(rows []any) (calls, tokens float64) {
	for _, r := range rows {
		row := r.([]any)
		if c, ok := finiteNum(row[10]); ok && c > 0 {
			calls += c
		}
		for i := 4; i <= 7; i++ {
			if v, ok := finiteNum(row[i]); ok && v > 0 {
				tokens += v
			}
		}
	}
	return calls, tokens
}

// FilterArchivedStats is filterArchivedStats(stats, filter): a pure scrub of a stats archive
// (stats.ExportArchive / history.json `stats`). It drops bucket rows whose project is hidden, day/harness cells
// that become empty (recomputing calls/tokens from kept buckets), project cells of hidden projects, archived model
// cells for any day where a hidden project had activity, and records naming a hidden project. Everything else is
// kept; the input is never mutated. A nil filter = nothing hidden.
func FilterArchivedStats(stats any, f *Filter) (result map[string]any) {
	defer func() {
		if recover() != nil {
			result = map[string]any{"days": map[string]any{}, "records": map[string]any{}, "models": map[string]any{}, "projects": map[string]any{}}
		}
	}()
	src, ok := jsx.Object(stats)
	if !ok {
		src = map[string]any{}
	}
	// Shallow copy of the top level with cloned values for the sections that are not rebuilt below.
	out := make(map[string]any, len(src))
	for k, v := range src {
		switch k {
		case "__proto__", "days", "projects", "models", "records":
			continue
		}
		out[k] = safeClone(v, 1)
	}
	affected := map[string]bool{}

	daysOut := map[string]any{}
	if days, ok := jsx.Object(src["days"]); ok {
		for day, hv := range days {
			harnesses, ok := jsx.Object(hv)
			if !ok {
				continue
			}
			hsOut := map[string]any{}
			for harness, cv := range harnesses {
				cell, ok := jsx.Object(cv)
				if !ok {
					continue
				}
				cellOut := cloneObj(cell)
				buckets, _ := cell["buckets"].([]any)
				bp, hasBp := cell["bp"].([]any)
				kept := []any{}
				var keptBp []any
				dropped := false
				for i, rv := range buckets {
					row, ok := rv.([]any)
					// Bucket rows are 11 fields (12 in a short-lived older format); malformed rows cannot be
					// attributed to a project, so fail closed and drop them.
					if !ok || len(row) < 11 {
						dropped = true
						continue
					}
					if f.archived(row[3]) {
						dropped = true
						continue
					}
					kept = append(kept, safeClone(row, 1))
					if hasBp && i < len(bp) {
						keptBp = append(keptBp, safeClone(bp[i], 1))
					}
				}
				if dropped {
					affected[day] = true
				}
				cellOut["buckets"] = kept
				if len(buckets) > 0 {
					calls, tokens := countBuckets(kept)
					cellOut["calls"], cellOut["tokens"] = calls, tokens
				}
				if hasBp {
					if len(kept) > 0 && len(keptBp) == len(kept) {
						cellOut["bp"] = keptBp
					} else {
						delete(cellOut, "bp")
					}
				}
				// A cell whose usage buckets were all hidden cannot be kept partially: its day-level session
				// counts aggregate projects too, so fail closed and drop the cell.
				if dropped && len(kept) == 0 {
					continue
				}
				num := func(v any) float64 { n, _ := finiteNum(v); return n }
				if len(kept) == 0 && len(buckets) == 0 && num(cellOut["calls"]) == 0 && num(cellOut["tokens"]) == 0 &&
					num(cell["roots"]) == 0 && num(cell["agents"]) == 0 {
					continue
				}
				hsOut[harness] = cellOut
			}
			if len(hsOut) > 0 {
				daysOut[day] = hsOut
			}
		}
	}
	out["days"] = daysOut

	projectsOut := map[string]any{}
	if projects, ok := jsx.Object(src["projects"]); ok {
		for day, cv := range projects {
			cells, ok := jsx.Object(cv)
			if !ok {
				continue
			}
			cellsOut := map[string]any{}
			for key, v := range cells {
				cell, ok := jsx.Object(v)
				if !ok {
					continue
				}
				fromKey := ""
				if parts := strings.Split(key, "|"); len(parts) > 1 {
					fromKey = parts[1]
				}
				pk := any(fromKey)
				if v, present := cell["pk"]; present && v != nil {
					pk = v
				}
				if f.archived(cell["nm"]) || f.archived(pk) || f.archived(fromKey) {
					affected[day] = true
					continue
				}
				cellsOut[key] = cloneObj(cell)
			}
			if len(cellsOut) > 0 {
				projectsOut[day] = cellsOut
			}
		}
	}
	out["projects"] = projectsOut

	modelsOut := map[string]any{}
	if models, ok := jsx.Object(src["models"]); ok {
		for day, cv := range models {
			cells, ok := jsx.Object(cv)
			if affected[day] || !ok {
				continue
			}
			cellsOut := map[string]any{}
			for key, v := range cells {
				if _, ok := jsx.Object(v); !ok {
					continue
				}
				cellsOut[key] = cloneObj(v)
			}
			if len(cellsOut) > 0 {
				modelsOut[day] = cellsOut
			}
		}
	}
	out["models"] = modelsOut

	recsOut := map[string]any{}
	if recs, ok := jsx.Object(src["records"]); ok {
		for k, v := range recs {
			if k == "streakBest" {
				if n, ok := finiteNum(v); ok {
					recsOut["streakBest"] = n
				}
				continue
			}
			rec, ok := jsx.Object(v)
			if !ok {
				if c := safeClone(v, 1); c != nil {
					recsOut[k] = c
				}
				continue
			}
			if f.archived(rec["project"]) || f.archived(rec["projectKey"]) || f.archived(rec["name"]) {
				continue
			}
			recsOut[k] = cloneObj(rec)
		}
	}
	out["records"] = recsOut
	return out
}

// FilterSessionArchive is filterSessionArchive(list, filter): drops session-archive records (sessionarchive
// ExportState shape) whose project, projectName, projectKey or cwd is hidden; returns copies, never mutates.
func FilterSessionArchive(list any, f *Filter) (out []any) {
	defer func() {
		if recover() != nil {
			out = []any{}
		}
	}()
	out = []any{}
	l, ok := list.([]any)
	if !ok {
		return out
	}
	for _, rv := range l {
		rec, ok := jsx.Object(rv)
		if !ok {
			continue
		}
		cwd, _ := rec["cwd"].(string)
		if f.archived(rec["project"]) || f.archived(rec["projectName"]) || f.archived(rec["projectKey"]) || f.IsHiddenCwd(cwd) {
			continue
		}
		out = append(out, cloneObj(rec))
	}
	return out
}
