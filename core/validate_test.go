package core

import (
	"fmt"
	"math"
	"reflect"
	"strings"
	"testing"
	"time"
)

func testPresets(t *testing.T) *Presets {
	t.Helper()
	p, err := LoadPresets(presetsJSON)
	if err != nil {
		t.Fatalf("LoadPresets: %v", err)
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

func link(id, pa string, a int, pb string, b int) Link {
	return Link{ID: id, A: LinkEnd{PlacementID: pa, Port: a}, B: LinkEnd{PlacementID: pb, Port: b}}
}

func power(id, placement, kind string, psu int, pduID string, outlet int) PowerLink {
	return PowerLink{ID: id, PSU: PSURef{PlacementID: placement, Kind: kind, Index: psu}, Outlet: OutletRef{PDUID: pduID, Index: outlet}}
}

func pdu(id, side string, c13, c19 int) PDU {
	return PDU{ID: id, Side: side, C13: c13, C19: c19}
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
	withPorts := func(gs ...PortGroup) func(*File) {
		return func(f *File) { f.Components[0].Ports = gs }
	}
	// withLinks adds p2 at U3 (c1 has 4 NICs) and the given links.
	withLinks := func(links ...Link) func(*File) {
		return func(f *File) {
			addPlacement("p2", 3)(f)
			f.Links = links
		}
	}
	withPDUs := func(pdus ...PDU) func(*File) {
		return func(f *File) { f.Racks[0].PDUs = pdus }
	}
	// withPower gives c1 (2 C13 PSUs) one C19 PSU too, mounts a PDU with
	// outlets C13, C19, C13 from the top, and adds the given cords.
	withPower := func(links ...PowerLink) func(*File) {
		return func(f *File) {
			f.Components[0].PSUsC19 = 1
			f.Racks[0].PDUs = []PDU{{ID: "d1", Side: "left", C13: 2, C19: 1, Outlets: []string{"c13", "c19", "c13"}}}
			f.PowerLinks = links
		}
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
		{"C19 PSUs", func(f *File) { f.Components[0].PSUsC19 = 2 }, ""},
		{"port groups", withPorts(
			PortGroup{Count: 24, Role: "downlink", Speed: "1G", Medium: "copper"},
			PortGroup{Count: 2, Role: "uplink", Speed: "10G", Medium: "fiber"},
			PortGroup{Count: 1, Role: "oob", OOB: "idrac", Speed: "1G"},
			PortGroup{Count: 1, Role: "oob", OOB: "serial"},
		), ""},
		{"port group without a count", withPorts(PortGroup{Role: "downlink"}), "ports[0]: count must be between 1 and 1024"},
		{"unknown port role", withPorts(PortGroup{Count: 1, Role: "sideways"}), `unknown role "sideways" (expected downlink, uplink, oob)`},
		{"out-of-band port without a type", withPorts(PortGroup{Count: 1, Role: "oob"}), `unknown out-of-band type ""`},
		{"out-of-band type on a downlink", withPorts(PortGroup{Count: 1, Role: "downlink", OOB: "ilo"}), "oob is only for out-of-band ports"},
		{"unknown speed", withPorts(PortGroup{Count: 1, Role: "downlink", Speed: "3G"}), `unknown speed "3G"`},
		{"unknown medium", withPorts(PortGroup{Count: 1, Role: "downlink", Medium: "carrier pigeon"}), `unknown medium "carrier pigeon"`},
		{"serial port with a speed", withPorts(PortGroup{Count: 1, Role: "oob", OOB: "serial", Speed: "1G"}), "a serial console port has no speed or medium"},
		{"too many ports in all", withPorts(PortGroup{Count: 1000, Role: "downlink"}, PortGroup{Count: 25, Role: "uplink"}),
			"ports add up to 1025, more than the limit of 1024"},
		{"too many port groups", func(f *File) {
			gs := make([]PortGroup, MaxPortGroups+1)
			for i := range gs {
				gs[i] = PortGroup{Count: 1, Role: "downlink"}
			}
			withPorts(gs...)(f)
		}, "17 port groups is more than the limit of 16"},
		{"link to an out-of-band port", func(f *File) {
			withPorts(PortGroup{Count: 4, Role: "downlink"}, PortGroup{Count: 1, Role: "oob", OOB: "serial"})(f)
			withLinks(link("l1", "p1", 5, "p2", 5))(f)
		}, ""},
		{"link past the last port group", func(f *File) {
			withPorts(PortGroup{Count: 2, Role: "downlink"})(f)
			withLinks(link("l1", "p1", 3, "p2", 1))(f)
		}, "links[0].a: port must be between 1 and 2"},
		{"negative C19 PSUs", func(f *File) { f.Components[0].PSUsC19 = -1 }, "psusC19 must be between 0 and 32"},
		{"too many PSUs in all", func(f *File) { f.Components[0].PSUs, f.Components[0].PSUsC19 = 20, 13 }, "together must be at most 32 (got 33)"},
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

		{"link", withLinks(link("l1", "p1", 1, "p2", 4)), ""},
		{"link between two ports of one unit", withLinks(link("l1", "p1", 1, "p1", 2)), ""},
		{"link in a rack file", func(f *File) { withLinks(link("l1", "p1", 1, "p2", 4))(f); asRackFile(f) }, ""},
		{"link across racks", func(f *File) {
			f.Racks = append(f.Racks, rack("r2", "Rack B", Placement{ID: "p2", ComponentID: "c1", StartU: 1}))
			f.Links = []Link{link("l1", "p1", 1, "p2", 1)}
		}, ""},
		{"link to another rack in a rack file", func(f *File) {
			asRackFile(f)
			f.Links = []Link{link("l1", "p1", 1, "p9", 1)}
		}, `links[0].b: placementId "p9" does not match any placement`},
		{"link port too high", withLinks(link("l1", "p1", 5, "p2", 1)), "links[0].a: port must be between 1 and 4"},
		{"link port zero", withLinks(link("l1", "p1", 1, "p2", 0)), "links[0].b: port must be between 1 and 4"},
		{"link to a unit without NICs", func(f *File) {
			f.Components = append(f.Components, Component{ID: "c2", Name: "Blank", HeightU: 1})
			f.Racks[0].Placements = append(f.Racks[0].Placements, Placement{ID: "p2", ComponentID: "c2", StartU: 3})
			f.Links = []Link{link("l1", "p1", 1, "p2", 1)}
		}, "Blank has no network ports"},
		{"link to itself", withLinks(link("l1", "p1", 2, "p1", 2)), "both ends are the same port"},
		{"port linked twice", withLinks(link("l1", "p1", 1, "p2", 1), link("l2", "p2", 2, "p1", 1)), `links[1]: port 1 of placement "p1" is already linked by links[0]`},
		{"duplicate link id", withLinks(link("l1", "p1", 1, "p2", 1), link("l1", "p1", 2, "p2", 2)), `links[1]: duplicate id "l1"`},
		{"link to something outside the plan", withLinks(Link{ID: "l1", A: LinkEnd{PlacementID: "p1", Port: 1}, B: LinkEnd{External: "ISP handoff"}}), ""},
		{"link with both ends outside the plan", withLinks(Link{ID: "l1", A: LinkEnd{External: "ISP"}, B: LinkEnd{External: "Room 2"}}),
			"links[0]: at least one end must be a port in the plan"},
		{"link end that's both a port and text", withLinks(Link{ID: "l1", A: LinkEnd{PlacementID: "p1", Port: 1}, B: LinkEnd{PlacementID: "p2", Port: 1, External: "ISP"}}),
			"links[0].b: an end is either in the plan or external text, not both"},
		{"external text too long", withLinks(Link{ID: "l1", A: LinkEnd{PlacementID: "p1", Port: 1}, B: LinkEnd{External: strings.Repeat("x", MaxNameLen+1)}}),
			"external is longer than 100 characters"},
		{"links in a components file", func(f *File) {
			f.Type, f.Racks = TypeComponents, nil
			f.Links = []Link{link("l1", "p1", 1, "p1", 2)}
		}, "cannot contain links"},

		{"power cords", withPower(power("w1", "p1", "c13", 1, "d1", 1), power("w2", "p1", "c13", 2, "d1", 3), power("w3", "p1", "c19", 1, "d1", 2)), ""},
		{"power cords in a rack file", func(f *File) { withPower(power("w1", "p1", "c13", 1, "d1", 1))(f); asRackFile(f) }, ""},
		{"power cord to the wrong outlet type", withPower(power("w1", "p1", "c13", 1, "d1", 2)), "powerLinks[0]: a C13 PSU can't plug into a C19 outlet"},
		{"power cord from a missing PSU", withPower(power("w1", "p1", "c13", 3, "d1", 1)), "powerLinks[0].psu: index must be between 1 and 2"},
		{"power cord from a PSU type it lacks", func(f *File) {
			withPower(power("w1", "p1", "c19", 1, "d1", 2))(f)
			f.Components[0].PSUsC19 = 0
		}, "Dell R750 has no C19 PSUs"},
		{"power cord with an unknown PSU kind", withPower(power("w1", "p1", "c20", 1, "d1", 1)), `kind must be "c13" or "c19" (got "c20")`},
		{"power cord to a missing outlet", withPower(power("w1", "p1", "c13", 1, "d1", 4)), "powerLinks[0].outlet: index must be between 1 and 3"},
		{"power cord to an unknown PDU", withPower(power("w1", "p1", "c13", 1, "d9", 1)), `pduId "d9" does not match any PDU`},
		{"power cord to an unknown placement", withPower(power("w1", "p9", "c13", 1, "d1", 1)), `placementId "p9" does not match any placement`},
		{"PSU plugged in twice", withPower(power("w1", "p1", "c13", 1, "d1", 1), power("w2", "p1", "c13", 1, "d1", 3)),
			`powerLinks[1]: C13 PSU 1 of placement "p1" is already plugged in by powerLinks[0]`},
		{"outlet used twice", withPower(power("w1", "p1", "c13", 1, "d1", 1), power("w2", "p1", "c13", 2, "d1", 1)),
			`powerLinks[1]: outlet 1 of PDU "d1" is already used by powerLinks[0]`},
		{"power cord id shared with a link", func(f *File) {
			withLinks(link("x1", "p1", 1, "p2", 1))(f)
			withPower(power("x1", "p1", "c13", 1, "d1", 1))(f)
		}, `powerLinks[0]: duplicate id "x1"`},
		{"power cords in a components file", func(f *File) {
			f.Type, f.Racks = TypeComponents, nil
			f.PowerLinks = []PowerLink{power("w1", "p1", "c13", 1, "d1", 1)}
		}, "cannot contain links"},
		{"PSU plugged into something outside the plan", withPower(PowerLink{ID: "w1", PSU: PSURef{PlacementID: "p1", Kind: "c19", Index: 1}, Outlet: OutletRef{External: "UPS 3"}}), ""},
		{"outlet powering something outside the plan", withPower(PowerLink{ID: "w1", PSU: PSURef{External: "Monitor"}, Outlet: OutletRef{PDUID: "d1", Index: 2}}), ""},
		{"power cord with both ends outside the plan", withPower(PowerLink{ID: "w1", PSU: PSURef{External: "Monitor"}, Outlet: OutletRef{External: "Wall"}}),
			"powerLinks[0]: at least one end must be in the plan"},
		{"default outlet order puts C19s first", func(f *File) {
			withPower(power("w1", "p1", "c19", 1, "d1", 1))(f)
			f.Racks[0].PDUs[0].Outlets = nil
		}, ""},
		{"power cords to two PDUs with different outlet orders", func(f *File) {
			withPower(power("w1", "p1", "c13", 1, "d1", 1), power("w2", "p1", "c19", 1, "d2", 1), power("w3", "p1", "c13", 2, "d1", 3))(f)
			f.Racks[0].PDUs = append(f.Racks[0].PDUs, PDU{ID: "d2", Side: "right", C13: 1, C19: 1})
		}, ""},
		{"second power cord to the wrong outlet type", withPower(power("w1", "p1", "c13", 1, "d1", 1), power("w2", "p1", "c13", 2, "d1", 2)),
			"powerLinks[1]: a C13 PSU can't plug into a C19 outlet"},

		{"PDUs", withPDUs(pdu("d1", "left", 24, 6), pdu("d2", "right", 0, 12)), ""},
		{"three PDUs a side", withPDUs(pdu("d1", "left", 1, 0), pdu("d2", "left", 1, 0), pdu("d3", "left", 1, 0)), ""},
		{"four PDUs on one side", withPDUs(pdu("d1", "left", 1, 0), pdu("d2", "left", 1, 0), pdu("d3", "left", 1, 0), pdu("d4", "left", 1, 0)),
			"racks[0] (Rack A): more than 3 PDUs on the left side"},
		{"PDU side", withPDUs(pdu("d1", "top", 1, 0)), `racks[0].pdus[0]: side must be "left" or "right" (got "top")`},
		{"PDU without outlets", withPDUs(pdu("d1", "left", 0, 0)), "needs at least one outlet"},
		{"too many C13 outlets", withPDUs(pdu("d1", "left", 65, 0)), "c13 must be between 0 and 64"},
		{"negative C19 outlets", withPDUs(pdu("d1", "right", 4, -1)), "c19 must be between 0 and 64"},
		{"PDU color", withPDUs(PDU{ID: "d1", Side: "left", C13: 1, Color: "#c0ffee"}), ""},
		{"descending outlet numbers", withPDUs(PDU{ID: "d1", Side: "left", C13: 4, Numbering: "descending", HideNumbers: true}), ""},
		{"unknown outlet numbering", withPDUs(PDU{ID: "d1", Side: "left", C13: 4, Numbering: "sideways"}), `numbering must be "ascending" or "descending" (got "sideways")`},
		{"bad PDU color", withPDUs(PDU{ID: "d1", Side: "left", C13: 1, Color: "red"}), `color "red" must be a hex color`},
		{"outlet order", withPDUs(PDU{ID: "d1", Side: "left", C13: 2, C19: 1, Outlets: []string{"c13", "c19", "c13"}}), ""},
		{"outlet order missing one", withPDUs(PDU{ID: "d1", Side: "left", C13: 2, C19: 1, Outlets: []string{"c13", "c19"}}),
			"outlets lists 1 C13 and 1 C19, but the PDU has 2 and 1"},
		{"outlet order with the wrong mix", withPDUs(PDU{ID: "d1", Side: "left", C13: 2, C19: 1, Outlets: []string{"c19", "c19", "c13"}}),
			"outlets lists 1 C13 and 2 C19"},
		{"unknown outlet type", withPDUs(PDU{ID: "d1", Side: "left", C13: 1, Outlets: []string{"nema"}}), `unknown outlet type "nema"`},
		{"PDU id reused in another rack", func(f *File) {
			withPDUs(pdu("d1", "left", 1, 0))(f)
			r := rack("r2", "Rack B")
			r.PDUs = []PDU{pdu("d1", "right", 1, 0)}
			f.Racks = append(f.Racks, r)
		}, `racks[1].pdus[0]: duplicate id "d1"`},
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

func TestOutletOrderRefusesOutOfRangeCounts(t *testing.T) {
	for _, d := range []PDU{
		{C13: math.MaxInt},
		{C19: math.MaxInt},
		{C13: math.MaxInt, C19: math.MaxInt}, // the sum wraps around to a negative
		{C13: MaxOutlets + 1},
		{C19: MaxOutlets + 1},
		{C13: -1, C19: 4},
		{C13: 4, C19: -1},
	} {
		if got := outletOrder(d); got != nil {
			t.Errorf("outletOrder(c13=%d, c19=%d) has %d outlets, want nil", d.C13, d.C19, len(got))
		}
	}
	if got := outletOrder(PDU{C13: MaxOutlets, C19: MaxOutlets}); len(got) != 2*MaxOutlets {
		t.Errorf("a PDU at the limit has %d outlets, want %d", len(got), 2*MaxOutlets)
	}
	if got := outletOrder(PDU{}); got == nil || len(got) != 0 {
		t.Errorf("a PDU with no outlets gives %#v, want an empty list", got)
	}
}

func TestPowerCordToPDUWithHugeOutletCount(t *testing.T) {
	f := session([]Component{server()}, rack("r1", "Rack A", Placement{ID: "p1", ComponentID: "c1", StartU: 1}))
	f.Racks[0].PDUs = []PDU{{ID: "d1", Side: "left", C19: math.MaxInt}}
	f.PowerLinks = []PowerLink{power("w1", "p1", "c13", 1, "d1", 1)}
	_, errs := Validate(f, testPresets(t))
	if !hasErr(errs, "c19 must be between 0 and 64") {
		t.Errorf("want the outlet count refused, got %v", errs)
	}
	// The PDU is already refused, so its cord adds nothing to the report.
	for _, e := range errs {
		if strings.HasPrefix(e, "powerLinks") {
			t.Errorf("unexpected cord error: %s", e)
		}
	}
}

// Every cord to a PDU used to list the PDU's outlets again, which cost time
// in proportion to cords times outlets.
func TestManyPowerCordsToOnePDUAreQuick(t *testing.T) {
	const entries, cords = 200_000, 10_000
	f := session([]Component{server()}, rack("r1", "Rack A", Placement{ID: "p1", ComponentID: "c1", StartU: 1}))
	d := PDU{ID: "d1", Side: "left", C13: MaxOutlets, Outlets: make([]string, entries)}
	for i := range d.Outlets {
		d.Outlets[i] = OutletC13
	}
	f.Racks[0].PDUs = []PDU{d}
	for i := range cords {
		f.PowerLinks = append(f.PowerLinks, power(fmt.Sprintf("w%d", i), "p1", "c13", 1, "d1", 1))
	}
	start := time.Now()
	_, errs := Validate(f, testPresets(t))
	if took := time.Since(start); took > 5*time.Second {
		t.Errorf("validating %d cords to one PDU took %v", cords, took)
	}
	if !hasErr(errs, "outlets lists 200000 C13 and 0 C19, but the PDU has 64 and 0") {
		t.Errorf("want the outlet list refused, got %v", errs)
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

func TestPortsSetNICs(t *testing.T) {
	c := server()
	c.NICs = 99 // ignored: the total of the port groups wins
	c.Ports = []PortGroup{{Count: 3, Role: " Downlink ", Speed: "10g", Medium: "Fiber"}, {Count: 1, Role: "oob", OOB: "iLO"}}
	norm, errs := Validate(session([]Component{c}), testPresets(t))
	if len(errs) > 0 {
		t.Fatalf("unexpected errors: %v", errs)
	}
	got := norm.Components[0]
	want := []PortGroup{{Count: 3, Role: "downlink", Speed: "10G", Medium: "fiber"}, {Count: 1, Role: "oob", OOB: "ilo"}}
	if got.NICs != 4 || !reflect.DeepEqual(got.Ports, want) {
		t.Errorf("nics = %d, ports = %+v; want 4, %+v", got.NICs, got.Ports, want)
	}
}

func TestPresetPorts(t *testing.T) {
	for _, c := range testPresets(t).List {
		if len(c.Ports) == 0 || c.Ports[0].Role == RoleOOB {
			t.Errorf("%s: data ports should come first, so links made before port groups keep their ports: %+v", c.Name, c.Ports)
		}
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
		}, PDUs: []PDU{{ID: " d1 ", Side: " Left ", Label: " A1 ", Color: " #ABCDEF", C13: 1, C19: 1, Outlets: []string{" C19", "c13 "}, Numbering: " Descending "}}},
	)
	f.Components[0].NICs = 1
	f.Links = []Link{link(" l1 ", " p1", 1, "p2 ", 1)}
	norm, errs := Validate(f, testPresets(t))
	if len(errs) > 0 {
		t.Fatalf("unexpected errors: %v", errs)
	}
	want := Component{ID: "c1", Name: "Box", Category: "other", Color: "#4b5563", HeightU: 1, NICs: 1,
		Ports: []PortGroup{{Count: 1, Role: RoleDownlink}}}
	if got := norm.Components[0]; !reflect.DeepEqual(got, want) {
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
	if want := (PDU{ID: "d1", Side: "left", Label: "A1", Color: "#abcdef", C13: 1, C19: 1, Outlets: []string{"c19", "c13"}, Numbering: "descending"}); !reflect.DeepEqual(r.PDUs[0], want) {
		t.Errorf("PDU = %+v, want %+v", r.PDUs[0], want)
	}
	if want := link("l1", "p1", 1, "p2", 1); norm.Links[0] != want {
		t.Errorf("link = %+v, want %+v", norm.Links[0], want)
	}
	if f.Racks[0].Placements[0].ID != "p2" || f.Racks[0].PDUs[0].Outlets[0] != " C19" {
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
	state.Links = []Link{
		link("l1", "p1", 1, "p2", 1), // within Rack A
		link("l2", "p1", 2, "p3", 1), // Rack A to Rack B
	}
	state.Racks[0].PDUs = []PDU{pdu("d1", "left", 4, 0)}
	state.PowerLinks = []PowerLink{
		power("w1", "p1", "c13", 1, "d1", 1), // within Rack A
		power("w2", "p3", "c13", 1, "d1", 2), // Rack B's server on Rack A's PDU
		{ID: "w3", PSU: PSURef{PlacementID: "p3", Kind: "c13", Index: 2}, Outlet: OutletRef{External: "UPS"}}, // Rack B, outside the plan
	}
	state.Links = append(state.Links, Link{ID: "l3", A: LinkEnd{PlacementID: "p1", Port: 3}, B: LinkEnd{External: "ISP"}}) // Rack A, outside the plan
	tests := []struct {
		scope     FileType
		rackID    string
		wantIDs   string
		wantRack  string // name of the single rack in a rack file
		wantRacks int    // number of racks in a session file
		wantLinks int
		wantPower int
	}{
		{TypeComponents, "", "c1,c2", "", 0, 0, 0},
		{TypeRack, "r1", "c1,preset:cisco-isr4331", "Rack A", 0, 2, 1},
		{TypeRack, "r2", "preset:hp-dl380-g6", "Rack B", 0, 0, 1},
		{TypeSession, "", "c1,c2,preset:cisco-isr4331,preset:hp-dl380-g6", "", 2, 3, 3},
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
			if len(out.Links) != tt.wantLinks {
				t.Errorf("links = %+v, want %d", out.Links, tt.wantLinks)
			}
			if len(out.PowerLinks) != tt.wantPower {
				t.Errorf("power links = %+v, want %d", out.PowerLinks, tt.wantPower)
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

func TestRoutesAndSettings(t *testing.T) {
	presets := testPresets(t)
	pt := func(rackID string, x, y float64) RoutePoint { return RoutePoint{Rack: rackID, X: x, Y: y} }
	base := func() File {
		f := session([]Component{server()},
			rack("r1", "Rack A", Placement{ID: "p1", ComponentID: "c1", StartU: 1}, Placement{ID: "p2", ComponentID: "c1", StartU: 3}),
			rack("r2", "Rack B"))
		f.Links = []Link{link("l1", "p1", 1, "p2", 1)}
		f.Racks[0].PDUs = []PDU{{ID: "d1", Side: "left", C13: 2}}
		f.PowerLinks = []PowerLink{power("w1", "p1", "c13", 1, "d1", 1)}
		return f
	}
	manyPoints := make([]RoutePoint, MaxRoutePoints+1)
	for i := range manyPoints {
		manyPoints[i] = pt("r1", 0, 0)
	}
	tests := []struct {
		name    string
		edit    func(*File)
		wantErr string
	}{
		{"no route is automatic", func(*File) {}, ""},
		{"manual link", func(f *File) { f.Links[0].Route = &Route{Points: []RoutePoint{pt("r1", -40, 300), pt("r1", -40, 900)}} }, ""},
		{"manual link with no points", func(f *File) { f.Links[0].Route = &Route{} }, ""},
		{"manual power cord", func(f *File) { f.PowerLinks[0].Route = &Route{Points: []RoutePoint{pt("r1", 520, 100)}} }, ""},
		{"point on another rack", func(f *File) { f.Links[0].Route = &Route{Points: []RoutePoint{pt("r2", 0, 0)}} }, ""},
		{"point on a missing rack", func(f *File) { f.Links[0].Route = &Route{Points: []RoutePoint{pt("r9", 0, 0)}} },
			`links[0].route.points[0]: rack "r9" does not match any rack`},
		{"power point on a missing rack", func(f *File) { f.PowerLinks[0].Route = &Route{Points: []RoutePoint{pt("", 0, 0)}} },
			`powerLinks[0].route.points[0]: rack "" does not match any rack`},
		{"point too far", func(f *File) { f.Links[0].Route = &Route{Points: []RoutePoint{pt("r1", MaxRouteMM+1, 0)}} },
			"links[0].route.points[0]: x must be between"},
		{"point below the floor limit", func(f *File) { f.Links[0].Route = &Route{Points: []RoutePoint{pt("r1", 0, -MaxRouteMM-1)}} },
			"links[0].route.points[0]: y must be between"},
		{"too many points", func(f *File) { f.Links[0].Route = &Route{Points: manyPoints} }, "more than the limit of 32"},
		{"settings", func(f *File) { f.Settings = &Settings{SlackMM: 0, RackGapMM: 2000} }, ""},
		{"negative slack", func(f *File) { f.Settings = &Settings{SlackMM: -1, RackGapMM: 1000} }, "settings: slackMm must be between 0 and 5000"},
		{"huge rack gap", func(f *File) { f.Settings = &Settings{SlackMM: 300, RackGapMM: 50001} }, "settings: rackGapMm must be between 0 and 50000"},
		{"settings in a rack file", func(f *File) {
			f.Type, f.Rack, f.Racks, f.Links, f.PowerLinks = TypeRack, &f.Racks[0], nil, nil, nil
			f.Settings = &Settings{SlackMM: 300, RackGapMM: 1000}
		}, "settings: only a session file has settings"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			f := base()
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

	t.Run("sessions get default settings", func(t *testing.T) {
		norm, errs := Validate(base(), presets)
		if len(errs) > 0 {
			t.Fatal(errs)
		}
		if norm.Settings == nil || *norm.Settings != (Settings{SlackMM: DefaultSlackMM, RackGapMM: DefaultRackGapMM}) {
			t.Errorf("settings = %+v, want the defaults", norm.Settings)
		}
	})
	t.Run("other files have none", func(t *testing.T) {
		f := base()
		f.Type, f.Racks, f.Links, f.PowerLinks = TypeComponents, nil, nil, nil
		norm, _ := Validate(f, presets)
		if norm.Settings != nil {
			t.Errorf("settings = %+v, want none", norm.Settings)
		}
	})
	t.Run("routes survive validation", func(t *testing.T) {
		f := base()
		route := &Route{Points: []RoutePoint{pt("r1", 12.5, 300)}}
		f.Links[0].Route, f.PowerLinks[0].Route = route, route
		norm, errs := Validate(f, presets)
		if len(errs) > 0 {
			t.Fatal(errs)
		}
		if !reflect.DeepEqual(norm.Links[0].Route, route) || !reflect.DeepEqual(norm.PowerLinks[0].Route, route) {
			t.Errorf("routes = %+v, %+v, want %+v", norm.Links[0].Route, norm.PowerLinks[0].Route, route)
		}
	})
	t.Run("version 3 sessions upgrade", func(t *testing.T) {
		f := base()
		f.Version = 3
		norm, errs := Validate(f, presets)
		if len(errs) > 0 {
			t.Fatal(errs)
		}
		if norm.Version != FormatVersion || norm.Links[0].Route != nil || norm.Settings == nil {
			t.Errorf("version %d, route %+v, settings %+v", norm.Version, norm.Links[0].Route, norm.Settings)
		}
	})
	t.Run("export keeps routes and settings", func(t *testing.T) {
		f := base()
		f.Links[0].Route = &Route{Points: []RoutePoint{pt("r1", 0, 300)}}
		f.Settings = &Settings{SlackMM: 150, RackGapMM: 1200}
		out, errs := BuildExport(TypeSession, "", f, presets)
		if len(errs) > 0 {
			t.Fatal(errs)
		}
		if out.Links[0].Route == nil || out.Settings == nil || out.Settings.RackGapMM != 1200 {
			t.Errorf("links %+v, settings %+v", out.Links, out.Settings)
		}
		rackOut, errs := BuildExport(TypeRack, "r1", f, presets)
		if len(errs) > 0 {
			t.Fatal(errs)
		}
		if rackOut.Links[0].Route == nil || rackOut.Settings != nil {
			t.Errorf("rack file: links %+v, settings %+v", rackOut.Links, rackOut.Settings)
		}
	})
}

// A long string in the file ends up in the path of every error about it, so
// errors must be shortened or one request would fan out into a huge response.
func TestErrorsStayShortWhateverTheFileSays(t *testing.T) {
	f := session([]Component{server()}, rack("r1", "Rack A"))
	f.Racks[0].PDUs = []PDU{{ID: "d1", Label: strings.Repeat("x", 1<<20), Side: "x", Numbering: "x", Color: "zz", Feed: "x", RatingA: -1, Phase: "x"}}
	_, errs := Validate(f, testPresets(t))
	if len(errs) < 3 {
		t.Fatalf("want several errors, got %v", errs)
	}
	total := 0
	for _, e := range errs {
		if n := len(e); n > MaxErrorLen+len("…") {
			t.Errorf("error is %d bytes long, want at most %d", n, MaxErrorLen+len("…"))
		}
		total += len(e)
	}
	if total > 64<<10 {
		t.Errorf("all errors together are %d bytes", total)
	}
}
