// Package server is the HTTP side of Rack Planner: the embedded frontend and
// the small JSON API behind it. It keeps no state; plans live in the browser.
package server

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net/http"
	"time"

	"rackplanner/core"
)

const maxBodyBytes = 5 << 20

// Options configures a server.
type Options struct {
	WebFS   fs.FS         // the frontend, with index.html at its root
	Presets *core.Presets // the built-in components
}

// New returns the handler serving the frontend and the API.
func New(o Options) http.Handler {
	mux := http.NewServeMux()
	mux.Handle("GET /", noCache(http.FileServerFS(o.WebFS)))
	mux.HandleFunc("GET /api/meta", handleMeta(o.Presets))
	mux.HandleFunc("POST /api/validate", handleValidate(o.Presets))
	mux.HandleFunc("POST /api/export", handleExport(o.Presets))
	return mux
}

// noCache makes browsers revalidate the frontend on every load, so a new build
// (or an edit in -dev mode) is never hidden behind a heuristically cached copy.
func noCache(h http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-cache")
		h.ServeHTTP(w, r)
	})
}

func handleMeta(presets *core.Presets) http.HandlerFunc {
	meta := core.NewMeta(presets)
	return func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, meta)
	}
}

type validateResponse struct {
	OK         bool          `json:"ok"`
	Type       core.FileType `json:"type,omitempty"`
	Errors     []string      `json:"errors"`
	Normalized *core.File    `json:"normalized,omitempty"`
}

// handleValidate always answers 200 with a validateResponse, so the frontend
// has a single shape to handle for both good and bad imports.
func handleValidate(presets *core.Presets) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		var f core.File
		if err := decodeBody(w, r, &f); err != nil {
			writeJSON(w, http.StatusOK, validateResponse{Errors: []string{err.Error()}})
			return
		}
		norm, errs := core.Validate(f, presets)
		resp := validateResponse{OK: len(errs) == 0, Type: f.Type, Errors: errs}
		if resp.OK {
			resp.Errors = []string{}
			resp.Normalized = &norm
		}
		writeJSON(w, http.StatusOK, resp)
	}
}

// handleExport takes the app state as a session file and returns the requested
// scope (?scope=components|rack|session, plus &rack=<id> for a rack) as a download.
func handleExport(presets *core.Presets) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		var state core.File
		if err := decodeBody(w, r, &state); err != nil {
			writeJSON(w, http.StatusBadRequest, validateResponse{Errors: []string{err.Error()}})
			return
		}
		out, errs := core.BuildExport(core.FileType(q.Get("scope")), q.Get("rack"), state, presets)
		if len(errs) > 0 {
			writeJSON(w, http.StatusBadRequest, validateResponse{Errors: errs})
			return
		}
		w.Header().Set("Content-Disposition", `attachment; filename="`+core.ExportFilename(out, time.Now())+`"`)
		writeJSON(w, http.StatusOK, out)
	}
}

func decodeBody(w http.ResponseWriter, r *http.Request, v any) error {
	r.Body = http.MaxBytesReader(w, r.Body, maxBodyBytes)
	err := json.NewDecoder(r.Body).Decode(v)
	var tooBig *http.MaxBytesError
	var typeErr *json.UnmarshalTypeError
	switch {
	case err == nil:
		return nil
	case errors.Is(err, io.EOF):
		return errors.New("file is empty")
	case errors.As(err, &tooBig):
		return fmt.Errorf("file is larger than %d MB", maxBodyBytes>>20)
	case errors.As(err, &typeErr):
		return fmt.Errorf("file does not match the expected format: %s should be of type %s", typeErr.Field, typeErr.Type)
	default:
		return fmt.Errorf("file is not valid JSON: %v", err)
	}
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	enc := json.NewEncoder(w)
	enc.SetIndent("", "  ")
	if err := enc.Encode(v); err != nil {
		log.Printf("write response: %v", err)
	}
}
