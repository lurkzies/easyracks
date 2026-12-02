package main

import (
	"net"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"

	"rackplanner/core"
	"rackplanner/internal/server"
	"rackplanner/web"
)

func TestBrowserCommand(t *testing.T) {
	const url = "http://127.0.0.1:47821/"
	tests := []struct {
		goos     string
		wantName string
		wantArgs []string
	}{
		{"windows", "rundll32", []string{"url.dll,FileProtocolHandler", url}},
		{"darwin", "open", []string{url}},
		{"linux", "xdg-open", []string{url}},
		{"freebsd", "xdg-open", []string{url}},
	}
	for _, tt := range tests {
		t.Run(tt.goos, func(t *testing.T) {
			name, args := browserCommand(tt.goos, url)
			if name != tt.wantName || !reflect.DeepEqual(args, tt.wantArgs) {
				t.Errorf("browserCommand(%q) = %q %v, want %q %v", tt.goos, name, args, tt.wantName, tt.wantArgs)
			}
		})
	}
}

func TestURLFor(t *testing.T) {
	for addr, want := range map[string]string{
		"127.0.0.1:47821": "http://127.0.0.1:47821/",
		"localhost:8080":  "http://localhost:8080/",
		":9000":           "http://localhost:9000/",
		"0.0.0.0:9000":    "http://localhost:9000/",
		"[::]:9000":       "http://localhost:9000/",
		"[::1]:9000":      "http://[::1]:9000/",
	} {
		if got := urlFor(addr); got != want {
			t.Errorf("urlFor(%q) = %q, want %q", addr, got, want)
		}
	}
}

func startServer(t *testing.T, edition string) net.Listener {
	t.Helper()
	presets, err := core.EmbeddedPresets()
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewUnstartedServer(server.New(server.Options{WebFS: web.Files, Presets: presets, Edition: edition}))
	srv.Start()
	t.Cleanup(srv.Close)
	return srv.Listener
}

func TestClaim(t *testing.T) {
	t.Run("a free port is ours", func(t *testing.T) {
		free, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		addr := free.Addr().String()
		free.Close()
		ln, running, err := claim(addr)
		if err != nil || running || ln == nil {
			t.Fatalf("claim(%s) = %v, %v, %v; want a listener", addr, ln, running, err)
		}
		ln.Close()
	})

	t.Run("our own app already running is reused", func(t *testing.T) {
		busy := startServer(t, server.EditionDesktop)
		ln, running, err := claim(busy.Addr().String())
		if err != nil || !running || ln != nil {
			t.Fatalf("claim = %v, %v, %v; want running with no listener", ln, running, err)
		}
	})

	t.Run("another edition's server is not ours to reuse", func(t *testing.T) {
		busy := startServer(t, server.EditionHosted)
		_, _, err := claim(busy.Addr().String())
		if err == nil || !strings.Contains(err.Error(), "-addr") {
			t.Errorf("err = %v, want a hint to use -addr", err)
		}
	})

	t.Run("something else on the port is an error", func(t *testing.T) {
		other, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		defer other.Close()
		go func() { // answers with something that isn't Rack Planner
			http.Serve(other, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write([]byte("hi")) }))
		}()
		_, _, err = claim(other.Addr().String())
		if err == nil || !strings.Contains(err.Error(), "-addr") {
			t.Errorf("err = %v, want a hint to use -addr", err)
		}
	})
}
