package main

import (
	"encoding/json"
	"fmt"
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

func (p *Presets) Get(id string) (Component, bool) {
	c, ok := p.byID[id]
	return c, ok
}

func loadPresets(data []byte) (*Presets, error) {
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

type validator struct{ errs []string }

func (v *validator) addf(path, format string, args ...any) {
	switch {
	case len(v.errs) < maxErrors:
		v.errs = append(v.errs, path+": "+fmt.Sprintf(format, args...))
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

// Validate checks f and returns a normalized copy; f itself is not modified.
// Components whose ID matches a preset are dropped from the result, because the
// built-in definition always wins over a copy carried in a file.
func Validate(f File, presets *Presets) (File, []string) {
	v := &validator{}
	out := File{Type: f.Type, Version: f.Version, Components: []Component{}}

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
	seen := map[string]bool{}
	for i, c := range f.Components {
		c = normalizeComponent(c)
		path := fmt.Sprintf("components[%d]", i)
		if c.Name != "" {
			path += fmt.Sprintf(" (%s)", c.Name)
		}
		if c.ID != "" {
			if seen[c.ID] {
				v.addf(path, "duplicate id %q", c.ID)
			}
			seen[c.ID] = true
		}
		if _, ok := presets.Get(c.ID); ok {
			continue
		}
		v.component(path, c)
		out.Components = append(out.Components, c)
		if c.ID != "" {
			defs[c.ID] = c
		}
	}

	switch {
	case f.Type == TypeComponents && f.Rack != nil:
		v.addf("rack", "a components file cannot contain a rack")
	case f.Type == TypeRack && f.Rack == nil:
		v.addf("rack", "missing")
	}
	if f.Rack != nil && f.Type != TypeComponents {
		r := normalizeRack(*f.Rack)
		v.rack(r, defs)
		sort.SliceStable(r.Placements, func(i, j int) bool {
			return r.Placements[i].StartU < r.Placements[j].StartU
		})
		out.Rack = &r
	}
	return out, v.errs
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
	v.intRange(path, "nics", c.NICs, 0, MaxNICs)
	v.intRange(path, "psus", c.PSUs, 0, MaxPSUs)
	v.intRange(path, "powerW", c.PowerW, 0, MaxPowerW)
}

func (v *validator) rack(r Rack, defs map[string]Component) {
	v.id("rack", r.ID)
	v.text("rack", "name", r.Name, true, MaxNameLen)
	v.intRange("rack", "heightU", r.HeightU, 1, MaxRackU)
	rackOK := r.HeightU >= 1 && r.HeightU <= MaxRackU

	// occupied[u] holds the index+1 of the placement mounted at U u (0 = free).
	var occupied []int
	if rackOK {
		occupied = make([]int, r.HeightU+1)
	}
	seen := map[string]bool{}
	for i, p := range r.Placements {
		path := fmt.Sprintf("rack.placements[%d]", i)
		if p.Label != "" {
			path += fmt.Sprintf(" (%s)", p.Label)
		}
		v.id(path, p.ID)
		if p.ID != "" {
			if seen[p.ID] {
				v.addf(path, "duplicate id %q", p.ID)
			}
			seen[p.ID] = true
		}
		v.text(path, "label", p.Label, false, MaxLabelLen)

		def, ok := defs[p.ComponentID]
		if !ok {
			v.addf(path, "componentId %q does not match any component", p.ComponentID)
			continue
		}
		if !rackOK || def.HeightU < 1 || def.HeightU > MaxRackU {
			continue // already reported; geometry can't be checked
		}
		top := p.StartU + def.HeightU - 1
		if p.StartU < 1 || top > r.HeightU {
			v.addf(path, "%s (%dU) at U%d does not fit in a %dU rack", def.Name, def.HeightU, p.StartU, r.HeightU)
			continue
		}
		overlap := false
		for u := p.StartU; u <= top; u++ {
			if other := occupied[u]; other != 0 {
				v.addf(path, "overlaps rack.placements[%d] at U%d", other-1, u)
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
	return c
}

func normalizeRack(r Rack) Rack {
	r.ID = strings.TrimSpace(r.ID)
	r.Name = strings.TrimSpace(r.Name)
	ps := make([]Placement, len(r.Placements))
	for i, p := range r.Placements {
		p.ID = strings.TrimSpace(p.ID)
		p.ComponentID = strings.TrimSpace(p.ComponentID)
		p.Label = strings.TrimSpace(p.Label)
		ps[i] = p
	}
	r.Placements = ps
	return r
}

// BuildExport validates the app state (a session) and returns the file for scope.
func BuildExport(scope FileType, state File, presets *Presets) (File, []string) {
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
		if norm.Rack == nil {
			return File{}, []string{"rack: there is no rack to export"}
		}
		out.Rack = norm.Rack
		used := usedIDs(norm.Rack)
		out.Components = []Component{}
		for _, c := range norm.Components {
			if used[c.ID] {
				out.Components = append(out.Components, c)
			}
		}
		out.Components = append(out.Components, usedPresets(norm.Rack, presets)...)
	case TypeSession:
		out.Rack = norm.Rack
		out.Components = append(norm.Components, usedPresets(norm.Rack, presets)...)
	}
	return out, nil
}

func usedIDs(r *Rack) map[string]bool {
	used := map[string]bool{}
	if r != nil {
		for _, p := range r.Placements {
			used[p.ComponentID] = true
		}
	}
	return used
}

// usedPresets returns, in preset order, the presets that r references.
func usedPresets(r *Rack, presets *Presets) []Component {
	used := usedIDs(r)
	out := []Component{}
	for _, p := range presets.List {
		if used[p.ID] {
			out = append(out, p)
		}
	}
	return out
}
