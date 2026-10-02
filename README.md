# Rack Planner

A small web app for planning a server rack. Define your hardware, lay it out in a rack, and import or export everything as JSON.

This is a prototype: one rack per session, working state kept in the browser, and a Go backend that serves the page and validates files.

## Features

- **Component library**: name, category, color, height (U), NIC count, PSU count and power draw. Built-in presets for common hardware, plus your own components (create, edit, duplicate, delete).
- **Rack layout**: one rack from 1 to 60U. Place components with the add button on any empty U, or drag them from the library onto the rack. Placed components show their NICs and PSUs, and the rack header shows Us used and free and total power.
- **Drag and drop**: drag a placed component to move it; a preview shows where it will land and turns red if it won't fit. Escape cancels a drag, and the rack scrolls when you drag near its edge. On touch screens, press and hold to pick something up.
- **Placement editing**: click a placed component to label it (e.g. a hostname), move it by U number, or remove it. Overlaps and components that don't fit are refused with a reason.
- **Import/export**: export the component list, the rack, or the whole session as JSON. Imports are validated by the server before anything changes.
- **Autosave**: work is saved in the browser (localStorage) and survives a reload.

## Requirements

Go 1.27 or newer (see `go.mod`). There are no other dependencies: no Node, npm or frontend build step.

## Running

```sh
go run .
```

Then open http://localhost:8080.

| Flag | Default | Description |
|---|---|---|
| `-addr` | `localhost:8080` | Address to listen on |
| `-dev` | off | Serve `web/` from disk, so frontend edits show up on reload without restarting |

To build a single binary with the frontend embedded:

```sh
go build
```

## Tests

```sh
go test ./...
```

## Built-in presets

| Preset | U | NICs | PSUs | Power |
|---|---|---|---|---|
| Cisco ISR 4331 Router | 1 | 3 | 1 | 42 W |
| Cisco Catalyst 3850-24T | 1 | 24 | 2 | 83 W |
| Cisco Catalyst 3850-48T | 1 | 48 | 2 | 117 W |
| HP ProLiant DL380 G6 | 2 | 4 | 2 | 187 W |

- NICs are front-panel data ports only. Management and console ports aren't counted, and neither are the 3850's optional uplink modules.
- Power is typical draw from the manufacturers' data sheets. The DL380 G6 figure is a full-load measurement of one configuration; real draw varies with CPU, memory and disks.

Presets are read-only in the app; use **Duplicate** to make an editable copy. To change the list, edit `presets/components.json` and rebuild.

## File format

Every file has a `type` (`components`, `rack` or `session`) and a `version`:

```json
{
  "type": "session",
  "version": 1,
  "components": [
    { "id": "c_8f2a", "name": "Dell R750", "category": "server", "color": "#2563eb",
      "heightU": 2, "nics": 4, "psus": 2, "powerW": 800 }
  ],
  "rack": {
    "id": "r_1", "name": "Rack A", "heightU": 42,
    "placements": [{ "id": "p_01", "componentId": "c_8f2a", "startU": 10, "label": "web-01" }]
  }
}
```

- U1 is the bottom of the rack. A component placed at `startU` occupies `startU` through `startU + heightU - 1`.
- A **components** file holds your own components only.
- A **rack** file also carries the definitions of every component the rack uses, so it can be imported on its own.
- Categories: `server`, `switch`, `router`, `pdu`, `patch-panel`, `other`.

What importing does:

- **Session**: replaces everything (after asking, if you have work).
- **Components**: merges into your library by ID; imported versions win. It's refused if it would break the current rack.
- **Rack**: replaces the current rack (after asking) and adds its components to your library.
- A component with a built-in preset's ID always uses the built-in definition. If the preset doesn't exist in this build, the component is imported as an ordinary one.

## API

| Endpoint | Description |
|---|---|
| `GET /api/meta` | Format version, limits, categories and presets |
| `POST /api/validate` | Checks any file; returns `{ ok, type, errors, normalized }` |
| `POST /api/export?scope=components\|rack\|session` | Takes the current session and returns the requested file as a download |

## Project layout

```
main.go                  server, embedded files, API handlers
model.go                 data types, categories, limits
validate.go              validation, normalization, export building
validate_test.go         tests
presets/components.json  built-in presets (embedded in the binary)
web/                     frontend: index.html, style.css, app.js
```
