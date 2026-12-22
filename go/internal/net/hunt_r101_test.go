package net

import (
	"io"
	"net/http"
	"strings"
	"testing"
)

// R101-C6: a byte order mark, or one number beyond float64, does not make a document unreadable (JSON.parse after a text
// decoder accepts both).
func TestToleratedJSONBodies(t *testing.T) {
	for _, body := range []string{"\uFEFF" + `{"a":1}`, `{"a":1,"b":1e999}`} {
		d := DoerFunc(func(*http.Request) (*http.Response, error) {
			return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body)), ContentLength: -1}, nil
		})
		r := FetchJSON("https://api.github.com/x", Options{Doer: d})
		if m, _ := r.JSON.(map[string]any); !r.OK || m["a"] != 1.0 {
			t.Errorf("%q: %+v", body, r)
		}
	}
}
