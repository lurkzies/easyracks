# File format

Plans are plain JSON, so they can be kept in git and diffed. The app's Import and Export buttons read and write these files.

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
- A component's `powerW` is the wattage as entered. An optional `power` object says how to read it: `class` (`server`, `switch`, `poe-switch`, `firewall`, `storage`, `passive`, `other`; derived from the category when absent), `type` (`nameplate` the default, `datasheet-max`, or `typical`), `typicalW` with `typicalSource` (`measured` or `datasheet`), `pf` (power factor, above 0 up to 1), and for the `poe-switch` class `poe` (`budgetW`, `baseMaxW`, `baseTypW`, optional `expectedPdW`). Defaults live in the app, never in the file, so a component without `power` stays as it is. A placement may carry `power` too (`typicalW`, `typicalSource`, `expectedPdW`) to override one instance. The built-in presets are marked `typical`, since their wattages are typical draw.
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
