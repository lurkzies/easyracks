package main

// FormatVersion is the version written to, and accepted from, every JSON file.
const FormatVersion = 1

// Limits shared by validation and the frontend (served via /api/meta).
const (
	MaxRackU    = 60
	MaxNICs     = 1024
	MaxPSUs     = 32
	MaxPowerW   = 100000
	MaxNameLen  = 100
	MaxLabelLen = 64
	MaxIDLen    = 64
)

// FileType identifies which scope a JSON file holds.
type FileType string

const (
	TypeComponents FileType = "components"
	TypeRack       FileType = "rack"
	TypeSession    FileType = "session"
)

// Component is a reusable definition in the library (a "model", not an instance).
type Component struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Category string `json:"category"`
	Color    string `json:"color"`
	HeightU  int    `json:"heightU"`
	NICs     int    `json:"nics"`
	PSUs     int    `json:"psus"`
	PowerW   int    `json:"powerW"`
}

// Placement is one instance of a component mounted in the rack.
// It occupies StartU through StartU+HeightU-1 (U1 is the bottom of the rack).
type Placement struct {
	ID          string `json:"id"`
	ComponentID string `json:"componentId"`
	StartU      int    `json:"startU"`
	Label       string `json:"label,omitempty"`
}

type Rack struct {
	ID         string      `json:"id"`
	Name       string      `json:"name"`
	HeightU    int         `json:"heightU"`
	Placements []Placement `json:"placements"`
}

// File is the envelope for all three export scopes:
//   - components: Components only
//   - rack:       Rack plus the definitions it uses
//   - session:    user Components, presets the rack uses, and the Rack (may be nil)
type File struct {
	Type       FileType    `json:"type"`
	Version    int         `json:"version"`
	Components []Component `json:"components"`
	Rack       *Rack       `json:"rack,omitempty"`
}

type Category struct {
	ID    string `json:"id"`
	Label string `json:"label"`
	Color string `json:"color"`
}

var categories = []Category{
	{"server", "Server", "#2563eb"},
	{"switch", "Switch", "#047857"},
	{"router", "Router", "#7c3aed"},
	{"pdu", "PDU", "#b45309"},
	{"patch-panel", "Patch panel", "#475569"},
	{"other", "Other", "#4b5563"},
}

func findCategory(id string) (Category, bool) {
	for _, c := range categories {
		if c.ID == id {
			return c, true
		}
	}
	return Category{}, false
}
