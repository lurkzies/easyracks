# Contributing

Thanks for helping! Bug reports, hardware presets, fixes and docs improvements are all welcome.
Please follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## Setup

You need Go 1.27 or newer (see `go.mod`). Node.js is optional and only used for the frontend unit tests.

```sh
git clone https://github.com/lurkzies/easyracks.git
cd easyracks
make test                 # go vet, go test, and node --test web/ if Node is installed
go run ./cmd/selfhost -dev   # http://localhost:8080, serves web/ from disk so edits show on reload
```

## Before you open a pull request

- Run `make test` and `gofmt -l .` (it should print nothing).
- Write a failing test first for new behaviour, then the code. Logic that can be tested without a browser belongs in
  `core/` (Go) or in the pure helper files `web/geometry.js`, `web/power.js` and `web/menu.js`, which have `node --test` tests.
- Keep it dependency-free: Go standard library only, no cgo, and no frontend build step, framework or npm packages.
- Keep file formats backward compatible. A change to the saved format needs a new `version`, a migration from the older
  ones, and a note in the README's file format section.
- Check frontend changes by hand in a browser, in both the front and rear view, and with undo.
- Update `CHANGELOG.md` under "Unreleased".

## Adding a hardware preset

Presets live in `core/presets/components.json`. Use figures from the manufacturer's public data sheet, say what the power
figure is (typical draw or maximum), and add the preset to the table in the README. Don't copy text or artwork from vendor
documents, and don't add logos.

## AI-assisted contributions

AI-assisted contributions are fine. Please say so in the pull request, review and test everything yourself, and make sure
any generated text doesn't copy material under an incompatible licence.

## Licence of contributions

By contributing you agree your work is licensed under this repository's [MIT licence](LICENSE).
