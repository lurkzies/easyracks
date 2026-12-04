# Rack Planner

A small web app for planning server racks. Define your hardware, lay it out across one or more racks, and import or export everything as JSON.

This is a prototype: working state is kept in the browser, and a Go backend serves the page and validates files.

## Features

- **Component library**: name, category, color, height (U), network ports, PSUs (how many plug into C13 outlets and how many need C19 outlets) and power draw. Built-in presets for common hardware, plus your own components (create, edit, duplicate, delete).
- **Racks**: up to 50 racks, each 1 to 60U, standing side by side on a common floor. Each rack can be renamed, resized, duplicated (with everything in it), moved left or right, or deleted. With more than one rack, a bar above them shows totals: Us used and free and power across all racks.
- **Rack layout**: place components with the add button on any empty U, or drag them from the library onto a rack. Placed components show their network ports and PSUs, and each rack's header shows its Us used and free and total power.
- **Drag and drop**: drag a placed component to move it, within its rack or into another one; a preview shows where it will land and turns red if it won't fit. Escape cancels a drag, and the canvas scrolls when you drag near its edge. On touch screens, press and hold to pick something up.
- **Placement editing**: click a placed component to label it (e.g. a hostname), move it to another rack or U, or remove it. Overlaps and components that don't fit are refused with a reason.
- **Rear view**: switch between **Front** and **Rear** in the bar above the racks. The rear view shows every network port, grouped as the component defines them (a unit's name is hidden when its ports leave too little room, and shows on hover instead), the rack's side-mounted PDUs, and the network cables between ports. Placing and dragging work the same in both views.
- **Port states**: in the rear view, ports, PSUs and outlets are dark when free, turn green when in use, and blue when hovered (as does the other end of their cable). A port's kind shows in its tooltip and in the link dialog. Network cables are all one neutral color; power cords take their PDU's color.
- **Network links**: in the rear view, click a free port, then the port at the other end, to link them (in the same rack or across racks; Escape cancels). Each port takes one cable. Click a linked port to see or remove its link. Cables can be hidden with **Network cables**. The link dialog points out mismatched ends: copper to fiber, different speeds, or a serial console to an Ethernet port. Removing a component removes its links, and editing its ports can't remove a linked one.
- **PDUs**: vertical (0U) power strips on the left or right side of a rack, as seen from the rear, up to 3 per side. Each has an optional label, an optional custom color, and a number of C13 and C19 outlets (up to 64 of each). A PDU runs the full height of its rack with its outlets spread evenly down it, wrapping into extra columns when they don't fit in one. In the rear view, use the **+** beside a rack to add one, or click a PDU to edit or delete it. The rack's header compares its PSUs with its outlets of each type and says how many are short.
- **Network ports**: a component's ports are described in groups, each with a number of ports and a type: a downlink, an uplink, or an out-of-band management port (iDRAC, iLO, BMC/IPMI, a management port, or a serial console). Data and management ports can also have a speed (10 Mb/s to 400 GbE) and a medium (copper or fiber). Ports are numbered through the groups in order; when you edit a component's groups, its links stay on the same ports.
- **Power cords**: in the rear view every PSU is shown, split evenly between the unit's left and right ends (an odd one goes on the left), and can be plugged into a PDU outlet of its own type (a C13 PSU into a C13 outlet, a C19 PSU into a C19 outlet). Click a PSU and then an outlet, or an outlet and then a PSU; the PSUs or outlets that would fit are picked out, and Escape cancels. A PDU can power units in other racks. Each PSU and outlet takes one cord. Cords are drawn in their PDU's color (lightened when it's too dark to see against the rack), and can be hidden with **Power cords**. Click a plugged-in PSU or outlet to see or unplug its cord. Removing a unit or PDU unplugs its cords, and a component's PSUs can't be reduced below one that's plugged in.
- **Dragging cables**: in the rear view, drag from a free port, PSU or outlet to what it connects to: another free port for a network link, or an outlet or PSU of the same type for a power cord. A cable follows the pointer, and the target lights up green, or red with the reason it won't fit. Drag from one that's already connected to pick up that end of its cable and plug it in somewhere else; the far end stays put. Dragging an outlet along its PDU still rearranges the outlets; drag it out of the PDU to run a cord from it. Dropping anywhere else, or Escape, changes nothing, and the canvas scrolls when you drag near its edge.
- **Connections in the edit dialogs**: clicking a placed unit or a PDU opens its dialog with a **Connections** section. Pick an interface (a network port or PSU, or a PDU outlet) from the dropdown and type, or pick from the suggestions, what it connects to, e.g. `core-sw · port 3` or `PDU-A · outlet 5`; clear it to disconnect. You can also type something outside the plan, like `ISP handoff` or `UPS 3`; saving then asks you to confirm, since it isn't a port, PSU or outlet in the plan. The interface shows as in use, and its tooltip and link dialog name what it connects to. **Edit all** lists every interface with its connection, to change many at once. Units are named by their label (or model), with their rack and U added when two share a name. Changes apply together when you save, and nothing is saved if any is a problem: a name that doesn't match, an outlet of the wrong type, or a port or outlet that's already in use.
- **Power estimate**: the component dialog has a **Power estimate** section. Say what the wattage is (nameplate or PSU rating, datasheet maximum, or typical draw), pick a power class (it follows the category until you choose), add a measured or datasheet typical draw if you have one, set PSU redundancy (with redundant PSUs, enter the rating of one PSU), and for PoE switches give the PoE budget and expected load. It shows **W_max** (the worst case, for pass/fail) and **W_typ** (an estimate for planning) with how confident the estimate is: Measured, Datasheet, or Derated (estimated from a factor). A unit's dialog can override the typical draw for that one unit. Passive gear is always 0 W. Only values that differ from the defaults are stored.
- **Power report**: each rack's header shows its totals (W_max, W_typ and amps at your voltage), with the sum of the wattages as entered when that differs, and, once PDUs have a feed and PSUs are plugged in, a Green, Amber or Red status. **Power** opens the report: each PDU's normal load and its worst failover load (the survivor of an A/B pair carries every dual-corded device), as amps and a percent of its rating, against its usable capacity; warnings for devices not plugged into any PDU or left without power when a feed fails; and each device's W_max, W_typ and how sure the estimate is. Green means W_max fits when one feed fails; Amber means W_typ fits but W_max does not; Red means even W_typ does not. These are planning estimates, so check them against your electrical code and with your electrician. Devices plugged into a PDU in another rack load that PDU but count in their own rack's totals.
- **Power settings**: **Power Settings** sets the voltage, phase, power factor, the usable share of a rating (80% by default, for continuous load), the default PDU rating and the PoE assumptions, and edits the table that derates a nameplate or datasheet-maximum wattage to a typical draw, with a source note for each row. Changes apply as you type, can be undone, are saved with the session, and everything works offline. Check the values against your local electrical code.
- **Right-click menus**: right-click almost anything for a menu of what you can do with it; items that can't be used right now are greyed out with the reason. A **unit** (front or rear view): edit it or its component (a built-in component offers a copy instead), duplicate it into the nearest free spot, move it up or down one U, remove all its links or power cords, open the power report, or remove it. An **empty U**: add a component there. A **rack** (its header, frame or rails): edit, duplicate, move left or right, power report, add a PDU on either side, delete. A **PDU**: edit, set it to feed A or B, add another PDU on its side, unplug all its cords, delete. A free **port, PSU or outlet** (rear view): start or finish a connection, or edit the unit. A **library item**: edit, duplicate, delete (built-in components are read-only). The **canvas background**: create a rack or component, switch between the front and rear view, undo and redo, and open Cable Lengths and Power Settings. A **cable** has its own menu (see below). Every action is one undo step. Arrow keys, Home and End move through a menu, Enter chooses, Escape closes and returns focus; the ContextMenu key or Shift+F10 opens a menu on the focused item. The browser's own menu still appears in text fields and dialogs, and when you hold Shift.
- **Cable routing and lengths**: hover a cable, or a connected port, PSU or outlet, to see both of its ends and how long it must be, in meters and feet, each rounded up. Lengths are estimates from standard rack dimensions (1U is 44.45 mm, a rack is 482.6 mm wide), not from how the page looks. Cables are routed automatically: within a rack they run along the nearer side, between racks up the side facing the other rack, across an overhead tray and down again. **Right-click a cable** (it has a generous click area, about 5 px either side), one of its handles, or any of its connected ports, PSUs or outlets for a menu: its details and length, **Route by hand** or **Route automatically**, and **Edit points**; it works even where the cable covers its ports. Because of that click area, to start a new cable from a port that another cable runs over, drag from the port or right-click it. Click an automatic cable, or one of its linked ports, to open its dialog, where **Route automatically** can also be ticked and unticked. Switching to manual keeps the current path as waypoints. Click a manual cable to show its handles; drag a handle to move it, drag the cable to add a point, double-click a handle (or press Delete on it) to remove one, and Escape cancels a drag. Every change can be undone. **Cable Lengths** sets the slack added at each end and the gap between racks, lists the cable to buy by type and length, and downloads a CSV of every cable. A cable with an end outside the plan is measured to the top of its rack.
- **Outlet numbers**: in a PDU's dialog, choose whether its outlets are numbered **Ascending** (outlet 1 at the top) or **Descending** (outlet 1 at the bottom), and whether each number is printed above its outlet (**Show numbers**). Outlets are numbered ascending, with numbers shown, unless you change it. Numbers belong to positions, like the labels on a real PDU, so they stay put when outlets are rearranged. Outlets are named by these numbers everywhere: tooltips, the connections list, cord dialogs and messages.
- **Outlet layout**: drag an outlet to another spot on its PDU (Escape cancels), or focus it and use the up and down arrow keys. Cords move with their outlets. Changing a PDU's outlet counts keeps the custom order, adding or removing outlets at the bottom; the PDU dialog can reset it to the default (C19s first).
- **Undo and redo**: every change to the session can be undone and redone, up to 100 steps, with the **Undo** and **Redo** buttons or Ctrl+Z and Ctrl+Shift+Z or Ctrl+Y (⌘Z and ⌘⇧Z on a Mac). The buttons' tooltips and a message say what's being undone. Saving a dialog counts as one step, however much it changes. History lasts until the page is reloaded; text fields keep their own undo.
- **Import/export**: export the component list, any single rack, or the whole session as JSON. Imports are validated by the server before anything changes.
- **Autosave**: work is saved in the browser (localStorage) and survives a reload.

## Requirements

Go 1.27 or newer (see `go.mod`). There are no other dependencies: no Node, npm or frontend build step.

## Editions

One codebase, three ways to run it. They share the same core and frontend; only the entry point and defaults differ. Plans are always kept in the browser (localStorage) and moved around with Import/Export, so no edition stores anything on the server.

| | Standalone | Self-hosted | Hosted |
|---|---|---|---|
| For | one person, on their own computer | a team or a home lab, on their own server | the public site on a domain |
| Binary | `rack-planner-desktop` (`.exe` on Windows) | `rack-planner` | `rack-planner-hosted` |
| Listens on | `127.0.0.1:47821` | `localhost:8080` | `:$PORT`, default `:8080` |
| Extras | opens your browser; a second launch just reopens the running copy | `-dev` for frontend work | security headers (CSP, nosniff, no-referrer), stricter timeouts, graceful shutdown on SIGTERM |

`GET /healthz` answers `{"status":"ok"}` in every edition, and `GET /api/meta` reports which `edition` is serving.

### Standalone (Windows and Linux)

Download the build for your system from `dist/` (or build it, below) and run it:

```sh
./rack-planner-desktop-linux-amd64          # Linux
rack-planner-desktop-windows-amd64.exe      # Windows
```

It opens http://127.0.0.1:47821 in your default browser. Leave the window open while you work; Ctrl+C quits. Your plan stays in the browser, so it's still there next time. The port is fixed on purpose: a browser keeps your plan per address, so a different port each launch would lose it. If something else uses the port, pick another with `-addr`, but keep using that same address. Flags: `-addr`, `-no-browser`, `-version`.

### Self-hosted

```sh
go run ./cmd/selfhost                       # then open http://localhost:8080
```

| Flag | Default | Description |
|---|---|---|
| `-addr` | `$RACKPLANNER_ADDR`, else `localhost:8080` | Address to listen on. Use `:8080` to serve other computers. |
| `-dev` | off | Serve `web/` from disk, so frontend edits show up on reload without restarting |
| `-version` | | Print the version and exit |

With Docker (no volume is needed, since the server holds no data):

```sh
docker compose -f deploy/selfhost/compose.yml up -d --build    # http://localhost:8080
```

It speaks plain HTTP; put it behind your own reverse proxy for HTTPS.

### Hosted

```sh
PORT=8080 go run ./cmd/hosted
docker build -f deploy/Dockerfile --build-arg EDITION=hosted -t rack-planner-hosted .
```

Configuration is by environment: `PORT` (or `RACKPLANNER_ADDR` for a full address). Point your platform's health check at `/healthz`, and terminate TLS in front of it.

### Building

Go 1.27 or newer (see `go.mod`). There are no other dependencies: no Node, npm or frontend build step, and no cgo.

```sh
make build        # this machine's binaries in bin/
make dist         # every product for Linux (amd64, arm64) and Windows (amd64) in dist/, with SHA256SUMS
make test         # go vet, go test, and the geometry tests if Node is installed
```

`make dist VERSION=1.2.3` stamps the version (shown by `-version`). `make docker-selfhost` and `make docker-hosted` build the images (`DOCKER=podman` to use Podman).

## Tests

```sh
go test ./...
node --test web/      # optional: the cable-geometry tests, the only JavaScript tests
```

## Built-in presets

| Preset | U | Network ports | PSUs | Power |
|---|---|---|---|---|
| Cisco ISR 4331 Router | 1 | 2 × 1 GbE copper downlinks, 1 × 1 GbE fiber uplink, management port, serial console | 1 | 42 W |
| Cisco Catalyst 3850-24T | 1 | 24 × 1 GbE copper downlinks, management port, serial console | 2 | 83 W |
| Cisco Catalyst 3850-48T | 1 | 48 × 1 GbE copper downlinks, management port, serial console | 2 | 117 W |
| HP ProLiant DL380 G6 | 2 | 4 × 1 GbE copper downlinks, iLO (100 Mb/s copper) | 2 | 187 W |

- The 3850s' optional uplink modules aren't included. Add an uplink group to a copy if yours has one.
- The ISR 4331's first two ports are RJ-45/SFP combo ports, shown as copper. Which ports count as uplinks on a router depends on how it's used; change a copy to suit.
- All PSUs are C13.
- Power is typical draw from the manufacturers' data sheets. The DL380 G6 figure is a full-load measurement of one configuration; real draw varies with CPU, memory and disks.

Presets are read-only in the app; use **Duplicate** to make an editable copy. To change the list, edit `presets/components.json` and rebuild.

## File format

Every file has a `type` (`components`, `rack` or `session`) and a `version`:

```json
{
  "type": "session",
  "version": 5,
  "components": [
    { "id": "c_8f2a", "name": "Dell R750", "category": "server", "color": "#2563eb",
      "heightU": 2, "nics": 5, "psus": 2, "psusC19": 0, "powerW": 800,
      "ports": [
        { "count": 4, "role": "downlink", "speed": "10G", "medium": "fiber" },
        { "count": 1, "role": "oob", "oob": "idrac", "speed": "1G", "medium": "copper" }
      ] }
  ],
  "racks": [
    {
      "id": "r_1", "name": "Rack A", "heightU": 42,
      "placements": [
        { "id": "p_01", "componentId": "c_8f2a", "startU": 10, "label": "web-01" },
        { "id": "p_02", "componentId": "preset:cisco-c3850-48t", "startU": 42, "label": "sw-01" }
      ],
      "pdus": [
        { "id": "d_01", "side": "left", "label": "PDU-A1", "c13": 20, "c19": 4 },
        { "id": "d_02", "side": "right", "color": "#b91c1c", "c13": 2, "c19": 1, "outlets": ["c13", "c19", "c13"] }
      ]
    }
  ],
  "links": [
    { "id": "l_01", "a": { "placementId": "p_01", "port": 1 }, "b": { "placementId": "p_02", "port": 1 },
      "route": { "points": [ { "rack": "r_1", "x": -40, "y": 300 } ] } }
  ],
  "powerLinks": [
    { "id": "w_01", "psu": { "placementId": "p_01", "kind": "c13", "index": 1 }, "outlet": { "pduId": "d_01", "index": 5 } }
  ],
  "settings": { "slackMm": 300, "rackGapMm": 1000 }
}
```

- U1 is the bottom of a rack. A component placed at `startU` occupies `startU` through `startU + heightU - 1`.
- A component's `ports` lists its network ports in groups: `count`, `role` (`downlink`, `uplink` or `oob`), for out-of-band ports `oob` (`idrac`, `ilo`, `bmc`, `mgmt` or `serial`), and optionally `speed` (`10M`, `100M`, `1G`, `2.5G`, `5G`, `10G`, `25G`, `40G`, `50G`, `100G`, `200G` or `400G`) and `medium` (`copper` or `fiber`). A serial console has no speed or medium. `nics` is the total of the groups. Files without `ports` treat all `nics` as downlinks.
- A component's `psus` are PSUs that plug into C13 outlets, and `psusC19` those that need C19 outlets. Files without `psusC19` treat every PSU as C13.
- A **session** lists its racks in display order (left to right) under `racks`.
- A **components** file holds your own components only.
- A **rack** file holds one rack under `rack`, plus the definitions of every component it uses, so it can be imported on its own.
- **PDUs** are listed per rack under `pdus`. `side` is `left` or `right`, as seen from the rear; within a side they're listed from the rack outward. Each needs at least one outlet. `color` is optional (the default PDU color otherwise). `numbering` is `ascending` (the default) or `descending`, and `hideNumbers` stops the numbers being printed above the outlets (they're shown by default); numbering only changes how outlets are named, since outlets are always referred to by position from the top. `outlets` is an optional top-to-bottom order of `c13` and `c19` that must list exactly the PDU's outlets; without it, the C19s come first.
- A PDU may also carry electrical details: `feed` (`A` or `B`, for an A/B pair), `ratingA` (input rating in amps, up to 1000; the session default applies when absent), `voltageV` and `phase` (override the session's), and `usableFraction` (usable share of the rating, only ever set explicitly; `1` means rated for continuous load, otherwise the session's 80% applies).
- **Links** join two network ports, each given as a placement and a port numbered from 1 to its component's `nics`, counting through its port groups in order. A port can be in only one link. A session's links can span racks; a rack file holds only the links with both ends in that rack.
- **Power links** (`powerLinks`) are power cords. A PSU is given by its placement, its type (`c13` or `c19`) and its number among that component's PSUs of that type, from 1; an outlet by its PDU and its position from the top, from 1. The outlet must be of the PSU's type, and each PSU and outlet takes one cord. A session's cords can span racks; a rack file holds only those whose PSU and PDU are both in that rack.
- A link or power cord may have a `route`: the cable is routed by hand through `points`, each a waypoint `{ rack, x, y }` in millimetres on a rack of the file (`x` from the rack's left outer edge, so negative or above 482.6 is beside the rack; `y` up from the floor), at most 32. A cable without a `route` is routed automatically, and a `route` with no points runs straight between its ends.
- A component's `powerW` is the wattage as entered. An optional `power` object says how to read it: `class` (`server`, `switch`, `poe-switch`, `firewall`, `storage`, `passive`, `other`; derived from the category when absent), `type` (`nameplate` the default, `datasheet-max`, or `typical`), `typicalW` with `typicalSource` (`measured` or `datasheet`), `psuMode` (`single`, `1+1`, `N+N`, `N+1`), `pf` (power factor, above 0 up to 1), and for the `poe-switch` class `poe` (`budgetW`, `baseMaxW`, `baseTypW`, optional `expectedPdW`). Defaults live in the app, never in the file, so a component without `power` stays as it is. A placement may carry `power` too (`typicalW`, `typicalSource`, `expectedPdW`) to override one instance. The built-in presets are marked `typical`, since their wattages are typical draw.
- A session's `settings` are `slackMm` (extra cable added at each end, 0 to 5000, default 300) and `rackGapMm` (the distance between neighbouring racks, 0 to 50000, default 1000). Only sessions have settings.
- A session's `settings.power` holds the electrical assumptions: `voltageV` (100 to 600), `phase` (`single`, `three-wye` or `three-delta`), `pf` (default power factor), `usableFraction` (usable share of a rating for continuous load, 0.8), `normalFeedGuideline` (0.4), `defaultPduRatingA`, `poeEta`, `poeUnknownFraction`, and `factors`: per power class, `kNp` and `kMax` (how much of a nameplate or datasheet-maximum wattage a typical draw is, 0 to 1.5) with an editable `source` note. It is optional; the app fills in defaults for anything missing, and the passive class is always 0.
- Either end of a link or power cord can instead be `{ "external": "ISP handoff" }`: text (up to 100 characters) naming something outside the plan. At most one end of each can be. A rack file counts external ends as part of the rack.
- Rack, placement, PDU, link and power link IDs are unique across a file.
- Categories: `server`, `switch`, `router`, `pdu`, `patch-panel`, `other`.
- Older files are still accepted. A version 1 session had a single `rack` instead of `racks` and is upgraded on import; version 2 files have no PDUs, links or power cords; version 3 files have no routes or settings, so every cable is routed automatically; version 4 files have no `power` details, so each component's `powerW` is read as a nameplate figure. A file at version 5 is refused by older builds.

What importing does:

- **Session**: replaces everything (after asking, if you have work).
- **Components**: merges into your library by ID; imported versions win. It's refused if it would break any of your racks.
- **Rack**: adds the rack, its components, PDUs, links and power cords to your session. If a rack with the same name already exists, you're asked whether to replace that rack or add the import as a new one (named e.g. "Rack A (2)"). It's refused if its component definitions would break your other racks.
- A component with a built-in preset's ID always uses the built-in definition. If the preset doesn't exist in this build, the component is imported as an ordinary one.

## API

| Endpoint | Description |
|---|---|
| `GET /healthz` | `{"status":"ok"}`, for load balancers and health checks |
| `GET /api/meta` | Edition, format version, limits, categories and presets |
| `POST /api/validate` | Checks any file; returns `{ ok, type, errors, normalized }` |
| `POST /api/export?scope=components\|rack\|session` | Takes the current session and returns the requested file as a download. For a rack, add `&rack=<id>`. |

## Project layout

```
core/                    the data model, validation and export building, and the built-in presets
  model.go                 data types, categories, limits
  validate.go              validation, normalization, export building
  meta.go                  what /api/meta reports, and export file names
  presets/components.json  built-in presets (embedded in the binary)
internal/server/         the HTTP side: the API, security headers, timeouts, graceful shutdown
web/                     the frontend (embedded in the binary): index.html, style.css, app.js, geometry.js
cmd/selfhost/            self-hosted server        -> rack-planner
cmd/hosted/              hosted server             -> rack-planner-hosted
cmd/desktop/             standalone application    -> rack-planner-desktop
deploy/                  Dockerfile and the self-hosting compose file
Makefile                 build, dist, test and image targets
```
