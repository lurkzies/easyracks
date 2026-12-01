package main

import (
	"embed"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net/http"
	"os"
	"time"
)

//go:embed web
var webFiles embed.FS

//go:embed presets/components.json
var presetsJSON []byte

const maxBodyBytes = 5 << 20

func main() {
	addr := flag.String("addr", "localhost:8080", "address to listen on")
	dev := flag.Bool("dev", false, "serve web/ from disk so frontend edits show up without a rebuild")
	flag.Parse()

	presets, err := loadPresets(presetsJSON)
	if err != nil {
		log.Fatalf("presets/components.json: %v", err)
	}
	var web fs.FS = os.DirFS("web")
	if !*dev {
		if web, err = fs.Sub(webFiles, "web"); err != nil {
			log.Fatal(err)
		}
	}

	log.Printf("Rack Planner running at http://%s", *addr)
	log.Fatal(http.ListenAndServe(*addr, newMux(web, presets)))
}

func newMux(web fs.FS, presets *Presets) *http.ServeMux {
	mux := http.NewServeMux()
	mux.Handle("GET /", noCache(http.FileServerFS(web)))
	mux.HandleFunc("GET /api/meta", handleMeta(presets))
	mux.HandleFunc("POST /api/validate", handleValidate(presets))
	mux.HandleFunc("POST /api/export", handleExport(presets))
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

type metaResponse struct {
	Version    int            `json:"version"`
	Limits     map[string]int `json:"limits"`
	Categories []Category     `json:"categories"`
	Ports      portChoices    `json:"ports"`
	Presets    []Component    `json:"presets"`
}

// portChoices lists the values a port group's fields can take.
type portChoices struct {
	Roles  []PortOption `json:"roles"`
	OOB    []PortOption `json:"oob"`
	Speeds []PortOption `json:"speeds"`
	Media  []PortOption `json:"media"`
}

func handleMeta(presets *Presets) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, metaResponse{
			Version: FormatVersion,
			Limits: map[string]int{
				"maxRacks":       MaxRacks,
				"maxRackU":       MaxRackU,
				"maxNics":        MaxNICs,
				"maxPsus":        MaxPSUs,
				"maxPowerW":      MaxPowerW,
				"maxNameLen":     MaxNameLen,
				"maxLabelLen":    MaxLabelLen,
				"maxPortGroups":  MaxPortGroups,
				"maxPdusPerSide": MaxPDUsPerSide,
				"maxOutlets":     MaxOutlets,
				"maxSlackMm":     MaxSlackMM,
				"maxRackGapMm":   MaxRackGapMM,
			},
			Categories: categories,
			Ports:      portChoices{portRoles, oobTypes, portSpeeds, portMedia},
			Presets:    presets.List,
		})
	}
}

type validateResponse struct {
	OK         bool     `json:"ok"`
	Type       FileType `json:"type,omitempty"`
	Errors     []string `json:"errors"`
	Normalized *File    `json:"normalized,omitempty"`
}

// handleValidate always answers 200 with a validateResponse, so the frontend
// has a single shape to handle for both good and bad imports.
func handleValidate(presets *Presets) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		var f File
		if err := decodeBody(w, r, &f); err != nil {
			writeJSON(w, http.StatusOK, validateResponse{Errors: []string{err.Error()}})
			return
		}
		norm, errs := Validate(f, presets)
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
func handleExport(presets *Presets) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		scope := FileType(q.Get("scope"))
		var state File
		if err := decodeBody(w, r, &state); err != nil {
			writeJSON(w, http.StatusBadRequest, validateResponse{Errors: []string{err.Error()}})
			return
		}
		out, errs := BuildExport(scope, q.Get("rack"), state, presets)
		if len(errs) > 0 {
			writeJSON(w, http.StatusBadRequest, validateResponse{Errors: errs})
			return
		}
		what := string(scope)
		if out.Rack != nil {
			what += "-" + slug(out.Rack.Name)
		}
		name := fmt.Sprintf("rack-planner-%s-%s.json", what, time.Now().Format("2006-01-02"))
		w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, name))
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
