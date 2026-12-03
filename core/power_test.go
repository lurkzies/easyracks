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

func TestPowerSettingsValidation(t *testing.T) {
	presets := testPresets(t)
	full := func() *PowerSettings {
		return &PowerSettings{
			VoltageV: 208, Phase: "single", PF: 0.95, UsableFraction: 0.8, NormalFeedGuideline: 0.4,
			DefaultPduRatingA: 30, PoEEta: 0.92, PoEUnknownFraction: 0.5,
			Factors: map[string]PowerFactor{"server": {KNp: 0.67, KMax: 0.75, Source: "typical servers"}},
		}
	}
	with := func(edit func(*PowerSettings)) func(*File) {
		return func(f *File) {
			p := full()
			edit(p)
			f.Settings = &Settings{SlackMM: 300, RackGapMM: 1000, Power: p}
		}
	}
	tests := []struct {
		name    string
		edit    func(*File)
		wantErr string
	}{
		{"no power settings", func(f *File) { f.Settings = &Settings{SlackMM: 300, RackGapMM: 1000} }, ""},
		{"full power settings", with(func(*PowerSettings) {}), ""},
		{"three-phase wye and delta", with(func(p *PowerSettings) { p.Phase = "three-wye" }), ""},
		{"voltage too low", with(func(p *PowerSettings) { p.VoltageV = 99 }), "power.voltageV must be between 100 and 600"},
		{"voltage too high", with(func(p *PowerSettings) { p.VoltageV = 601 }), "power.voltageV must be between 100 and 600"},
		{"unknown phase", with(func(p *PowerSettings) { p.Phase = "two" }), `power.phase: unknown phase "two"`},
		{"power factor zero", with(func(p *PowerSettings) { p.PF = 0 }), "power.pf must be above 0 and at most 1"},
		{"power factor above one", with(func(p *PowerSettings) { p.PF = 1.01 }), "power.pf must be above 0 and at most 1"},
		{"usable fraction zero", with(func(p *PowerSettings) { p.UsableFraction = 0 }), "power.usableFraction must be above 0 and at most 1"},
		{"usable fraction of 100%", with(func(p *PowerSettings) { p.UsableFraction = 1 }), ""},
		{"usable fraction above 100%", with(func(p *PowerSettings) { p.UsableFraction = 1.2 }), "power.usableFraction must be above 0 and at most 1"},
		{"guideline zero", with(func(p *PowerSettings) { p.NormalFeedGuideline = 0 }), "power.normalFeedGuideline must be above 0 and at most 1"},
		{"PDU rating zero", with(func(p *PowerSettings) { p.DefaultPduRatingA = 0 }), "power.defaultPduRatingA must be above 0 and at most 1000"},
		{"PDU rating too big", with(func(p *PowerSettings) { p.DefaultPduRatingA = 1001 }), "power.defaultPduRatingA must be above 0 and at most 1000"},
		{"PoE efficiency zero", with(func(p *PowerSettings) { p.PoEEta = 0 }), "power.poeEta must be above 0 and at most 1"},
		{"PoE unknown fraction above 1", with(func(p *PowerSettings) { p.PoEUnknownFraction = 1.5 }), "power.poeUnknownFraction must be between 0 and 1"},
		{"PoE unknown fraction zero is allowed", with(func(p *PowerSettings) { p.PoEUnknownFraction = 0 }), ""},
		{"unknown factor class", with(func(p *PowerSettings) { p.Factors["toaster"] = PowerFactor{KNp: 1, KMax: 1} }), `power.factors: unknown class "toaster"`},
		{"factor above 1.5", with(func(p *PowerSettings) { p.Factors["server"] = PowerFactor{KNp: 2, KMax: 0.75} }), "power.factors.server.kNp must be between 0 and 1.5"},
		{"negative factor", with(func(p *PowerSettings) { p.Factors["server"] = PowerFactor{KNp: 0.5, KMax: -0.1} }), "power.factors.server.kMax must be between 0 and 1.5"},
		{"overlong source note", with(func(p *PowerSettings) {
			p.Factors["server"] = PowerFactor{KNp: 0.5, KMax: 0.5, Source: strings.Repeat("x", MaxSourceLen+1)}
		}), "power.factors.server.source is longer than"},
		{"power settings in a rack file", func(f *File) {
			f.Type, f.Rack, f.Racks, f.Links, f.PowerLinks = TypeRack, &f.Racks[0], nil, nil, nil
			f.Settings = &Settings{SlackMM: 300, RackGapMM: 1000, Power: full()}
		}, "settings: only a session file has settings"},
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

func TestPowerSettingsRoundTripAndKeepCableSettings(t *testing.T) {
	presets := testPresets(t)
	f := session([]Component{server()})
	f.Settings = &Settings{SlackMM: 450, RackGapMM: 2500, Power: &PowerSettings{
		VoltageV: 120, Phase: "Three-Wye", PF: 0.9, UsableFraction: 0.8, NormalFeedGuideline: 0.4, DefaultPduRatingA: 20,
		PoEEta: 0.93, PoEUnknownFraction: 0.5,
		Factors: map[string]PowerFactor{"firewall": {KNp: 0.5, KMax: 0.7, Source: "low confidence"}},
	}}
	out, errs := BuildExport(TypeSession, "", f, presets)
	if len(errs) > 0 {
		t.Fatal(errs)
	}
	s := out.Settings
	if s.SlackMM != 450 || s.RackGapMM != 2500 {
		t.Errorf("cable settings lost: %+v", s)
	}
	if s.Power == nil || s.Power.VoltageV != 120 || s.Power.Phase != "three-wye" || s.Power.Factors["firewall"].Source != "low confidence" {
		t.Errorf("power settings lost or not normalized: %+v", s.Power)
	}
	if _, errs := Validate(out, presets); len(errs) > 0 {
		t.Errorf("export does not re-validate: %v", errs)
	}
	// The input is not changed by normalization.
	if f.Settings.Power.Phase != "Three-Wye" {
		t.Errorf("Validate changed its input: %q", f.Settings.Power.Phase)
	}
}

func TestPDUPowerFields(t *testing.T) {
	presets := testPresets(t)
	withPDU := func(edit func(*PDU)) func(*File) {
		return func(f *File) {
			d := PDU{ID: "d1", Side: "left", C13: 8}
			edit(&d)
			f.Racks[0].PDUs = []PDU{d}
		}
	}
	tests := []struct {
		name    string
		edit    func(*File)
		wantErr string
	}{
		{"a PDU with no power fields", withPDU(func(*PDU) {}), ""},
		{"feed A", withPDU(func(d *PDU) { d.Feed = "A" }), ""},
		{"feed b is normalized", withPDU(func(d *PDU) { d.Feed = " b " }), ""},
		{"unknown feed", withPDU(func(d *PDU) { d.Feed = "C" }), `feed must be "A" or "B" (got "C")`},
		{"rating", withPDU(func(d *PDU) { d.RatingA = 30 }), ""},
		{"rating of 16 A", withPDU(func(d *PDU) { d.RatingA = 16 }), ""},
		{"negative rating", withPDU(func(d *PDU) { d.RatingA = -1 }), "ratingA must be above 0 and at most 1000"},
		{"huge rating", withPDU(func(d *PDU) { d.RatingA = 1001 }), "ratingA must be above 0 and at most 1000"},
		{"voltage override", withPDU(func(d *PDU) { d.VoltageV = 120 }), ""},
		{"voltage override out of range", withPDU(func(d *PDU) { d.VoltageV = 50 }), "voltageV must be between 100 and 600"},
		{"phase override", withPDU(func(d *PDU) { d.Phase = "three-delta" }), ""},
		{"unknown phase override", withPDU(func(d *PDU) { d.Phase = "two" }), `phase: unknown phase "two"`},
		{"explicit 100% rating", withPDU(func(d *PDU) { d.UsableFraction = 1 }), ""},
		{"usable share of 0.9", withPDU(func(d *PDU) { d.UsableFraction = 0.9 }), ""},
		{"usable share above 1", withPDU(func(d *PDU) { d.UsableFraction = 1.1 }), "usableFraction must be above 0 and at most 1"},
		{"negative usable share", withPDU(func(d *PDU) { d.UsableFraction = -0.2 }), "usableFraction must be above 0 and at most 1"},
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

func TestPDUPowerFieldsNormalizeAndRoundTrip(t *testing.T) {
	presets := testPresets(t)
	f := session([]Component{server()}, rack("r1", "Rack A", Placement{ID: "p1", ComponentID: "c1", StartU: 1}))
	f.Racks[0].PDUs = []PDU{{ID: "d1", Side: "left", C13: 8, Feed: " a ", RatingA: 30, Phase: "Single", UsableFraction: 1}}
	out, errs := BuildExport(TypeRack, "r1", f, presets)
	if len(errs) > 0 {
		t.Fatal(errs)
	}
	d := out.Rack.PDUs[0]
	if d.Feed != "A" || d.RatingA != 30 || d.Phase != "single" || d.UsableFraction != 1 {
		t.Errorf("PDU = %+v, want feed A, 30 A, single, usable 1", d)
	}
	raw, _ := json.Marshal(PDU{ID: "d2", Side: "right", C13: 1})
	for _, key := range []string{"feed", "ratingA", "voltageV", "phase", "usableFraction"} {
		if strings.Contains(string(raw), key) {
			t.Errorf("a PDU without %s must not write the key: %s", key, raw)
		}
	}
	if f.Racks[0].PDUs[0].Feed != " a " {
		t.Error("Validate changed its input")
	}
}
