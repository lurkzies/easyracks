package server

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"rackplanner/core"
	"rackplanner/web"
)

func hasErrContaining(errs []string, substr string) bool {
	for _, e := range errs {
		if strings.Contains(e, substr) {
			return true
		}
	}
	return false
}

func TestHTTP(t *testing.T) {
	presets, err := core.EmbeddedPresets()
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(New(Options{WebFS: web.Files, Presets: presets}))
	defer srv.Close()

	post := func(path, body string) *http.Response {
		t.Helper()
		resp, err := http.Post(srv.URL+path, "application/json", strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { resp.Body.Close() })
		return resp
	}
	decode := func(r io.Reader, v any) {
		t.Helper()
		if err := json.NewDecoder(r).Decode(v); err != nil {
			t.Fatal(err)
		}
	}
	validSession := `{"type":"session","version":4,
		"components":[{"id":"c1","name":"Dell R750","category":"server","color":"#3b82f6","heightU":2,"nics":4,"psus":2,"powerW":800}],
		"racks":[{"id":"r1","name":"Rack A","heightU":42,"placements":[{"id":"p1","componentId":"c1","startU":1}]}]}`

	t.Run("index", func(t *testing.T) {
		resp, err := http.Get(srv.URL + "/")
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		body, _ := io.ReadAll(resp.Body)
		if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), "<title>Rack Planner</title>") {
			t.Errorf("GET / = %d %q", resp.StatusCode, body)
		}
		if cc := resp.Header.Get("Cache-Control"); cc != "no-cache" {
			t.Errorf("Cache-Control = %q, want no-cache", cc)
		}
	})

	t.Run("meta", func(t *testing.T) {
		resp, err := http.Get(srv.URL + "/api/meta")
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var m core.Meta
		decode(resp.Body, &m)
		if len(m.Presets) != 4 || len(m.Categories) != len(core.NewMeta(presets).Categories) || m.Limits["maxRacks"] != core.MaxRacks || m.Version != core.FormatVersion {
			t.Errorf("meta = %+v", m)
		}
	})

	t.Run("validate bad JSON", func(t *testing.T) {
		var v validateResponse
		decode(post("/api/validate", "{not json").Body, &v)
		if v.OK || !hasErrContaining(v.Errors, "not valid JSON") {
			t.Errorf("got %+v", v)
		}
	})

	t.Run("validate wrong field type", func(t *testing.T) {
		var v validateResponse
		decode(post("/api/validate", `{"type":"rack","version":"1"}`).Body, &v)
		if v.OK || !hasErrContaining(v.Errors, "version should be of type int") {
			t.Errorf("got %+v", v)
		}
	})

	t.Run("validate good file", func(t *testing.T) {
		var v validateResponse
		decode(post("/api/validate", validSession).Body, &v)
		if !v.OK || v.Type != core.TypeSession || v.Normalized == nil || len(v.Normalized.Racks) != 1 {
			t.Errorf("got %+v", v)
		}
	})

	t.Run("validate upgrades a version 1 session", func(t *testing.T) {
		var v validateResponse
		decode(post("/api/validate", `{"type":"session","version":1,"components":[],
			"rack":{"id":"r1","name":"Old","heightU":10,"placements":[]}}`).Body, &v)
		if !v.OK || v.Normalized.Version != core.FormatVersion || len(v.Normalized.Racks) != 1 || v.Normalized.Rack != nil {
			t.Errorf("got %+v", v)
		}
	})

	t.Run("export rack", func(t *testing.T) {
		resp := post("/api/export?scope=rack&rack=r1", validSession)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("status %d", resp.StatusCode)
		}
		if cd := resp.Header.Get("Content-Disposition"); !strings.Contains(cd, `filename="rack-planner-rack-rack-a-`) {
			t.Errorf("Content-Disposition = %q", cd)
		}
		var f core.File
		decode(resp.Body, &f)
		if f.Type != core.TypeRack || f.Rack == nil || len(f.Components) != 1 || f.Components[0].ID != "c1" {
			t.Errorf("got %+v", f)
		}
	})

	t.Run("export rack without an id", func(t *testing.T) {
		resp := post("/api/export?scope=rack", validSession)
		if resp.StatusCode != http.StatusBadRequest {
			t.Errorf("status %d, want 400", resp.StatusCode)
		}
	})
}

func newTestServer(t *testing.T, o Options) *httptest.Server {
	t.Helper()
	presets, err := core.EmbeddedPresets()
	if err != nil {
		t.Fatal(err)
	}
	o.WebFS, o.Presets = web.Files, presets
	srv := httptest.NewServer(New(o))
	t.Cleanup(srv.Close)
	return srv
}

func TestEdition(t *testing.T) {
	for _, tt := range []struct{ set, want string }{
		{"", "selfhost"}, {"selfhost", "selfhost"}, {"hosted", "hosted"}, {"desktop", "desktop"},
	} {
		t.Run(tt.want, func(t *testing.T) {
			srv := newTestServer(t, Options{Edition: tt.set})
			resp, err := http.Get(srv.URL + "/api/meta")
			if err != nil {
				t.Fatal(err)
			}
			defer resp.Body.Close()
			var m struct {
				Edition string `json:"edition"`
				Version int    `json:"version"`
				Presets []any  `json:"presets"`
			}
			if err := json.NewDecoder(resp.Body).Decode(&m); err != nil {
				t.Fatal(err)
			}
			if m.Edition != tt.want || m.Version != core.FormatVersion || len(m.Presets) != 4 {
				t.Errorf("meta = %+v, want edition %q and the usual meta fields beside it", m, tt.want)
			}
		})
	}
}

func TestHealthz(t *testing.T) {
	srv := newTestServer(t, Options{Edition: "hosted"})
	resp, err := http.Get(srv.URL + "/healthz")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), `"ok"`) {
		t.Errorf("GET /healthz = %d %q", resp.StatusCode, body)
	}
	if cc := resp.Header.Get("Cache-Control"); cc != "no-store" {
		t.Errorf("Cache-Control = %q, want no-store", cc)
	}
}

func TestHardenedHeaders(t *testing.T) {
	headers := func(o Options, path string) http.Header {
		srv := newTestServer(t, o)
		resp, err := http.Get(srv.URL + path)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		return resp.Header
	}
	for _, path := range []string{"/", "/api/meta", "/healthz"} {
		h := headers(Options{Hardened: true}, path)
		if h.Get("X-Content-Type-Options") != "nosniff" || h.Get("Referrer-Policy") != "no-referrer" {
			t.Errorf("%s: missing nosniff or referrer policy: %v", path, h)
		}
		csp := h.Get("Content-Security-Policy")
		for _, want := range []string{"default-src 'self'", "frame-ancestors 'none'", "base-uri 'none'"} {
			if !strings.Contains(csp, want) {
				t.Errorf("%s: CSP %q lacks %q", path, csp, want)
			}
		}
		if strings.Contains(csp, "script-src") {
			t.Errorf("%s: scripts should fall back to default-src 'self' (no inline scripts): %q", path, csp)
		}
	}
	for _, name := range []string{"X-Content-Type-Options", "Content-Security-Policy", "Referrer-Policy"} {
		if v := headers(Options{}, "/").Get(name); v != "" {
			t.Errorf("without Hardened, %s = %q, want none", name, v)
		}
	}
}

func TestNewHTTPServerTimeouts(t *testing.T) {
	for _, hardened := range []bool{false, true} {
		s := NewHTTPServer(":0", http.NewServeMux(), hardened)
		if s.ReadHeaderTimeout <= 0 || s.ReadTimeout <= 0 || s.WriteTimeout <= 0 || s.IdleTimeout <= 0 {
			t.Errorf("hardened=%v: timeouts must all be set: %+v", hardened, s)
		}
	}
	if NewHTTPServer(":0", nil, true).ReadTimeout > NewHTTPServer(":0", nil, false).ReadTimeout {
		t.Error("the hardened server should not be more patient than the default")
	}
}
