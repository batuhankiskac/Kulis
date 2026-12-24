package sessionfacts

import (
	"encoding/json"
	"math"
	"testing"

	"kulis/internal/insights"
)

func TestDescendantsAndMerge(t *testing.T) {
	tree := map[string][]string{"r": {"a", "b"}, "a": {"c", "r"}, "b": {}, "c": {"a"}}
	get := func(id string) []string { return tree[id] }
	if d := Descendants("r", get, DefaultMaxDescendants); len(d) != 3 || d[0] != "a" || d[1] != "b" || d[2] != "c" {
		t.Fatal(d)
	}
	if d := Descendants("r", get, 2); len(d) != 2 || d[0] != "a" || d[1] != "b" {
		t.Fatal(d)
	}
	if d := Descendants("r", func(string) []string { panic("x") }, 5); d == nil {
		t.Fatal("nil")
	}
	own := insights.FileList{Files: []insights.FileEdit{{Path: "/x", Edits: 2, LastTs: 1}}, Dropped: 1}
	sub := insights.FileList{Files: []insights.FileEdit{{Path: "/x", Edits: 3, LastTs: 5}, {Path: "/y", Edits: 1, LastTs: 2}, {Path: "/z", Edits: 1, LastTs: math.NaN()}}}
	m := MergeFiles(own, []insights.FileList{sub, {}})
	b, _ := json.Marshal(m.Files[:2])
	if string(b) != `[{"path":"/x","edits":5,"sub":3,"lastTs":5},{"path":"/y","edits":1,"sub":1,"lastTs":2}]` || m.Dropped != 1 {
		t.Fatal(string(b), m.Dropped)
	}
	if m.Files[2].Path != "/z" || m.Files[2].LastTs != 0 {
		t.Fatal(m.Files[2])
	}
}
