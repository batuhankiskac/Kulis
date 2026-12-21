package vault

// Port of src/core/vault-routes.js: raw GET handlers for /api/vault, /api/vault/index, /api/vault/note,
// /api/vault/file, /api/vault/search and /api/vault/sessions.
//
// These responses bypass the API redactor on purpose (it clips every string, which would truncate note bodies).
// In exchange: responses carry only vault-relative paths and the vault folder's basename, errors are generic
// codes ({error}) without paths or note text, nothing is logged, and nothing here reaches history, the
// notifier, the snapshot or SSE payloads. Every response has Cache-Control: no-store and X-Content-Type-Options:
// nosniff; images use a fixed allowlisted content type plus Content-Security-Policy: default-src 'none'.

import (
	"bytes"
	"encoding/json"
	"math"
	"net/url"

	"kulis/internal/server"
)

// RouteOptions configure Routes.
type RouteOptions struct {
	// Reason is reported by /api/vault when no vault is configured ("none" when empty).
	Reason string
	// Writers maps the absolute spellings of a note to already-redacted session rows ({id, harness, title,
	// project, ts, n}); nil means no rows. Absolute paths never leave the server.
	Writers func(abs []string) []any
}

var routeStatus = map[string]int{"bad_path": 400, "not_found": 404, "too_large": 413}

func baseHeaders() map[string]string {
	return map[string]string{"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"}
}

func marshalJS(v any) []byte {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false) // JSON.stringify does not escape <, > and &
	if err := enc.Encode(v); err != nil {
		return nil
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n"))
}

func jsonResponse(status int, v any) *server.RawResponse {
	body := marshalJS(v)
	if body == nil {
		status, body = 500, []byte(`{"error":"error"}`)
	}
	h := baseHeaders()
	h["Content-Type"] = "application/json; charset=utf-8"
	return &server.RawResponse{Status: status, Headers: h, Body: body}
}

func fail(code string) *server.RawResponse {
	st, ok := routeStatus[code]
	if !ok {
		st = 404
	}
	return jsonResponse(st, map[string]any{"error": code})
}

type rawRoute = func(q url.Values) (*server.RawResponse, error)

// guarded maps vault errors to their status and anything else (an error or a panic) to 500 {error:'error'}.
func guarded(fn func(q url.Values) (*server.RawResponse, error)) rawRoute {
	return func(q url.Values) (res *server.RawResponse, err error) {
		defer func() {
			if recover() != nil {
				res, err = jsonResponse(500, map[string]any{"error": "error"}), nil
			}
		}()
		r, e := fn(q)
		if e != nil {
			if code := ErrorCode(e); code != "" {
				return fail(code), nil
			}
			return jsonResponse(500, map[string]any{"error": "error"}), nil
		}
		return r, nil
	}
}

func pathParam(q url.Values) (string, error) {
	p := q.Get("path")
	if p == "" {
		return "", vErr("bad_path")
	}
	return p, nil
}

// Routes is vaultRoutes(vault, {reason, writers}): the raw route map for server.API.RawRoutes. v may be nil (no
// vault configured): then /api/vault reports {connected:false, reason} and the rest are 404 {error:'not_found'}.
func Routes(v *Vault, o RouteOptions) map[string]func(q url.Values) (*server.RawResponse, error) {
	if v == nil {
		reason := o.Reason
		if reason == "" {
			reason = "none"
		}
		none := func(url.Values) (*server.RawResponse, error) { return fail("not_found"), nil }
		return map[string]func(q url.Values) (*server.RawResponse, error){
			"/api/vault": func(url.Values) (*server.RawResponse, error) {
				return jsonResponse(200, map[string]any{"connected": false, "reason": reason}), nil
			},
			"/api/vault/index":    none,
			"/api/vault/note":     none,
			"/api/vault/file":     none,
			"/api/vault/search":   none,
			"/api/vault/sessions": none,
		}
	}
	return map[string]func(q url.Values) (*server.RawResponse, error){
		"/api/vault": guarded(func(url.Values) (*server.RawResponse, error) {
			s, err := v.Status()
			if err != nil {
				return nil, err
			}
			return jsonResponse(200, s), nil
		}),
		"/api/vault/index": guarded(func(url.Values) (*server.RawResponse, error) {
			s, err := v.Index()
			if err != nil {
				return nil, err
			}
			return jsonResponse(200, s), nil
		}),
		"/api/vault/note": guarded(func(q url.Values) (*server.RawResponse, error) {
			p, err := pathParam(q)
			if err != nil {
				return nil, err
			}
			n, err := v.Note(p)
			if err != nil {
				return nil, err
			}
			return jsonResponse(200, n), nil
		}),
		"/api/vault/search": guarded(func(q url.Values) (*server.RawResponse, error) {
			qs := ClipUnits(q.Get("q"), MaxQuery)
			limit := 0
			if n := jsNumber(q.Get("limit")); !math.IsNaN(n) && !math.IsInf(n, 0) && n >= 1 {
				limit = int(math.Min(100, math.Floor(n)))
			}
			r, err := v.Search(qs, limit)
			if err != nil {
				return nil, err
			}
			r["q"] = qs
			return jsonResponse(200, r), nil
		}),
		"/api/vault/sessions": guarded(func(q url.Values) (*server.RawResponse, error) {
			rel, err := pathParam(q)
			if err != nil {
				return nil, err
			}
			abs, err := v.Locate(rel)
			if err != nil {
				return nil, err
			}
			rows := []any{}
			if o.Writers != nil {
				func() {
					defer func() {
						if recover() != nil {
							rows = []any{}
						}
					}()
					if got := o.Writers(abs); got != nil {
						rows = got
					}
				}()
			}
			if len(rows) > 20 {
				rows = rows[:20]
			}
			return jsonResponse(200, map[string]any{"path": nfc(rel), "sessions": rows}), nil
		}),
		"/api/vault/file": guarded(func(q url.Values) (*server.RawResponse, error) {
			p, err := pathParam(q)
			if err != nil {
				return nil, err
			}
			f, err := v.File(p)
			if err != nil {
				return nil, err
			}
			h := baseHeaders()
			h["Content-Type"] = f.Type
			h["Content-Security-Policy"] = "default-src 'none'"
			h["Cross-Origin-Resource-Policy"] = "same-origin"
			return &server.RawResponse{Status: 200, Headers: h, Body: f.Bytes}, nil
		}),
	}
}
