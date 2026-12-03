package core

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

func f64(v float64) *float64 { return &v }

func TestDefaultPowerClass(t *testing.T) {
	for category, want := range map[string]string{
		"server": "server", "switch": "switch", "router": "switch",
		"patch-panel": "passive", "pdu": "passive", "other": "other", "": "other", "toaster": "other",
	} {
		if got := DefaultPowerClass(category); got != want {
			t.Errorf("DefaultPowerClass(%q) = %q, want %q", category, got, want)
		}
	}
}

func TestPowerSpecValidation(t *testing.T) {
	presets := testPresets(t)
	poe := &PoESpec{BudgetW: 437, BaseMaxW: 128, BaseTypW: 116, ExpectedPdW: f64(288)}
	withPower := func(p *PowerSpec) func(*File) {
		return func(f *File) { f.Components[0].Power = p }
	}
	tests := []struct {
		name    string
		edit    func(*File)
		wantErr string
	}{
		{"no power object is fine", func(*File) {}, ""},
		{"empty power object is fine", withPower(&PowerSpec{}), ""},
		{"full spec", withPower(&PowerSpec{Class: "storage", Type: "datasheet-max", TypicalW: 501, TypicalSource: "datasheet", PSUMode: "1+1", PF: 0.95}), ""},
		{"poe switch", withPower(&PowerSpec{Class: "poe-switch", PoE: poe}), ""},
		{"poe with no expected PD load", withPower(&PowerSpec{Class: "poe-switch", PoE: &PoESpec{BudgetW: 400}}), ""},
		{"poe on a server", withPower(&PowerSpec{Class: "server", PoE: poe}), "poe: only the poe-switch class has PoE details"},
		{"poe with no class", withPower(&PowerSpec{PoE: poe}), "poe: only the poe-switch class has PoE details"},
		{"unknown class", withPower(&PowerSpec{Class: "toaster"}), `power.class: unknown class "toaster"`},
		{"unknown type", withPower(&PowerSpec{Type: "guess"}), `power.type: unknown type "guess"`},
		{"unknown source", withPower(&PowerSpec{TypicalSource: "rumour"}), `power.typicalSource: unknown source "rumour"`},
		{"unknown PSU mode", withPower(&PowerSpec{PSUMode: "2+2"}), `power.psuMode: unknown mode "2+2"`},
		{"all PSU modes", withPower(&PowerSpec{PSUMode: "N+1"}), ""},
		{"negative typical", withPower(&PowerSpec{TypicalW: -1}), "power.typicalW must be between 0 and 100000"},
		{"huge typical", withPower(&PowerSpec{TypicalW: MaxPowerW + 1}), "power.typicalW must be between 0 and 100000"},
		{"power factor zero is 'not given'", withPower(&PowerSpec{PF: 0}), ""},
		{"power factor above 1", withPower(&PowerSpec{PF: 1.2}), "power.pf must be above 0 and at most 1"},
		{"negative power factor", withPower(&PowerSpec{PF: -0.5}), "power.pf must be above 0 and at most 1"},
		{"poe without a budget", withPower(&PowerSpec{Class: "poe-switch", PoE: &PoESpec{}}), "power.poe.budgetW must be above 0"},
		{"poe negative base", withPower(&PowerSpec{Class: "poe-switch", PoE: &PoESpec{BudgetW: 100, BaseMaxW: -1}}), "power.poe.baseMaxW must be between 0 and 100000"},
		{"poe negative expected", withPower(&PowerSpec{Class: "poe-switch", PoE: &PoESpec{BudgetW: 100, ExpectedPdW: f64(-3)}}), "power.poe.expectedPdW must be between 0 and 100000"},
		{"placement override", func(f *File) {
			f.Racks[0].Placements[0].Power = &PlacementPower{TypicalW: 480, TypicalSource: "measured", ExpectedPdW: f64(200)}
		}, ""},
		{"placement bad source", func(f *File) {
			f.Racks[0].Placements[0].Power = &PlacementPower{TypicalSource: "rumour"}
		}, `power.typicalSource: unknown source "rumour"`},
		{"placement negative typical", func(f *File) {
			f.Racks[0].Placements[0].Power = &PlacementPower{TypicalW: -4}
		}, "power.typicalW must be between 0 and 100000"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			f := session([]Component{server()}, rack("r1", "Rack A", Placement{ID: "p1", ComponentID: "c1", StartU: 1}))
			tt.edit(&f)
			_, errs := Validate(f, presets)
			if tt.wantErr == "" {
				if len(errs) > 0 {
					t.Fatalf("unexpected errors: %v", errs)
				}
			} else if !hasErr(errs, tt.wantErr) {
				t.Errorf("want an error containing %q, got %v", tt.wantErr, errs)
			}
		})
	}
}

func TestNormalizePowerTrimsAndLowercasesButAddsNoDefaults(t *testing.T) {
	f := session([]Component{server()}, rack("r1", "Rack A", Placement{ID: "p1", ComponentID: "c1", StartU: 1}))
	f.Components[0].Power = &PowerSpec{Class: " Server ", Type: "Datasheet-Max", PSUMode: " 1+1", TypicalSource: "Measured"}
	f.Racks[0].Placements[0].Power = &PlacementPower{TypicalSource: " MEASURED "}
	norm, errs := Validate(f, testPresets(t))
	if len(errs) > 0 {
		t.Fatalf("unexpected errors: %v", errs)
	}
	want := PowerSpec{Class: "server", Type: "datasheet-max", PSUMode: "1+1", TypicalSource: "measured"}
	if got := *norm.Components[0].Power; !reflect.DeepEqual(got, want) {
		t.Errorf("power = %+v, want %+v", got, want)
	}
	if got := norm.Racks[0].Placements[0].Power.TypicalSource; got != "measured" {
		t.Errorf("placement source = %q", got)
	}

	plain := session([]Component{server()})
	norm, _ = Validate(plain, testPresets(t))
	if norm.Components[0].Power != nil {
		t.Errorf("a component with no power object must stay that way, got %+v", norm.Components[0].Power)
	}
	out, _ := json.Marshal(norm.Components[0])
	if strings.Contains(string(out), `"power"`) {
		t.Errorf("no power key should be written for a component without one: %s", out)
	}
}

func loadLegacySession(t *testing.T) (File, []byte) {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "testdata", "legacy", "session-v4.json"))
	if err != nil {
		t.Fatal(err)
	}
	var f File
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	return f, raw
}

func TestLegacyVersion4SessionKeepsEveryTotal(t *testing.T) {
	presets := testPresets(t)
	f, raw := loadLegacySession(t)
	if f.Version != 4 {
		t.Fatalf("the legacy fixture must be version 4, got %d", f.Version)
	}
	norm, errs := Validate(f, presets)
	if len(errs) > 0 {
		t.Fatalf("a version 4 session must still load: %v", errs)
	}
	if norm.Version != FormatVersion {
		t.Errorf("version = %d, want it upgraded to %d", norm.Version, FormatVersion)
	}
	for _, c := range norm.Components {
		if c.Power != nil {
			t.Errorf("%s: migration must not invent a power object, got %+v", c.ID, c.Power)
		}
	}
	// Each rack's old total, the sum of its components' powerW, is unchanged.
	var expect struct {
		Totals map[string]int `json:"_expectLegacyTotals"`
	}
	if err := json.Unmarshal(raw, &expect); err != nil {
		t.Fatal(err)
	}
	defs := map[string]Component{}
	for _, c := range presets.List {
		defs[c.ID] = c
	}
	for _, c := range norm.Components {
		defs[c.ID] = c
	}
	for _, r := range norm.Racks {
		total := 0
		for _, p := range r.Placements {
			total += defs[p.ComponentID].PowerW
		}
		if total != expect.Totals[r.Name] {
			t.Errorf("%s total = %d W, want %d W", r.Name, total, expect.Totals[r.Name])
		}
	}
	// And it exports and re-validates cleanly at the new version.
	out, errs := BuildExport(TypeSession, "", norm, presets)
	if len(errs) > 0 {
		t.Fatalf("export: %v", errs)
	}
	if out.Version != FormatVersion {
		t.Errorf("exported version = %d", out.Version)
	}
	if _, errs := Validate(out, presets); len(errs) > 0 {
		t.Errorf("exported file does not validate: %v", errs)
	}
}

func TestVersionFiveIsRefusedByAnOlderBuildRule(t *testing.T) {
	// The mechanism that protects older builds: a file newer than FormatVersion is refused.
	f := session([]Component{server()})
	f.Version = FormatVersion + 1
	if _, errs := Validate(f, testPresets(t)); !hasErr(errs, "newer than this app supports") {
		t.Errorf("a newer file must be refused, got %v", errs)
	}
}

func TestPresetsAreTypicalFigures(t *testing.T) {
	for _, c := range testPresets(t).List {
		if c.Power == nil || c.Power.Type != "typical" {
			t.Errorf("%s: the preset wattages are typical draw, so the preset must say so, got %+v", c.ID, c.Power)
			continue
		}
		if want := DefaultPowerClass(c.Category); c.Power.Class != want {
			t.Errorf("%s: class = %q, want %q", c.ID, c.Power.Class, want)
		}
		if c.PowerW <= 0 {
			t.Errorf("%s: powerW must keep the old figure", c.ID)
		}
	}
}

func TestRackExportCarriesPower(t *testing.T) {
	presets := testPresets(t)
	c := server()
	c.Power = &PowerSpec{Class: "server", Type: "datasheet-max", TypicalW: 500, TypicalSource: "measured"}
	f := session([]Component{c}, rack("r1", "Rack A", Placement{ID: "p1", ComponentID: "c1", StartU: 1,
		Power: &PlacementPower{TypicalW: 450, TypicalSource: "measured"}}))
	out, errs := BuildExport(TypeRack, "r1", f, presets)
	if len(errs) > 0 {
		t.Fatal(errs)
	}
	if out.Components[0].Power == nil || out.Components[0].Power.TypicalW != 500 {
		t.Errorf("component power lost in a rack export: %+v", out.Components[0])
	}
	if out.Rack.Placements[0].Power == nil || out.Rack.Placements[0].Power.TypicalW != 450 {
		t.Errorf("placement power lost in a rack export: %+v", out.Rack.Placements[0])
	}
	if _, errs := Validate(out, presets); len(errs) > 0 {
		t.Errorf("rack export does not re-validate: %v", errs)
	}
}

func TestMetaListsThePowerChoices(t *testing.T) {
	m := NewMeta(testPresets(t))
	ids := func(opts []PortOption) string {
		s := make([]string, len(opts))
		for i, o := range opts {
			s[i] = o.ID
		}
		return strings.Join(s, ",")
	}
	for name, got := range map[string]string{
		"classes": ids(m.Power.Classes), "types": ids(m.Power.Types), "sources": ids(m.Power.Sources), "psuModes": ids(m.Power.PSUModes),
	} {
		want := map[string]string{
			"classes":  "server,switch,poe-switch,firewall,storage,passive,other",
			"types":    "nameplate,datasheet-max,typical",
			"sources":  "measured,datasheet",
			"psuModes": "single,1+1,N+N,N+1",
		}[name]
		if got != want {
			t.Errorf("%s = %q, want %q", name, got, want)
		}
	}
	for _, o := range m.Power.Classes {
		if o.Label == "" {
			t.Errorf("class %q has no label", o.ID)
		}
	}
}

func TestFormatVersionIsFive(t *testing.T) {
	if FormatVersion != 5 {
		t.Errorf("FormatVersion = %d, want 5 (power model)", FormatVersion)
	}
}

func TestExportFilenameStillWorks(t *testing.T) {
	r := rack("r1", "Rack A")
	got := ExportFilename(File{Type: TypeRack, Rack: &r}, time.Date(2026, 12, 3, 0, 0, 0, 0, time.UTC))
	if got != "rack-planner-rack-rack-a-2026-12-03.json" {
		t.Errorf("filename = %q", got)
	}
}
