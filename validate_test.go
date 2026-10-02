package main

import (
	"encoding/json"
	"io"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func testPresets(t *testing.T) *Presets {
	t.Helper()
	p, err := loadPresets(presetsJSON)
	if err != nil {
		t.Fatalf("loadPresets: %v", err)
	}
	return p
}

func server() Component {
	return Component{ID: "c1", Name: "Dell R750", Category: "server", Color: "#3b82f6", HeightU: 2, NICs: 4, PSUs: 2, PowerW: 800}
}

func rack(ps ...Placement) *Rack {
	return &Rack{ID: "r1", Name: "Rack A", HeightU: 42, Placements: ps}
}

func session(cs []Component, r *Rack) File {
	return File{Type: TypeSession, Version: FormatVersion, Components: cs, Rack: r}
}

func hasErr(errs []string, substr string) bool {
	for _, e := range errs {
		if strings.Contains(e, substr) {
			return true
		}
	}
	return false
}

func TestPresetsFile(t *testing.T) {
	p := testPresets(t)
	if len(p.List) != 4 {
		t.Fatalf("got %d presets, want 4", len(p.List))
	}
	for _, c := range p.List {
		if !strings.HasPrefix(c.ID, "preset:") {
			t.Errorf("preset %q: id should start with \"preset:\"", c.ID)
		}
	}
}

func TestValidate(t *testing.T) {
	presets := testPresets(t)
	base := func() File {
		return session([]Component{server()}, rack(Placement{ID: "p1", ComponentID: "c1", StartU: 1}))
	}
	addPlacement := func(id string, startU int) func(*File) {
		return func(f *File) {
			f.Rack.Placements = append(f.Rack.Placements, Placement{ID: id, ComponentID: "c1", StartU: startU})
		}
	}
	tests := []struct {
		name    string
		edit    func(*File)
		wantErr string // empty means the file must be valid
	}{
		{"valid session", func(*File) {}, ""},
		{"session without rack", func(f *File) { f.Rack = nil }, ""},
		{"components file", func(f *File) { f.Type = TypeComponents; f.Rack = nil }, ""},
		{"rack file", func(f *File) { f.Type = TypeRack }, ""},
		{"missing type", func(f *File) { f.Type = "" }, "type: missing"},
		{"unknown type", func(f *File) { f.Type = "racks" }, `unknown file type "racks"`},
		{"missing version", func(f *File) { f.Version = 0 }, "version: missing"},
		{"newer version", func(f *File) { f.Version = 2 }, "newer than this app supports"},
		{"components file with rack", func(f *File) { f.Type = TypeComponents }, "cannot contain a rack"},
		{"rack file without rack", func(f *File) { f.Type = TypeRack; f.Rack = nil }, "rack: missing"},
		{"duplicate component id", func(f *File) { f.Components = append(f.Components, server()) }, `duplicate id "c1"`},
		{"blank name", func(f *File) { f.Components[0].Name = "  " }, "name is required"},
		{"unknown category", func(f *File) { f.Components[0].Category = "toaster" }, `unknown category "toaster"`},
		{"bad color", func(f *File) { f.Components[0].Color = "blue" }, `color "blue"`},
		{"zero height", func(f *File) { f.Components[0].HeightU = 0 }, "heightU must be between 1 and 60"},
		{"negative nics", func(f *File) { f.Components[0].NICs = -1 }, "nics must be between"},
		{"rack too tall", func(f *File) { f.Rack.HeightU = 61 }, "rack: heightU must be between 1 and 60"},
		{"unknown component", func(f *File) { f.Rack.Placements[0].ComponentID = "nope" }, `componentId "nope" does not match`},
		{"below U1", func(f *File) { f.Rack.Placements[0].StartU = 0 }, "does not fit"},
		{"past the top", func(f *File) { f.Rack.Placements[0].StartU = 42 }, "does not fit in a 42U rack"},
		{"fits at the top", func(f *File) { f.Rack.Placements[0].StartU = 41 }, ""},
		{"overlap", addPlacement("p2", 2), "overlaps rack.placements[0] at U2"},
		{"adjacent", addPlacement("p2", 3), ""},
		{"duplicate placement id", addPlacement("p1", 3), `duplicate id "p1"`},
		{"preset referenced but not carried", func(f *File) { f.Rack.Placements[0].ComponentID = "preset:hp-dl380-g6" }, ""},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			f := base()
			tt.edit(&f)
			_, errs := Validate(f, presets)
			if tt.wantErr == "" {
				if len(errs) > 0 {
					t.Errorf("unexpected errors: %v", errs)
				}
				return
			}
			if !hasErr(errs, tt.wantErr) {
				t.Errorf("want an error containing %q, got %v", tt.wantErr, errs)
			}
		})
	}
}

func TestUnknownCategoryIsOneError(t *testing.T) {
	c := server()
	c.Category, c.Color = "toaster", ""
	if _, errs := Validate(session([]Component{c}, nil), testPresets(t)); len(errs) != 1 {
		t.Errorf("want exactly one error, got %v", errs)
	}
}

func TestValidateNormalizes(t *testing.T) {
	f := session(
		[]Component{{ID: " c1 ", Name: " Box ", HeightU: 1}},
		&Rack{ID: "r1", Name: "R", HeightU: 10, Placements: []Placement{
			{ID: "p2", ComponentID: "c1", StartU: 5},
			{ID: "p1", ComponentID: " c1", StartU: 2, Label: " web-01 "},
		}},
	)
	norm, errs := Validate(f, testPresets(t))
	if len(errs) > 0 {
		t.Fatalf("unexpected errors: %v", errs)
	}
	want := Component{ID: "c1", Name: "Box", Category: "other", Color: "#4b5563", HeightU: 1}
	if got := norm.Components[0]; got != want {
		t.Errorf("component = %+v, want %+v", got, want)
	}
	ps := norm.Rack.Placements
	if ps[0].ID != "p1" || ps[1].ID != "p2" {
		t.Errorf("placements not sorted by startU: %+v", ps)
	}
	if ps[0].Label != "web-01" || ps[0].ComponentID != "c1" {
		t.Errorf("placement not trimmed: %+v", ps[0])
	}
	if f.Rack.Placements[0].ID != "p2" {
		t.Error("Validate modified its input")
	}
}

func TestValidatePresetWins(t *testing.T) {
	// A stale 5U copy of the 1U ISR preset: geometry must use the built-in definition.
	stale := Component{ID: "preset:cisco-isr4331", Name: "Old ISR", Category: "router", Color: "#000000", HeightU: 5}
	f := session([]Component{stale}, &Rack{ID: "r1", Name: "R", HeightU: 2, Placements: []Placement{
		{ID: "p1", ComponentID: stale.ID, StartU: 2},
	}})
	norm, errs := Validate(f, testPresets(t))
	if len(errs) > 0 {
		t.Fatalf("unexpected errors: %v", errs)
	}
	if len(norm.Components) != 0 {
		t.Errorf("preset copy should be dropped, got %+v", norm.Components)
	}
}

func ids(cs []Component) string {
	s := make([]string, len(cs))
	for i, c := range cs {
		s[i] = c.ID
	}
	return strings.Join(s, ",")
}

func TestBuildExport(t *testing.T) {
	presets := testPresets(t)
	spare := Component{ID: "c2", Name: "Spare", HeightU: 1}
	state := session([]Component{server(), spare}, rack(
		Placement{ID: "p1", ComponentID: "c1", StartU: 1},
		Placement{ID: "p2", ComponentID: "preset:cisco-isr4331", StartU: 3},
	))
	tests := []struct {
		scope    FileType
		wantIDs  string
		wantRack bool
	}{
		{TypeComponents, "c1,c2", false},
		{TypeRack, "c1,preset:cisco-isr4331", true},
		{TypeSession, "c1,c2,preset:cisco-isr4331", true},
	}
	for _, tt := range tests {
		t.Run(string(tt.scope), func(t *testing.T) {
			out, errs := BuildExport(tt.scope, state, presets)
			if len(errs) > 0 {
				t.Fatalf("unexpected errors: %v", errs)
			}
			if out.Type != tt.scope || out.Version != FormatVersion {
				t.Errorf("envelope = %q v%d", out.Type, out.Version)
			}
			if got := ids(out.Components); got != tt.wantIDs {
				t.Errorf("components = %s, want %s", got, tt.wantIDs)
			}
			if (out.Rack != nil) != tt.wantRack {
				t.Errorf("rack present = %v, want %v", out.Rack != nil, tt.wantRack)
			}
			if _, errs := Validate(out, presets); len(errs) > 0 {
				t.Errorf("exported file does not validate: %v", errs)
			}
		})
	}

	if _, errs := BuildExport(TypeRack, session(nil, nil), presets); !hasErr(errs, "no rack to export") {
		t.Errorf("rack export without a rack: got %v", errs)
	}
	if _, errs := BuildExport("everything", state, presets); !hasErr(errs, "unknown export scope") {
		t.Errorf("unknown scope: got %v", errs)
	}
}

func TestHTTP(t *testing.T) {
	web, err := fs.Sub(webFiles, "web")
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(newMux(web, testPresets(t)))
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
	validSession, _ := json.Marshal(session([]Component{server()}, rack(Placement{ID: "p1", ComponentID: "c1", StartU: 1})))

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
		var m metaResponse
		decode(resp.Body, &m)
		if len(m.Presets) != 4 || len(m.Categories) != len(categories) || m.Limits["maxRackU"] != MaxRackU {
			t.Errorf("meta = %+v", m)
		}
	})

	t.Run("validate bad JSON", func(t *testing.T) {
		var v validateResponse
		decode(post("/api/validate", "{not json").Body, &v)
		if v.OK || !hasErr(v.Errors, "not valid JSON") {
			t.Errorf("got %+v", v)
		}
	})

	t.Run("validate wrong field type", func(t *testing.T) {
		var v validateResponse
		decode(post("/api/validate", `{"type":"rack","version":"1"}`).Body, &v)
		if v.OK || !hasErr(v.Errors, "version should be of type int") {
			t.Errorf("got %+v", v)
		}
	})

	t.Run("validate good file", func(t *testing.T) {
		var v validateResponse
		decode(post("/api/validate", string(validSession)).Body, &v)
		if !v.OK || v.Type != TypeSession || v.Normalized == nil || v.Normalized.Rack == nil {
			t.Errorf("got %+v", v)
		}
	})

	t.Run("export rack", func(t *testing.T) {
		resp := post("/api/export?scope=rack", string(validSession))
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("status %d", resp.StatusCode)
		}
		if cd := resp.Header.Get("Content-Disposition"); !strings.Contains(cd, `filename="rack-planner-rack-`) {
			t.Errorf("Content-Disposition = %q", cd)
		}
		var f File
		decode(resp.Body, &f)
		if f.Type != TypeRack || f.Rack == nil || ids(f.Components) != "c1" {
			t.Errorf("got %+v", f)
		}
	})

	t.Run("export rack without rack", func(t *testing.T) {
		resp := post("/api/export?scope=rack", `{"type":"session","version":1,"components":[]}`)
		if resp.StatusCode != http.StatusBadRequest {
			t.Errorf("status %d, want 400", resp.StatusCode)
		}
	})
}
