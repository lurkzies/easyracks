<h1 align="center">Rack Planner</h1>

<p align="center">
  <b>Plan server racks in your browser: units, network cables, power cords and a power report.</b><br>
  Lay out your hardware, wire it up, and see what each rack draws and how long each cable must be.
</p>

<p align="center">
  <img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue">
  <img alt="Go 1.27+" src="https://img.shields.io/badge/go-%E2%89%A51.27-00ADD8">
  <img alt="No dependencies" src="https://img.shields.io/badge/dependencies-none-brightgreen">
  <img alt="Status: pre-release" src="https://img.shields.io/badge/status-pre--release-orange">
</p>

<p align="center">
  <img src="docs/img/rear-view.png" alt="The rear view of two racks with network cables and power cords" width="800">
</p>

- **Plan the whole rack.** Place units, side-mounted PDUs, network links and power cords, in front and rear views.
- **Know what you need.** Per-rack power with A/B failover, and a list of cables to buy by type and length, in meters and feet.
- **Your data stays yours.** Plans live in your browser and move around as plain JSON files you can keep in git. Nothing is uploaded and nothing needs an account.
- **Runs anywhere.** One small program with no dependencies: run it on your own computer, on a server, or host it.

[Install](#1-install) · [Your first rack](#2-your-first-rack) · [Cheat sheet](#3-cheat-sheet) · [Editions](#editions) · [Docs](#documentation) · [Status](#project-status-and-what-has-been-tested)

---

## 1. Install

Pick one. You don't need to install anything else.

| I want to... | Do this |
| --- | --- |
| just use it on my computer | Download the build for your system from the [latest release](../../releases/latest) and run it ([details](#standalone-windows-and-linux)) |
| run it for a team or a home lab | `go run ./cmd/selfhost`, or Docker ([details](#self-hosted)) |
| host it publicly | `go run ./cmd/hosted` behind your own HTTPS ([details](#hosted)) |
| build it myself | `make build` ([details](#building)); needs [Go](https://go.dev/dl/) 1.27 or newer |

Check a download against `SHA256SUMS` from the same release page:

```sh
sha256sum -c --ignore-missing SHA256SUMS     # Linux; on Windows compare with: certutil -hashfile <file> SHA256
```

The standalone build opens http://127.0.0.1:47821 in your browser. That's all there is to installing.

## 2. Your first rack

1. **Add a rack.** Right-click the empty canvas and choose **Create rack…**, give it a name and a height.
2. **Add hardware.** Click the add button on an empty U and pick a component, or drag one from the library onto the rack. Use **Create Component** in the sidebar for your own hardware.
3. **See the back.** Switch to **Rear** above the racks. Every network port, PSU and PDU outlet is shown.
4. **Connect things.** Click a free port, then the port at the other end to link them. Click a PSU and then an outlet to plug it in. Or drag a cable from one end to the other.
5. **Check the power.** Open **Power** in a rack's header for each PDU's load and what happens when one feed fails, and **Cable Lengths** in the sidebar for what to buy.

Everything is saved in your browser as you go. Use **Export Config** to keep a copy or share it, and **Import Config** to load one.

<p align="center">
  <img src="docs/img/front-view.png" alt="The front view of a rack with a context menu open on a unit" width="640">
</p>

## 3. Cheat sheet

| I want to... | Do this |
| --- | --- |
| see everything I can do with something | right-click it (a unit, rack, PDU, port, cable, library item or the canvas) |
| move a unit | drag it, or right-click it and choose **Move up / down** |
| copy a unit or a whole rack | right-click it and choose **Duplicate** |
| link two ports | rear view: click one free port, then the other (or drag between them) |
| route a cable by hand | right-click the cable and choose **Route by hand**, then drag its handles |
| undo or redo | Ctrl+Z and Ctrl+Shift+Z (or Ctrl+Y); ⌘ on a Mac |
| cancel what I'm doing | Escape |
| keep or share a plan | **Export Config** saves it as JSON; **Import Config** loads it again |
| see how much power a rack needs | the totals in its header, or **Power** for the report |
| get a list of cables to buy | **Cable Lengths**, which also downloads a CSV |

## Documentation

- [Features](docs/features.md): everything the app does, in detail
- [File format](docs/file-format.md): the JSON files, limits, and how older versions are read
- [API](docs/api.md): the server's endpoints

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

Download the build for your system from the [latest release](../../releases/latest) (or build it, below) and run it:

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
node --test web/      # optional: the frontend helper tests (cable geometry, power, menus)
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

Presets are read-only in the app; use **Duplicate** to make an editable copy. To change the list, edit `core/presets/components.json` and rebuild.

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

## AI usage disclosure

This project was built with the help of an AI coding assistant, [Claude Code](https://claude.com/claude-code) (Anthropic),
working under the direction of the maintainer. The AI wrote or drafted the code, the tests and the documentation, and ran an
automated security review of the repository. Commits that include AI-written work carry a `Co-Authored-By` trailer. The
maintainer directed the work and is responsible for what is published here. If you find a mistake, please open an issue.

## Project status and what has been tested

This is an early pre-release. Please read this before relying on it:

- **Tested by hand:** Linux, in Chromium and Firefox: the self-hosted and standalone builds, the front and rear views, linking,
  power cords, cable routing, the power report, undo and redo, and import and export.
- **Automated tests:** the Go packages (validation, the power model, the server, the launchers) and the pure frontend helpers
  (cable geometry, power arithmetic, menus).
- **Built but not run by hand:** the Windows build (cross-compiled), and the arm64 and hosted builds, and the Docker images.
  Please report any problems.
- **Not tested:** Safari, mobile browsers (touch drag is implemented but only lightly checked), screen readers, and very large
  plans (the limits are in the [file format](docs/file-format.md)).
- **Known security limitations** are listed in [SECURITY.md](SECURITY.md). The standalone edition is meant for a computer you
  trust, and the hosted edition needs a rate limit in front of it.
- **Power figures are planning estimates.** Check them against your electrical code and with your electrician. Presets use
  typical draw from public data sheets, and real draw varies.

The software is provided as is, without warranty (see [LICENSE](LICENSE)).

## Contributing and licence

Contributions are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md).
Code and docs are [MIT](LICENSE) licensed.

"Cisco", "Catalyst", "HP" and "ProLiant" are trademarks of their owners. This project is independent, not affiliated with or
endorsed by them, and uses the names only to identify hardware. Figures come from the manufacturers' public data sheets.
