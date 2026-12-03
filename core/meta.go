package core

import (
	"fmt"
	"time"
)

// Meta is what the frontend learns from GET /api/meta: the file format version,
// the limits it should enforce in forms, and the choices it can offer.
type Meta struct {
	Version    int            `json:"version"`
	Limits     map[string]int `json:"limits"`
	Categories []Category     `json:"categories"`
	Ports      PortChoices    `json:"ports"`
	Presets    []Component    `json:"presets"`
	Power      PowerChoices   `json:"power"`
}

// PowerChoices lists the values the power fields can take.
type PowerChoices struct {
	Classes  []PortOption `json:"classes"`
	Types    []PortOption `json:"types"`
	Sources  []PortOption `json:"sources"`
	PSUModes []PortOption `json:"psuModes"`
}

// PortChoices lists the values a port group's fields can take.
type PortChoices struct {
	Roles  []PortOption `json:"roles"`
	OOB    []PortOption `json:"oob"`
	Speeds []PortOption `json:"speeds"`
	Media  []PortOption `json:"media"`
}

// NewMeta describes this build's format, limits, categories and presets.
func NewMeta(presets *Presets) Meta {
	return Meta{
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
		Ports:      PortChoices{portRoles, oobTypes, portSpeeds, portMedia},
		Presets:    presets.List,
		Power:      PowerChoices{powerClasses, powerTypes, powerSources, psuModes},
	}
}

// ExportFilename names the download for an exported file, e.g.
// "rack-planner-rack-rack-a-2026-12-01.json".
func ExportFilename(f File, date time.Time) string {
	what := string(f.Type)
	if f.Rack != nil {
		what += "-" + slug(f.Rack.Name)
	}
	return fmt.Sprintf("rack-planner-%s-%s.json", what, date.Format("2006-01-02"))
}
