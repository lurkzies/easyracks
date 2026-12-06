package core

import (
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"sort"
	"strings"
	"unicode/utf8"
)

const maxErrors = 50

var colorRe = regexp.MustCompile(`^#[0-9a-f]{6}$`)

// Presets are the built-in, read-only component definitions.
type Presets struct {
	List []Component
	byID map[string]Component
}

// Get returns the built-in component with the given ID.
func (p *Presets) Get(id string) (Component, bool) {
	c, ok := p.byID[id]
	return c, ok
}

// LoadPresets parses and validates a presets file.
func LoadPresets(data []byte) (*Presets, error) {
	var f File
	if err := json.Unmarshal(data, &f); err != nil {
		return nil, err
	}
	if f.Type != TypeComponents {
		return nil, fmt.Errorf("type must be %q, got %q", TypeComponents, f.Type)
	}
	// Validate against an empty preset set so every entry is checked rather than skipped.
	norm, errs := Validate(f, &Presets{})
	if len(errs) > 0 {
		return nil, fmt.Errorf("invalid: %s", strings.Join(errs, "; "))
	}
	p := &Presets{List: norm.Components, byID: map[string]Component{}}
	for _, c := range p.List {
		p.byID[c.ID] = c
	}
	return p, nil
}

type validator struct {
	errs []string
	// Rack, placement, PDU and link IDs must be unique across the whole file.
	rackIDs, placementIDs, pduIDs, linkIDs map[string]bool
	// placed maps each placement whose component is known to that component,
	// and pdus each PDU ID to its PDU, so links can check their ends.
	placed map[string]Component
	pdus   map[string]PDU
	// orders caches outletOrder by PDU ID, so a PDU's outlets are listed once
	// however many cords end on it.
	orders map[string][]string
}

// shorten cuts a message to MaxErrorLen bytes, on a character boundary. Paths
// and messages can contain strings from the file, so without a cut a few
// megabytes of input would be repeated in every error about them.
func shorten(msg string) string {
	if len(msg) <= MaxErrorLen {
		return msg
	}
	cut := MaxErrorLen
	for cut > 0 && !utf8.RuneStart(msg[cut]) {
		cut--
	}
	return msg[:cut] + "…"
}

func (v *validator) addf(path, format string, args ...any) {
	switch {
	case len(v.errs) < maxErrors:
		v.errs = append(v.errs, shorten(path+": "+fmt.Sprintf(format, args...)))
	case len(v.errs) == maxErrors:
		v.errs = append(v.errs, "too many errors; stopped checking")
	}
}

func (v *validator) id(path, id string) {
	if id == "" {
		v.addf(path, "id is required")
	} else if len(id) > MaxIDLen {
		v.addf(path, "id is longer than %d characters", MaxIDLen)
	}
}

// unique records id in seen and reports it if it was already there.
func (v *validator) unique(path, id string, seen map[string]bool) {
	if id == "" {
		return
	}
	if seen[id] {
		v.addf(path, "duplicate id %q", id)
	}
	seen[id] = true
}

func (v *validator) text(path, field, s string, required bool, max int) {
	if required && s == "" {
		v.addf(path, "%s is required", field)
	} else if utf8.RuneCountInString(s) > max {
		v.addf(path, "%s is longer than %d characters", field, max)
	}
}

func (v *validator) intRange(path, field string, n, min, max int) {
	if n < min || n > max {
		v.addf(path, "%s must be between %d and %d (got %d)", field, min, max, n)
	}
}

// Validate checks f and returns a normalized copy in the current format; f
// itself is not modified. Components whose ID matches a preset are dropped
// from the result, because the built-in definition always wins over a copy
// carried in a file.
func Validate(f File, presets *Presets) (File, []string) {
	v := &validator{
		rackIDs: map[string]bool{}, placementIDs: map[string]bool{}, pduIDs: map[string]bool{}, linkIDs: map[string]bool{},
		placed: map[string]Component{}, pdus: map[string]PDU{}, orders: map[string][]string{},
	}
	out := File{Type: f.Type, Version: FormatVersion, Components: []Component{}}

	switch f.Type {
	case TypeComponents, TypeRack, TypeSession:
	case "":
		v.addf("type", "missing (expected components, rack, or session)")
	default:
		v.addf("type", "unknown file type %q (expected components, rack, or session)", f.Type)
	}
	switch {
	case f.Version == 0:
		v.addf("version", "missing")
	case f.Version < 0:
		v.addf("version", "must be positive")
	case f.Version > FormatVersion:
		v.addf("version", "%d is newer than this app supports (%d)", f.Version, FormatVersion)
	}
	if len(v.errs) > 0 {
		return out, v.errs
	}

	defs := map[string]Component{}
	for _, p := range presets.List {
		defs[p.ID] = p
	}
	componentIDs := map[string]bool{}
	for i, c := range f.Components {
		c = normalizeComponent(c)
		path := fmt.Sprintf("components[%d]", i)
		if c.Name != "" {
			path += fmt.Sprintf(" (%s)", c.Name)
		}
		v.unique(path, c.ID, componentIDs)
		if _, ok := presets.Get(c.ID); ok {
			continue
		}
		v.component(path, c)
		out.Components = append(out.Components, c)
		if c.ID != "" {
			defs[c.ID] = c
		}
	}

	switch f.Type {
	case TypeComponents:
		if f.Rack != nil || len(f.Racks) > 0 {
			v.addf("rack", "a components file cannot contain racks")
		}
		if len(f.Links) > 0 || len(f.PowerLinks) > 0 {
			v.addf("links", "a components file cannot contain links")
		}
	case TypeRack:
		if len(f.Racks) > 0 {
			v.addf("racks", `a rack file holds one rack, under "rack"`)
		}
		if f.Rack == nil {
			v.addf("rack", "missing")
		} else {
			r := v.rack("rack", *f.Rack, defs)
			out.Rack = &r
		}
	case TypeSession:
		racks := f.Racks
		if f.Rack != nil {
			// Version 1 sessions held a single rack; upgrade them.
			if f.Version == 1 && len(f.Racks) == 0 {
				racks = []Rack{*f.Rack}
			} else {
				v.addf("rack", `sessions list their racks under "racks"`)
			}
		}
		if len(racks) > MaxRacks {
			v.addf("racks", "%d racks is more than the limit of %d", len(racks), MaxRacks)
		}
		out.Racks = make([]Rack, 0, len(racks))
		for i, r := range racks {
			out.Racks = append(out.Racks, v.rack(fmt.Sprintf("racks[%d]", i), r, defs))
		}
	}
	switch {
	case f.Type == TypeSession:
		out.Settings = v.settings(f.Settings)
	case f.Settings != nil:
		v.addf("settings", "only a session file has settings")
	}
	if f.Type != TypeComponents && len(f.Links) > 0 {
		out.Links = v.links(f.Links)
	}
	if f.Type != TypeComponents && len(f.PowerLinks) > 0 {
		out.PowerLinks = v.powerLinks(f.PowerLinks)
	}
	return out, v.errs
}

// ports checks a component's port groups. NICs is their total, set by normalizeComponent.
func (v *validator) ports(path string, c Component) {
	if len(c.Ports) == 0 {
		v.intRange(path, "nics", c.NICs, 0, MaxNICs)
		return
	}
	if len(c.Ports) > MaxPortGroups {
		v.addf(path, "%d port groups is more than the limit of %d", len(c.Ports), MaxPortGroups)
	}
	if c.NICs > MaxNICs {
		v.addf(path, "ports add up to %d, more than the limit of %d", c.NICs, MaxNICs)
	}
	for i, g := range c.Ports {
		gpath := fmt.Sprintf("%s.ports[%d]", path, i)
		v.intRange(gpath, "count", g.Count, 1, MaxNICs)
		switch {
		case !hasOption(portRoles, g.Role):
			v.addf(gpath, "unknown role %q (expected %s)", g.Role, optionIDs(portRoles))
		case g.Role == RoleOOB && !hasOption(oobTypes, g.OOB):
			v.addf(gpath, "unknown out-of-band type %q (expected %s)", g.OOB, optionIDs(oobTypes))
		case g.Role != RoleOOB && g.OOB != "":
			v.addf(gpath, "oob is only for out-of-band ports")
		}
		if g.Speed != "" && !hasOption(portSpeeds, g.Speed) {
			v.addf(gpath, "unknown speed %q (expected %s)", g.Speed, optionIDs(portSpeeds))
		}
		if g.Medium != "" && !hasOption(portMedia, g.Medium) {
			v.addf(gpath, "unknown medium %q (expected %s)", g.Medium, optionIDs(portMedia))
		}
		if g.OOB == OOBSerial && (g.Speed != "" || g.Medium != "") {
			v.addf(gpath, "a serial console port has no speed or medium")
		}
	}
}

func (v *validator) component(path string, c Component) {
	v.id(path, c.ID)
	v.text(path, "name", c.Name, true, MaxNameLen)
	if _, ok := findCategory(c.Category); !ok {
		v.addf(path, "unknown category %q", c.Category)
	}
	if !colorRe.MatchString(c.Color) {
		v.addf(path, "color %q must be a hex color like #1a2b3c", c.Color)
	}
	v.intRange(path, "heightU", c.HeightU, 1, MaxRackU)
	v.ports(path, c)
	v.intRange(path, "psus", c.PSUs, 0, MaxPSUs)
	v.intRange(path, "psusC19", c.PSUsC19, 0, MaxPSUs)
	if c.PSUs >= 0 && c.PSUsC19 >= 0 && c.PSUs+c.PSUsC19 > MaxPSUs {
		v.addf(path, "psus and psusC19 together must be at most %d (got %d)", MaxPSUs, c.PSUs+c.PSUsC19)
	}
	v.intRange(path, "powerW", c.PowerW, 0, MaxPowerW)
	v.powerSpec(path, c.Power)
}

// powerSpec checks a component's power details. A nil spec is the default and always valid.
func (v *validator) powerSpec(path string, p *PowerSpec) {
	if p == nil {
		return
	}
	v.option(path+".power.class", "class", p.Class, powerClasses)
	v.option(path+".power.type", "type", p.Type, powerTypes)
	v.option(path+".power.typicalSource", "source", p.TypicalSource, powerSources)
	v.watts(path, "power.typicalW", p.TypicalW)
	if p.PF != 0 && !(p.PF > 0 && p.PF <= 1) {
		v.addf(path, "power.pf must be above 0 and at most 1 (got %v)", p.PF)
	}
	if p.PoE == nil {
		return
	}
	if p.Class != ClassPoESwitch {
		v.addf(path, "power.poe: only the poe-switch class has PoE details")
	}
	if !(p.PoE.BudgetW > 0) || p.PoE.BudgetW > MaxPowerW {
		v.addf(path, "power.poe.budgetW must be above 0 and at most %d (got %v)", MaxPowerW, p.PoE.BudgetW)
	}
	v.watts(path, "power.poe.baseMaxW", p.PoE.BaseMaxW)
	v.watts(path, "power.poe.baseTypW", p.PoE.BaseTypW)
	if p.PoE.ExpectedPdW != nil {
		v.watts(path, "power.poe.expectedPdW", *p.PoE.ExpectedPdW)
	}
}

// placementPower checks the power overrides of one placement.
func (v *validator) placementPower(path string, p *PlacementPower) {
	if p == nil {
		return
	}
	v.option(path+".power.typicalSource", "source", p.TypicalSource, powerSources)
	v.watts(path, "power.typicalW", p.TypicalW)
	if p.ExpectedPdW != nil {
		v.watts(path+".power", "expectedPdW", *p.ExpectedPdW)
	}
}

// option checks that value (when not empty) is one of opts.
func (v *validator) option(path, what, value string, opts []PortOption) {
	if value != "" && !hasOption(opts, value) {
		v.addf(path, "unknown %s %q (expected %s)", what, value, optionIDs(opts))
	}
}

// watts checks a wattage that may be a fraction: finite, from 0 to MaxPowerW.
func (v *validator) watts(path, field string, w float64) {
	if math.IsNaN(w) || w < 0 || w > MaxPowerW {
		v.addf(path, "%s must be between 0 and %d (got %v)", field, MaxPowerW, w)
	}
}

// rack checks one rack and returns its normalized form, placements sorted by
// position. path is "rack" or "racks[i]"; it prefixes every error.
func (v *validator) rack(path string, r Rack, defs map[string]Component) Rack {
	r = normalizeRack(r)
	at := path
	if r.Name != "" {
		at += fmt.Sprintf(" (%s)", r.Name)
	}
	v.id(at, r.ID)
	v.unique(at, r.ID, v.rackIDs)
	v.text(at, "name", r.Name, true, MaxNameLen)
	v.intRange(at, "heightU", r.HeightU, 1, MaxRackU)
	rackOK := r.HeightU >= 1 && r.HeightU <= MaxRackU

	// occupied[u] holds the index+1 of the placement mounted at U u (0 = free).
	var occupied []int
	if rackOK {
		occupied = make([]int, r.HeightU+1)
	}
	for i, p := range r.Placements {
		ppath := fmt.Sprintf("%s.placements[%d]", path, i)
		if p.Label != "" {
			ppath += fmt.Sprintf(" (%s)", p.Label)
		}
		v.id(ppath, p.ID)
		v.unique(ppath, p.ID, v.placementIDs)
		v.text(ppath, "label", p.Label, false, MaxLabelLen)
		v.placementPower(ppath, p.Power)

		def, ok := defs[p.ComponentID]
		if !ok {
			v.addf(ppath, "componentId %q does not match any component", p.ComponentID)
			continue
		}
		if p.ID != "" {
			v.placed[p.ID] = def
		}
		if !rackOK || def.HeightU < 1 || def.HeightU > MaxRackU {
			continue // already reported; geometry can't be checked
		}
		top := p.StartU + def.HeightU - 1
		if p.StartU < 1 || top > r.HeightU {
			v.addf(ppath, "%s (%dU) at U%d does not fit in a %dU rack", def.Name, def.HeightU, p.StartU, r.HeightU)
			continue
		}
		overlap := false
		for u := p.StartU; u <= top; u++ {
			if other := occupied[u]; other != 0 {
				v.addf(ppath, "overlaps %s.placements[%d] at U%d", path, other-1, u)
				overlap = true
				break
			}
		}
		if !overlap {
			for u := p.StartU; u <= top; u++ {
				occupied[u] = i + 1
			}
		}
	}
	sort.SliceStable(r.Placements, func(i, j int) bool {
		return r.Placements[i].StartU < r.Placements[j].StartU
	})

	perSide := map[string]int{}
	for i, d := range r.PDUs {
		dpath := fmt.Sprintf("%s.pdus[%d]", path, i)
		if d.Label != "" {
			dpath += fmt.Sprintf(" (%s)", d.Label)
		}
		v.id(dpath, d.ID)
		v.unique(dpath, d.ID, v.pduIDs)
		if d.ID != "" {
			v.pdus[d.ID] = d
		}
		v.text(dpath, "label", d.Label, false, MaxLabelLen)
		switch d.Side {
		case SideLeft, SideRight:
			if perSide[d.Side]++; perSide[d.Side] == MaxPDUsPerSide+1 {
				v.addf(at, "more than %d PDUs on the %s side", MaxPDUsPerSide, d.Side)
			}
		default:
			v.addf(dpath, "side must be %q or %q (got %q)", SideLeft, SideRight, d.Side)
		}
		v.intRange(dpath, "c13", d.C13, 0, MaxOutlets)
		v.intRange(dpath, "c19", d.C19, 0, MaxOutlets)
		if d.C13 == 0 && d.C19 == 0 {
			v.addf(dpath, "needs at least one outlet")
		}
		switch d.Numbering {
		case "", NumberAscending, NumberDescending:
		default:
			v.addf(dpath, "numbering must be %q or %q (got %q)", NumberAscending, NumberDescending, d.Numbering)
		}
		if d.Color != "" && !colorRe.MatchString(d.Color) {
			v.addf(dpath, "color %q must be a hex color like #1a2b3c", d.Color)
		}
		v.outlets(dpath, d)
		v.pduPower(dpath, d)
	}
	return r
}

// pduPower checks a PDU's optional electrical details.
func (v *validator) pduPower(path string, d PDU) {
	switch d.Feed {
	case "", FeedA, FeedB:
	default:
		v.addf(path, "feed must be %q or %q (got %q)", FeedA, FeedB, d.Feed)
	}
	if d.RatingA != 0 && !(d.RatingA > 0 && d.RatingA <= 1000) {
		v.addf(path, "ratingA must be above 0 and at most 1000 (got %v)", d.RatingA)
	}
	if d.VoltageV != 0 && !(d.VoltageV >= 100 && d.VoltageV <= 600) {
		v.addf(path, "voltageV must be between 100 and 600 (got %v)", d.VoltageV)
	}
	v.option(path+".phase", "phase", d.Phase, powerPhases)
	if d.UsableFraction != 0 && !(d.UsableFraction > 0 && d.UsableFraction <= 1) {
		v.addf(path, "usableFraction must be above 0 and at most 1 (got %v)", d.UsableFraction)
	}
}

// outlets checks that a PDU's outlet order, if it has one, lists exactly its outlets.
func (v *validator) outlets(path string, d PDU) {
	if len(d.Outlets) == 0 {
		return
	}
	n := map[string]int{}
	for _, o := range d.Outlets {
		if o != OutletC13 && o != OutletC19 {
			v.addf(path, "outlets: unknown outlet type %q (expected %q or %q)", o, OutletC13, OutletC19)
			return
		}
		n[o]++
	}
	if n[OutletC13] != d.C13 || n[OutletC19] != d.C19 {
		v.addf(path, "outlets lists %d C13 and %d C19, but the PDU has %d and %d",
			n[OutletC13], n[OutletC19], d.C13, d.C19)
	}
}

// links checks the network links against the placements recorded while
// checking racks, and returns them normalized. Each NIC takes one cable.
func (v *validator) links(links []Link) []Link {
	used := map[LinkEnd]int{} // NIC -> index of the link using it
	out := make([]Link, 0, len(links))
	for i, l := range links {
		l = normalizeLink(l)
		path := fmt.Sprintf("links[%d]", i)
		v.id(path, l.ID)
		v.unique(path, l.ID, v.linkIDs)
		extA := v.external(path+".a", l.A.External, l.A.PlacementID != "" || l.A.Port != 0)
		extB := v.external(path+".b", l.B.External, l.B.PlacementID != "" || l.B.Port != 0)
		okA := !extA && v.linkEnd(path+".a", l.A)
		okB := !extB && v.linkEnd(path+".b", l.B)
		switch {
		case extA && extB:
			v.addf(path, "at least one end must be a port in the plan")
		case l.A == l.B:
			if okA {
				v.addf(path, "both ends are the same port")
			}
		default:
			for _, e := range []struct {
				end LinkEnd
				ok  bool
			}{{l.A, okA}, {l.B, okB}} {
				if !e.ok {
					continue
				}
				if other, taken := used[e.end]; taken {
					v.addf(path, "port %d of placement %q is already linked by links[%d]", e.end.Port, e.end.PlacementID, other)
				} else {
					used[e.end] = i
				}
			}
		}
		v.route(path+".route", l.Route)
		out = append(out, l)
	}
	return out
}

// settings checks the cable-length settings, filling in the defaults when a
// session has none.
func (v *validator) settings(s *Settings) *Settings {
	if s == nil {
		return &Settings{SlackMM: DefaultSlackMM, RackGapMM: DefaultRackGapMM}
	}
	v.intRange("settings", "slackMm", s.SlackMM, 0, MaxSlackMM)
	v.intRange("settings", "rackGapMm", s.RackGapMM, 0, MaxRackGapMM)
	out := *s
	out.Power = v.powerSettings(s.Power)
	return &out
}

// powerSettings checks the electrical settings and returns a normalized copy.
// A nil value stays nil: the app supplies the defaults.
func (v *validator) powerSettings(p *PowerSettings) *PowerSettings {
	if p == nil {
		return nil
	}
	out := *p
	out.Phase = strings.ToLower(strings.TrimSpace(p.Phase))
	if !(p.VoltageV >= 100 && p.VoltageV <= 600) {
		v.addf("settings", "power.voltageV must be between 100 and 600 (got %v)", p.VoltageV)
	}
	v.option("settings.power.phase", "phase", out.Phase, powerPhases)
	if out.Phase == "" {
		v.addf("settings.power.phase", "missing (expected %s)", optionIDs(powerPhases))
	}
	fraction := func(name string, x, max float64) {
		if !(x > 0 && x <= max) {
			v.addf("settings", "power.%s must be above 0 and at most %v (got %v)", name, max, x)
		}
	}
	fraction("pf", p.PF, 1)
	fraction("usableFraction", p.UsableFraction, 1)
	fraction("normalFeedGuideline", p.NormalFeedGuideline, 1)
	fraction("defaultPduRatingA", p.DefaultPduRatingA, 1000)
	fraction("poeEta", p.PoEEta, 1)
	if !(p.PoEUnknownFraction >= 0 && p.PoEUnknownFraction <= 1) {
		v.addf("settings", "power.poeUnknownFraction must be between 0 and 1 (got %v)", p.PoEUnknownFraction)
	}
	if len(p.Factors) > 0 {
		out.Factors = make(map[string]PowerFactor, len(p.Factors))
		classes := make([]string, 0, len(p.Factors))
		for class := range p.Factors {
			classes = append(classes, class)
		}
		sort.Strings(classes) // stable error order
		for _, class := range classes {
			f := p.Factors[class]
			if !hasOption(powerClasses, class) {
				v.addf("settings", "power.factors: unknown class %q (expected %s)", class, optionIDs(powerClasses))
				continue
			}
			for _, k := range []struct {
				name string
				x    float64
			}{{"kNp", f.KNp}, {"kMax", f.KMax}} {
				if !(k.x >= 0 && k.x <= 1.5) {
					v.addf("settings", "power.factors.%s.%s must be between 0 and 1.5 (got %v)", class, k.name, k.x)
				}
			}
			f.Source = strings.TrimSpace(f.Source)
			if utf8.RuneCountInString(f.Source) > MaxSourceLen {
				v.addf("settings", "power.factors.%s.source is longer than %d characters", class, MaxSourceLen)
			}
			out.Factors[class] = f
		}
	}
	return &out
}

// route checks the waypoints of a manual route: each sits on a rack of the
// file and within sane bounds. A nil route is automatic and always valid.
func (v *validator) route(path string, r *Route) {
	if r == nil {
		return
	}
	if len(r.Points) > MaxRoutePoints {
		v.addf(path, "%d points is more than the limit of %d", len(r.Points), MaxRoutePoints)
		return
	}
	for i, p := range r.Points {
		pp := fmt.Sprintf("%s.points[%d]", path, i)
		if !v.rackIDs[p.Rack] {
			v.addf(pp, "rack %q does not match any rack", p.Rack)
		}
		for _, c := range []struct {
			name string
			val  float64
		}{{"x", p.X}, {"y", p.Y}} {
			if math.IsNaN(c.val) || math.Abs(c.val) > MaxRouteMM {
				v.addf(pp, "%s must be between %d and %d", c.name, -MaxRouteMM, MaxRouteMM)
			}
		}
	}
}

// powerLinks checks the power cords against the placements and PDUs recorded
// while checking racks, and returns them normalized. Each PSU and each outlet
// takes one cord, and a PSU only plugs into an outlet of its own type.
func (v *validator) powerLinks(links []PowerLink) []PowerLink {
	psus := map[PSURef]int{}       // PSU -> index of the cord using it
	outlets := map[OutletRef]int{} // outlet -> index of the cord using it
	out := make([]PowerLink, 0, len(links))
	for i, l := range links {
		l = normalizePowerLink(l)
		path := fmt.Sprintf("powerLinks[%d]", i)
		v.id(path, l.ID)
		v.unique(path, l.ID, v.linkIDs)
		extPSU := v.external(path+".psu", l.PSU.External, l.PSU.PlacementID != "" || l.PSU.Kind != "" || l.PSU.Index != 0)
		extOutlet := v.external(path+".outlet", l.Outlet.External, l.Outlet.PDUID != "" || l.Outlet.Index != 0)
		if extPSU && extOutlet {
			v.addf(path, "at least one end must be in the plan")
		}
		okPSU := !extPSU && v.psu(path+".psu", l.PSU)
		kind, okOutlet := "", false
		if !extOutlet {
			kind, okOutlet = v.outlet(path+".outlet", l.Outlet)
		}
		if okPSU && okOutlet && kind != l.PSU.Kind {
			v.addf(path, "a %s PSU can't plug into a %s outlet", strings.ToUpper(l.PSU.Kind), strings.ToUpper(kind))
		}
		if okPSU {
			if other, taken := psus[l.PSU]; taken {
				v.addf(path, "%s PSU %d of placement %q is already plugged in by powerLinks[%d]",
					strings.ToUpper(l.PSU.Kind), l.PSU.Index, l.PSU.PlacementID, other)
			} else {
				psus[l.PSU] = i
			}
		}
		if okOutlet {
			if other, taken := outlets[l.Outlet]; taken {
				v.addf(path, "outlet %d of PDU %q is already used by powerLinks[%d]", l.Outlet.Index, l.Outlet.PDUID, other)
			} else {
				outlets[l.Outlet] = i
			}
		}
		v.route(path+".route", l.Route)
		out = append(out, l)
	}
	return out
}

func (v *validator) psu(path string, r PSURef) bool {
	def, ok := v.placed[r.PlacementID]
	if !ok {
		v.addf(path, "placementId %q does not match any placement", r.PlacementID)
		return false
	}
	var n int
	switch r.Kind {
	case OutletC13:
		n = def.PSUs
	case OutletC19:
		n = def.PSUsC19
	default:
		v.addf(path, "kind must be %q or %q (got %q)", OutletC13, OutletC19, r.Kind)
		return false
	}
	switch {
	case n <= 0:
		v.addf(path, "%s has no %s PSUs", def.Name, strings.ToUpper(r.Kind))
	case r.Index < 1 || r.Index > n:
		v.addf(path, "index must be between 1 and %d for %s's %s PSUs (got %d)", n, def.Name, strings.ToUpper(r.Kind), r.Index)
	default:
		return true
	}
	return false
}

// outlet checks an outlet reference and returns the outlet's type.
func (v *validator) outlet(path string, r OutletRef) (string, bool) {
	d, ok := v.pdus[r.PDUID]
	if !ok {
		v.addf(path, "pduId %q does not match any PDU", r.PDUID)
		return "", false
	}
	order, done := v.orders[r.PDUID]
	if !done {
		order = outletOrder(d)
		v.orders[r.PDUID] = order
	}
	if order == nil {
		return "", false // the PDU's outlet counts are out of range, which is reported with the PDU
	}
	if r.Index < 1 || r.Index > len(order) {
		v.addf(path, "index must be between 1 and %d (got %d)", len(order), r.Index)
		return "", false
	}
	return order[r.Index-1], true
}

// outletOrder returns a PDU's outlet types from top to bottom: its own order
// if that lists exactly its outlets, otherwise the C19s and then the C13s.
// It returns nil, not an empty list, when either count is outside 0 to
// MaxOutlets, so a count read from a file can't make it allocate without limit.
func outletOrder(d PDU) []string {
	if d.C13 < 0 || d.C13 > MaxOutlets || d.C19 < 0 || d.C19 > MaxOutlets {
		return nil
	}
	n := map[string]int{}
	for _, o := range d.Outlets {
		n[o]++
	}
	if len(d.Outlets) > 0 && n[OutletC13] == d.C13 && n[OutletC19] == d.C19 && len(d.Outlets) == d.C13+d.C19 {
		return d.Outlets
	}
	order := make([]string, 0, max(d.C13, 0)+max(d.C19, 0))
	for range max(d.C19, 0) {
		order = append(order, OutletC19)
	}
	for range max(d.C13, 0) {
		order = append(order, OutletC13)
	}
	return order
}

// external checks an end given as text, naming something outside the plan,
// and reports whether it is one. named says whether the end also names
// something in the plan, which it can't do as well.
func (v *validator) external(path, text string, named bool) bool {
	if text == "" {
		return false
	}
	if named {
		v.addf(path, "an end is either in the plan or external text, not both")
	}
	v.text(path, "external", text, true, MaxNameLen)
	return true
}

func (v *validator) linkEnd(path string, e LinkEnd) bool {
	def, ok := v.placed[e.PlacementID]
	switch {
	case !ok:
		v.addf(path, "placementId %q does not match any placement", e.PlacementID)
	case def.NICs == 0:
		v.addf(path, "%s has no network ports to link", def.Name)
	case e.Port < 1 || e.Port > def.NICs:
		v.addf(path, "port must be between 1 and %d for %s (got %d)", def.NICs, def.Name, e.Port)
	default:
		return true
	}
	return false
}

func normalizeComponent(c Component) Component {
	c.ID = strings.TrimSpace(c.ID)
	c.Name = strings.TrimSpace(c.Name)
	c.Category = strings.ToLower(strings.TrimSpace(c.Category))
	if c.Category == "" {
		c.Category = "other"
	}
	c.Color = strings.ToLower(strings.TrimSpace(c.Color))
	if c.Color == "" {
		// An unknown category is reported on its own; don't add a color error on top.
		cat, ok := findCategory(c.Category)
		if !ok {
			cat, _ = findCategory("other")
		}
		c.Color = cat.Color
	}
	c.Power = normalizePower(c.Power)
	// Components from before port groups only had a count: they're all downlinks.
	if len(c.Ports) == 0 && c.NICs > 0 {
		c.Ports = []PortGroup{{Count: c.NICs, Role: RoleDownlink}}
	} else if len(c.Ports) > 0 {
		ports := make([]PortGroup, len(c.Ports))
		c.NICs = 0
		for i, g := range c.Ports {
			g.Role = strings.ToLower(strings.TrimSpace(g.Role))
			g.OOB = strings.ToLower(strings.TrimSpace(g.OOB))
			g.Speed = strings.ToUpper(strings.TrimSpace(g.Speed))
			g.Medium = strings.ToLower(strings.TrimSpace(g.Medium))
			ports[i] = g
			c.NICs += max(g.Count, 0)
		}
		c.Ports = ports
	}
	return c
}

// normalizePower returns a copy of p with its enums trimmed and lowercased. It
// adds no defaults: a component without a power object stays without one.
func normalizePower(p *PowerSpec) *PowerSpec {
	if p == nil {
		return nil
	}
	c := *p
	lower := func(s string) string { return strings.ToLower(strings.TrimSpace(s)) }
	c.Class, c.Type, c.TypicalSource = lower(c.Class), lower(c.Type), lower(c.TypicalSource)
	if c.PoE != nil {
		poe := *c.PoE
		c.PoE = &poe
	}
	return &c
}

func normalizeRack(r Rack) Rack {
	r.ID = strings.TrimSpace(r.ID)
	r.Name = strings.TrimSpace(r.Name)
	ps := make([]Placement, len(r.Placements))
	for i, p := range r.Placements {
		p.ID = strings.TrimSpace(p.ID)
		p.ComponentID = strings.TrimSpace(p.ComponentID)
		p.Label = strings.TrimSpace(p.Label)
		if p.Power != nil {
			pp := *p.Power
			pp.TypicalSource = strings.ToLower(strings.TrimSpace(pp.TypicalSource))
			p.Power = &pp
		}
		ps[i] = p
	}
	r.Placements = ps
	if len(r.PDUs) > 0 {
		ds := make([]PDU, len(r.PDUs))
		for i, d := range r.PDUs {
			d.ID = strings.TrimSpace(d.ID)
			d.Side = strings.ToLower(strings.TrimSpace(d.Side))
			d.Label = strings.TrimSpace(d.Label)
			d.Color = strings.ToLower(strings.TrimSpace(d.Color))
			d.Numbering = strings.ToLower(strings.TrimSpace(d.Numbering))
			d.Feed = strings.ToUpper(strings.TrimSpace(d.Feed))
			d.Phase = strings.ToLower(strings.TrimSpace(d.Phase))
			if d.Numbering == NumberAscending {
				d.Numbering = "" // the default
			}
			if len(d.Outlets) > 0 {
				os := make([]string, len(d.Outlets))
				for j, o := range d.Outlets {
					os[j] = strings.ToLower(strings.TrimSpace(o))
				}
				d.Outlets = os
			}
			ds[i] = d
		}
		r.PDUs = ds
	}
	return r
}

func normalizePowerLink(l PowerLink) PowerLink {
	l.ID = strings.TrimSpace(l.ID)
	l.PSU.PlacementID = strings.TrimSpace(l.PSU.PlacementID)
	l.PSU.Kind = strings.ToLower(strings.TrimSpace(l.PSU.Kind))
	l.PSU.External = strings.TrimSpace(l.PSU.External)
	l.Outlet.PDUID = strings.TrimSpace(l.Outlet.PDUID)
	l.Outlet.External = strings.TrimSpace(l.Outlet.External)
	return l
}

func normalizeLink(l Link) Link {
	l.ID = strings.TrimSpace(l.ID)
	l.A.PlacementID = strings.TrimSpace(l.A.PlacementID)
	l.A.External = strings.TrimSpace(l.A.External)
	l.B.PlacementID = strings.TrimSpace(l.B.PlacementID)
	l.B.External = strings.TrimSpace(l.B.External)
	return l
}

// BuildExport validates the app state (a session) and returns the file for
// scope. For the rack scope, rackID says which rack.
func BuildExport(scope FileType, rackID string, state File, presets *Presets) (File, []string) {
	switch scope {
	case TypeComponents, TypeRack, TypeSession:
	default:
		return File{}, []string{fmt.Sprintf("scope: unknown export scope %q (expected components, rack, or session)", scope)}
	}
	state.Type, state.Version = TypeSession, FormatVersion
	norm, errs := Validate(state, presets)
	if len(errs) > 0 {
		return File{}, errs
	}

	out := File{Type: scope, Version: FormatVersion}
	switch scope {
	case TypeComponents:
		out.Components = norm.Components
	case TypeRack:
		r := findRack(norm.Racks, rackID)
		if r == nil {
			if rackID == "" {
				return File{}, []string{"rack: say which rack to export"}
			}
			return File{}, []string{fmt.Sprintf("rack: no rack with id %q", rackID)}
		}
		out.Rack = r
		out.Links = linksWithin(norm.Links, *r)
		out.PowerLinks = powerWithin(norm.PowerLinks, *r)
		used := usedIDs(*r)
		out.Components = []Component{}
		for _, c := range norm.Components {
			if used[c.ID] {
				out.Components = append(out.Components, c)
			}
		}
		out.Components = append(out.Components, usedPresets(presets, *r)...)
	case TypeSession:
		out.Racks = norm.Racks
		out.Links = norm.Links
		out.PowerLinks = norm.PowerLinks
		out.Settings = norm.Settings
		out.Components = append(norm.Components, usedPresets(presets, norm.Racks...)...)
	}
	return out, nil
}

func findRack(racks []Rack, id string) *Rack {
	for i := range racks {
		if racks[i].ID == id {
			return &racks[i]
		}
	}
	return nil
}

// linksWithin returns the links with both ends in r, counting an external
// end as in it, or nil if there are none.
func linksWithin(links []Link, r Rack) []Link {
	in := map[string]bool{}
	for _, p := range r.Placements {
		in[p.ID] = true
	}
	here := func(e LinkEnd) bool { return in[e.PlacementID] || e.External != "" }
	var out []Link
	for _, l := range links {
		if here(l.A) && here(l.B) {
			out = append(out, l)
		}
	}
	return out
}

// powerWithin returns the power cords whose PSU and PDU are both in r,
// counting an external end as in it, or nil if there are none.
func powerWithin(links []PowerLink, r Rack) []PowerLink {
	in := map[string]bool{}
	for _, p := range r.Placements {
		in[p.ID] = true
	}
	for _, d := range r.PDUs {
		in[d.ID] = true
	}
	var out []PowerLink
	for _, l := range links {
		if (in[l.PSU.PlacementID] || l.PSU.External != "") && (in[l.Outlet.PDUID] || l.Outlet.External != "") {
			out = append(out, l)
		}
	}
	return out
}

func usedIDs(racks ...Rack) map[string]bool {
	used := map[string]bool{}
	for _, r := range racks {
		for _, p := range r.Placements {
			used[p.ComponentID] = true
		}
	}
	return used
}

// usedPresets returns, in preset order, the presets that the racks reference.
func usedPresets(presets *Presets, racks ...Rack) []Component {
	used := usedIDs(racks...)
	out := []Component{}
	for _, p := range presets.List {
		if used[p.ID] {
			out = append(out, p)
		}
	}
	return out
}

// slug turns a name into a lowercase, filename-safe fragment such as "rack-a".
func slug(name string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(name) {
		switch {
		case r >= 'a' && r <= 'z', r >= '0' && r <= '9':
			b.WriteRune(r)
		case b.Len() > 0 && !strings.HasSuffix(b.String(), "-"):
			b.WriteByte('-')
		}
	}
	if s := strings.TrimSuffix(b.String(), "-"); s != "" {
		return s
	}
	return "unnamed"
}
