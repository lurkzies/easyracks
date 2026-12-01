package main

import "strings"

// FormatVersion is the version written to every JSON file. Older files are
// still accepted: a version 1 session held a single "rack" and is upgraded,
// version 2 files simply have no PDUs or links, and version 3 files have no
// cable routes or settings (every cable is routed automatically).
const FormatVersion = 4

// Limits shared by validation and the frontend (served via /api/meta).
const (
	MaxRacks    = 50
	MaxRackU    = 60
	MaxNICs     = 1024
	MaxPSUs     = 32
	MaxPowerW   = 100000
	MaxNameLen  = 100
	MaxLabelLen = 64
	MaxIDLen    = 64

	MaxPortGroups = 16

	MaxPDUsPerSide = 3
	MaxOutlets     = 64 // per outlet type, per PDU

	MaxRoutePoints = 32     // waypoints on one manually routed cable
	MaxRouteMM     = 100000 // largest |x| or |y| of a waypoint

	MaxSlackMM   = 5000
	MaxRackGapMM = 50000

	DefaultSlackMM   = 300  // extra cable per end
	DefaultRackGapMM = 1000 // distance between neighbouring racks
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
	NICs     int    `json:"nics"`    // all network ports: the total of Ports
	PSUs     int    `json:"psus"`    // PSUs that plug into a C13 outlet
	PSUsC19  int    `json:"psusC19"` // PSUs that need a C19 outlet
	PowerW   int    `json:"powerW"`
	// Ports describes the network ports in groups. They're numbered from 1
	// through the groups in order, which is how links refer to them.
	Ports []PortGroup `json:"ports,omitempty"`
}

// PortGroup is a run of alike network ports on a component.
type PortGroup struct {
	Count  int    `json:"count"`
	Role   string `json:"role"`             // see portRoles
	OOB    string `json:"oob,omitempty"`    // out-of-band ports only; see oobTypes
	Speed  string `json:"speed,omitempty"`  // empty if not given; see portSpeeds
	Medium string `json:"medium,omitempty"` // empty if not given; see portMedia
}

// Port roles and out-of-band management types.
const (
	RoleDownlink = "downlink"
	RoleUplink   = "uplink"
	RoleOOB      = "oob"
	OOBSerial    = "serial"
)

// PortOption is one choice for a port group field, with the label the app shows.
type PortOption struct {
	ID    string `json:"id"`
	Label string `json:"label"`
}

var (
	portRoles = []PortOption{{RoleDownlink, "Downlink"}, {RoleUplink, "Uplink"}, {RoleOOB, "Out-of-band management"}}
	oobTypes  = []PortOption{
		{"idrac", "iDRAC"}, {"ilo", "iLO"}, {"bmc", "BMC (IPMI)"}, {"mgmt", "Management port"}, {OOBSerial, "Serial console"},
	}
	portSpeeds = []PortOption{
		{"10M", "10 Mb/s"}, {"100M", "100 Mb/s"}, {"1G", "1 GbE"}, {"2.5G", "2.5 GbE"}, {"5G", "5 GbE"}, {"10G", "10 GbE"},
		{"25G", "25 GbE"}, {"40G", "40 GbE"}, {"50G", "50 GbE"}, {"100G", "100 GbE"}, {"200G", "200 GbE"}, {"400G", "400 GbE"},
	}
	portMedia = []PortOption{{"copper", "Copper"}, {"fiber", "Fiber"}}
)

func hasOption(opts []PortOption, id string) bool {
	for _, o := range opts {
		if o.ID == id {
			return true
		}
	}
	return false
}

func optionIDs(opts []PortOption) string {
	ids := make([]string, len(opts))
	for i, o := range opts {
		ids[i] = o.ID
	}
	return strings.Join(ids, ", ")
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
	PDUs       []PDU       `json:"pdus,omitempty"`
}

// PDU sides, as seen from the rear of the rack.
const (
	SideLeft  = "left"
	SideRight = "right"
)

// Outlet types on a PDU.
const (
	OutletC13 = "c13"
	OutletC19 = "c19"
)

// PDU is a vertical (0U) power strip mounted on one side of a rack.
// Within a side, PDUs are listed from the rack outward.
type PDU struct {
	ID    string `json:"id"`
	Side  string `json:"side"`
	Label string `json:"label,omitempty"`
	Color string `json:"color,omitempty"` // empty means the default PDU color
	C13   int    `json:"c13"`
	C19   int    `json:"c19"`
	// Outlets lists the outlet types from top to bottom, matching C13 and C19.
	// Empty means the default order: the C19s, then the C13s.
	Outlets []string `json:"outlets,omitempty"`
	// Numbering says how outlets are numbered: "ascending" (outlet 1 at the
	// top, the default when empty) or "descending" (outlet 1 at the bottom).
	// It only changes how outlets are named; OutletRef always counts from the top.
	Numbering string `json:"numbering,omitempty"`
	// HideNumbers stops each outlet's number being printed above it, as it
	// is by default.
	HideNumbers bool `json:"hideNumbers,omitempty"`
}

// Outlet numbering directions.
const (
	NumberAscending  = "ascending"
	NumberDescending = "descending"
)

// LinkEnd is one NIC: a placement and a port number from 1 to its component's NICs.
//
// Instead, an end can be External: text naming something outside the plan,
// such as "ISP handoff". At most one end of a link or power cord can be.
type LinkEnd struct {
	PlacementID string `json:"placementId,omitempty"`
	Port        int    `json:"port,omitempty"`
	External    string `json:"external,omitempty"`
}

// RoutePoint is a waypoint of a manually routed cable, in millimetres: X from
// the left outer edge of the rack, Y up from the floor. X may lie outside the
// rack (the PDU and aisle side). Anchoring to a rack keeps routes sensible
// when racks are reordered.
type RoutePoint struct {
	Rack string  `json:"rack"`
	X    float64 `json:"x"`
	Y    float64 `json:"y"`
}

// Route is a manual cable route from the A end (or PSU) through Points to the
// other end. A cable without a Route is routed automatically; a Route with no
// points is a manual route that goes straight from end to end.
type Route struct {
	Points []RoutePoint `json:"points"`
}

// Link is a network cable between two NICs, in the same rack or across racks.
type Link struct {
	ID    string  `json:"id"`
	A     LinkEnd `json:"a"`
	B     LinkEnd `json:"b"`
	Route *Route  `json:"route,omitempty"`
}

// PSURef is one PSU of a placement: the outlet type it takes ("c13" or "c19")
// and its number among the component's PSUs of that type, from 1.
// Or it's External text, like a LinkEnd.
type PSURef struct {
	PlacementID string `json:"placementId,omitempty"`
	Kind        string `json:"kind,omitempty"`
	Index       int    `json:"index,omitempty"`
	External    string `json:"external,omitempty"`
}

// OutletRef is one outlet of a PDU, by its position from the top, from 1.
// Or it's External text, like a LinkEnd.
type OutletRef struct {
	PDUID    string `json:"pduId,omitempty"`
	Index    int    `json:"index,omitempty"`
	External string `json:"external,omitempty"`
}

// PowerLink is a power cord from a PDU outlet to a PSU of the same type.
type PowerLink struct {
	ID     string    `json:"id"`
	PSU    PSURef    `json:"psu"`
	Outlet OutletRef `json:"outlet"`
	Route  *Route    `json:"route,omitempty"`
}

// Settings are the cable-length settings of a session, in millimetres.
type Settings struct {
	SlackMM   int `json:"slackMm"`   // extra cable added at each end
	RackGapMM int `json:"rackGapMm"` // distance between neighbouring racks
}

// File is the envelope for all three export scopes:
//   - components: Components only
//   - rack:       one Rack plus the definitions it uses
//   - session:    user Components, presets the racks use, and the Racks
//
// Rack and session files also carry network Links and PowerLinks; a rack file
// holds only those with both ends in its rack.
type File struct {
	Type       FileType    `json:"type"`
	Version    int         `json:"version"`
	Components []Component `json:"components"`
	Rack       *Rack       `json:"rack,omitempty"`  // rack files, and version 1 sessions
	Racks      []Rack      `json:"racks,omitempty"` // sessions
	Links      []Link      `json:"links,omitempty"`
	PowerLinks []PowerLink `json:"powerLinks,omitempty"`
	Settings   *Settings   `json:"settings,omitempty"` // sessions only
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
