package main

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"testing"
)

// R98-B3: another program on the port must not make `kulis status` send its request elsewhere.
func TestStatusDoesNotFollowARedirect(t *testing.T) {
	hits := 0
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hits++
		_, _ = w.Write([]byte(`{"running":3}`))
	}))
	defer other.Close()
	holder := httptest.NewServer(http.RedirectHandler(other.URL, http.StatusFound))
	defer holder.Close()
	u, _ := url.Parse(holder.URL)
	port, _ := strconv.Atoi(u.Port())
	if s := probeStatus(port); s != nil || hits != 0 {
		t.Fatalf("status = %v after %d requests to the other server", s, hits)
	}
}
