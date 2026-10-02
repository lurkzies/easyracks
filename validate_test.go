package main

import (
	"encoding/json"
	"fmt"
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

func rack(id, name string, ps ...Placement) Rack {
	return Rack{ID: id, Name: name, HeightU: 42, Placements: ps}
}

func session(cs []Component, racks ...Rack) File {
	return File{Type: TypeSession, Version: FormatVersion, Components: cs, Racks: racks}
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
		return session([]Component{server()}, rack("r1", "Rack A", Placement{ID: "p1", ComponentID: "c1", StartU: 1}))
	}
	addPlacement := func(id string, startU int) func(*File) {
		return func(f *File) {
			f.Racks[0].Placements = append(f.Racks[0].Placements, Placement{ID: id, ComponentID: "c1", StartU: startU})
		}
	}
	asRackFile := func(f *File) {
		f.Type, f.Rack, f.Racks = TypeRack, &f.Racks[0], nil
	}
	tooMany := make([]Rack, MaxRacks+1)
	for i := range tooMany {
		tooMany[i] = rack(fmt.Sprintf("r%d", i), fmt.Sprintf("Rack %d", i))
	}
	tests := []struct {
		name    string
		edit    func(*File)
		wantErr string // empty means the file must be valid
	}{
		{"valid session", func(*File) {}, ""},
		{"session without racks", func(f *File) { f.Racks = nil }, ""},
		{"components file", func(f *File) { f.Type = TypeComponents; f.Racks = nil }, ""},
		{"rack file", asRackFile, ""},
		{"missing type", func(f *File) { f.Type = "" }, "type: missing"},
		{"unknown type", func(f *File) { f.Type = "racks" }, `unknown file type "racks"`},
		{"missing version", func(f *File) { f.Version = 0 }, "version: missing"},
		{"newer version", func(f *File) { f.Version = FormatVersion + 1 }, "newer than this app supports"},
		{"components file with racks", func(f *File) { f.Type = TypeComponents }, "cannot contain racks"},
		{"rack file without rack", func(f *File) { f.Type = TypeRack; f.Racks = nil }, "rack: missing"},
		{"rack file with a racks list", func(f *File) { f.Type, f.Rack = TypeRack, &f.Racks[0] }, `holds one rack, under "rack"`},
		{"current session using rack", func(f *File) { f.Rack, f.Racks = &f.Racks[0], nil }, `under "racks"`},
		{"too many racks", func(f *File) { f.Racks = tooMany }, "more than the limit of 50"},
		{"duplicate component id", func(f *File) { f.Components = append(f.Components, server()) }, `duplicate id "c1"`},
		{"blank name", func(f *File) { f.Components[0].Name = "  " }, "name is required"},
		{"unknown category", func(f *File) { f.Components[0].Category = "toaster" }, `unknown category "toaster"`},
		{"bad color", func(f *File) { f.Components[0].Color = "blue" }, `color "blue"`},
		{"zero height", func(f *File) { f.Components[0].HeightU = 0 }, "heightU must be between 1 and 60"},
		{"negative nics", func(f *File) { f.Components[0].NICs = -1 }, "nics must be between"},
		{"rack too tall", func(f *File) { f.Racks[0].HeightU = 61 }, "racks[0] (Rack A): heightU must be between 1 and 60"},
		{"unknown component", func(f *File) { f.Racks[0].Placements[0].ComponentID = "nope" }, `componentId "nope" does not match`},
		{"below U1", func(f *File) { f.Racks[0].Placements[0].StartU = 0 }, "does not fit"},
		{"past the top", func(f *File) { f.Racks[0].Placements[0].StartU = 42 }, "does not fit in a 42U rack"},
		{"fits at the top", func(f *File) { f.Racks[0].Placements[0].StartU = 41 }, ""},
		{"overlap", addPlacement("p2", 2), "overlaps racks[0].placements[0] at U2"},
		{"adjacent", addPlacement("p2", 3), ""},
		{"duplicate placement id", addPlacement("p1", 3), `duplicate id "p1"`},
		{"same position in another rack", func(f *File) {
			f.Racks = append(f.Racks, rack("r2", "Rack B", Placement{ID: "p2", ComponentID: "c1", StartU: 1}))
		}, ""},
		{"duplicate rack id", func(f *File) { f.Racks = append(f.Racks, rack("r1", "Rack B")) }, `racks[1] (Rack B): duplicate id "r1"`},
		{"placement id reused in another rack", func(f *File) {
			f.Racks = append(f.Racks, rack("r2", "Rack B", Placement{ID: "p1", ComponentID: "c1", StartU: 5}))
		}, `duplicate id "p1"`},
		{"preset referenced but not carried", func(f *File) { f.Racks[0].Placements[0].ComponentID = "preset:hp-dl380-g6" }, ""},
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

func TestUpgradesVersion1Session(t *testing.T) {
	r := rack("r1", "Rack A", Placement{ID: "p1", ComponentID: "c1", StartU: 1})
	v1 := File{Type: TypeSession, Version: 1, Components: []Component{server()}, Rack: &r}
	norm, errs := Validate(v1, testPresets(t))
	if len(errs) > 0 {
		t.Fatalf("unexpected errors: %v", errs)
	}
	if norm.Version != FormatVersion || norm.Rack != nil || len(norm.Racks) != 1 || norm.Racks[0].ID != "r1" {
		t.Errorf("not upgraded: version %d, rack %v, racks %+v", norm.Version, norm.Rack, norm.Racks)
	}
}

func TestUnknownCategoryIsOneError(t *testing.T) {
	c := server()
	c.Category, c.Color = "toaster", ""
	if _, errs := Validate(session([]Component{c}), testPresets(t)); len(errs) != 1 {
		t.Errorf("want exactly one error, got %v", errs)
	}
}

func TestValidateNormalizes(t *testing.T) {
	f := session(
		[]Component{{ID: " c1 ", Name: " Box ", HeightU: 1}},
		Rack{ID: "r1", Name: " R ", HeightU: 10, Placements: []Placement{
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
	r := norm.Racks[0]
	if r.Name != "R" {
		t.Errorf("rack name not trimmed: %q", r.Name)
	}
	if r.Placements[0].ID != "p1" || r.Placements[1].ID != "p2" {
		t.Errorf("placements not sorted by startU: %+v", r.Placements)
	}
	if p := r.Placements[0]; p.Label != "web-01" || p.ComponentID != "c1" {
		t.Errorf("placement not trimmed: %+v", p)
	}
	if f.Racks[0].Placements[0].ID != "p2" {
		t.Error("Validate modified its input")
	}
}

func TestValidatePresetWins(t *testing.T) {
	// A stale 5U copy of the 1U ISR preset: geometry must use the built-in definition.
	stale := Component{ID: "preset:cisco-isr4331", Name: "Old ISR", Category: "router", Color: "#000000", HeightU: 5}
	f := session([]Component{stale}, Rack{ID: "r1", Name: "R", HeightU: 2, Placements: []Placement{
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
	state := session([]Component{server(), spare},
		rack("r1", "Rack A",
			Placement{ID: "p1", ComponentID: "c1", StartU: 1},
			Placement{ID: "p2", ComponentID: "preset:cisco-isr4331", StartU: 3},
		),
		rack("r2", "Rack B", Placement{ID: "p3", ComponentID: "preset:hp-dl380-g6", StartU: 1}),
	)
	tests := []struct {
		scope     FileType
		rackID    string
		wantIDs   string
		wantRack  string // name of the single rack in a rack file
		wantRacks int    // number of racks in a session file
	}{
		{TypeComponents, "", "c1,c2", "", 0},
		{TypeRack, "r1", "c1,preset:cisco-isr4331", "Rack A", 0},
		{TypeRack, "r2", "preset:hp-dl380-g6", "Rack B", 0},
		{TypeSession, "", "c1,c2,preset:cisco-isr4331,preset:hp-dl380-g6", "", 2},
	}
	for _, tt := range tests {
		t.Run(string(tt.scope)+tt.rackID, func(t *testing.T) {
			out, errs := BuildExport(tt.scope, tt.rackID, state, presets)
			if len(errs) > 0 {
				t.Fatalf("unexpected errors: %v", errs)
			}
			if out.Type != tt.scope || out.Version != FormatVersion {
				t.Errorf("envelope = %q v%d", out.Type, out.Version)
			}
			if got := ids(out.Components); got != tt.wantIDs {
				t.Errorf("components = %s, want %s", got, tt.wantIDs)
			}
			gotRack := ""
			if out.Rack != nil {
				gotRack = out.Rack.Name
			}
			if gotRack != tt.wantRack || len(out.Racks) != tt.wantRacks {
				t.Errorf("rack = %q, racks = %d; want %q, %d", gotRack, len(out.Racks), tt.wantRack, tt.wantRacks)
			}
			if _, errs := Validate(out, presets); len(errs) > 0 {
				t.Errorf("exported file does not validate: %v", errs)
			}
		})
	}

	errCases := []struct {
		scope   FileType
		rackID  string
		wantErr string
	}{
		{TypeRack, "", "say which rack"},
		{TypeRack, "nope", `no rack with id "nope"`},
		{"everything", "", "unknown export scope"},
	}
	for _, tt := range errCases {
		if _, errs := BuildExport(tt.scope, tt.rackID, state, presets); !hasErr(errs, tt.wantErr) {
			t.Errorf("BuildExport(%q, %q): want %q, got %v", tt.scope, tt.rackID, tt.wantErr, errs)
		}
	}
}

func TestSlug(t *testing.T) {
	for in, want := range map[string]string{
		"Rack A":          "rack-a",
		"  Row 3 / R12  ": "row-3-r12",
		"Café--Rack!":     "caf-rack",
		"!!!":             "unnamed",
	} {
		if got := slug(in); got != want {
			t.Errorf("slug(%q) = %q, want %q", in, got, want)
		}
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
	validSession, _ := json.Marshal(session([]Component{server()}, rack("r1", "Rack A", Placement{ID: "p1", ComponentID: "c1", StartU: 1})))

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
		if len(m.Presets) != 4 || len(m.Categories) != len(categories) || m.Limits["maxRacks"] != MaxRacks || m.Version != FormatVersion {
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
		if !v.OK || v.Type != TypeSession || v.Normalized == nil || len(v.Normalized.Racks) != 1 {
			t.Errorf("got %+v", v)
		}
	})

	t.Run("validate upgrades a version 1 session", func(t *testing.T) {
		var v validateResponse
		decode(post("/api/validate", `{"type":"session","version":1,"components":[],
			"rack":{"id":"r1","name":"Old","heightU":10,"placements":[]}}`).Body, &v)
		if !v.OK || v.Normalized.Version != FormatVersion || len(v.Normalized.Racks) != 1 || v.Normalized.Rack != nil {
			t.Errorf("got %+v", v)
		}
	})

	t.Run("export rack", func(t *testing.T) {
		resp := post("/api/export?scope=rack&rack=r1", string(validSession))
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("status %d", resp.StatusCode)
		}
		if cd := resp.Header.Get("Content-Disposition"); !strings.Contains(cd, `filename="rack-planner-rack-rack-a-`) {
			t.Errorf("Content-Disposition = %q", cd)
		}
		var f File
		decode(resp.Body, &f)
		if f.Type != TypeRack || f.Rack == nil || ids(f.Components) != "c1" {
			t.Errorf("got %+v", f)
		}
	})

	t.Run("export rack without an id", func(t *testing.T) {
		resp := post("/api/export?scope=rack", string(validSession))
		if resp.StatusCode != http.StatusBadRequest {
			t.Errorf("status %d, want 400", resp.StatusCode)
		}
	})
}
