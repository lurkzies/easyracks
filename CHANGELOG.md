# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.1] - 2026-12-12

An interface polish release. No file format or behaviour changes.

### Changed
- Sidebar and menu labels are sentence case ("Import config", "Create rack", "Cable lengths").
- Section labels are quiet text instead of tracked capitals, and sidebar spacing now follows a 4px grid.
- Cable lengths and Power settings have their own icons.
- A rack's failover status is a dot with coloured text instead of an outlined pill.
- Buttons fade their colours on hover, and focus rings on the rack hardware share one colour.
- Screenshots in the README and docs are retaken in the dark theme.

## [0.1.0] - 2026-12-05

First public pre-release.

### Added
- Component library with built-in presets and your own components (create, edit, duplicate, delete), including network port groups (role, speed, medium) and C13 and C19 PSUs.
- Up to 50 racks of 1 to 60U, with drag and drop, duplicate, move and delete, and front and rear views.
- Network links between ports, across racks or to something outside the plan, with mismatch warnings.
- Side-mounted PDUs with C13 and C19 outlets, custom order and numbering, and power cords drawn in the PDU's colour.
- Drag-to-connect cables, and connection editing from each unit's and PDU's dialog.
- Cable routing (automatic or by hand) with lengths in meters and feet, a cable list by type and length, and CSV download.
- Power model: wattage with confidence (measured, datasheet, derated), per-rack W_max, W_typ and amps, A/B failover and a Green, Amber or Red report, with editable assumptions.
- Right-click menus on units, racks, PDUs, ports, PSUs, outlets, cables, library items and the canvas.
- Undo and redo (100 steps), autosave in the browser, and JSON import and export with server-side validation.
- Three editions from one codebase: standalone (Windows and Linux), self-hosted and hosted, with Dockerfile and compose file.
- Saved file format version 5; older versions (1 to 4) are still read.

### Security
- A crafted PDU outlet count can no longer force a huge allocation during validation.
- Validation messages are cut to 300 bytes, so a long string in a file is no longer repeated in every error.
- Known unfixed issues are listed in [SECURITY.md](SECURITY.md).

[Unreleased]: https://github.com/lurkzies/easyracks/compare/v0.1.1...HEAD
[0.1.1]: https://github.com/lurkzies/easyracks/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/lurkzies/easyracks/releases/tag/v0.1.0
