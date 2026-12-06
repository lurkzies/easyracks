# Minimum review before a release

Automated tests cover validation, the power model and the frontend helpers. This is what only a person with a browser can check.
Run it on a fresh clone with `make build`. About 30 minutes.

## A. Decisions only the maintainer can make

- [ ] **Identity.** `git log --format='%an <%ae>%n%cn <%ce>' | sort -u` shows only the intended address.
- [ ] **Personal data.** `git grep -nI -e hotmail -e '/home/' ` and the same against `git log -p` find nothing private.
- [ ] **Names and trademarks.** The preset names and the disclaimer at the end of the README are acceptable.
- [ ] **AI disclosure.** Read the README section; every statement is one you can stand behind.
- [ ] **Known limitations.** `SECURITY.md` lists what is still open, and nothing fixed.

## B. Run it

- [ ] `make test` passes; `gofmt -l .` prints nothing.
- [ ] `make dist VERSION=x.y.z`, then `sha256sum -c SHA256SUMS` inside `dist/`.
- [ ] Standalone binary: starts, opens the browser, a second launch says "already running", `-version` prints the version.
- [ ] Self-hosted binary: `curl localhost:8080/healthz` and `/api/meta`.
- [ ] Hosted binary: `PORT=8081`, response headers include CSP, `nosniff` and `no-referrer`; SIGTERM shuts it down cleanly.
- [ ] If Docker or Podman is available: both images build and answer `/healthz`.

## C. In the browser (Chromium and Firefox)

- [ ] Create a rack, add units by button and by drag, move one, undo and redo.
- [ ] Rear view: link two ports (click, and drag), plug a PSU into an outlet, unplug, hover tooltips.
- [ ] Right-click: a unit, an empty U, a rack, a PDU, a free port, a cable, a library item, the canvas. Escape and arrow keys work.
- [ ] Cable Lengths dialog and CSV download; route a cable by hand and back to automatic.
- [ ] Power report on a rack with an A/B pair; unplug one feed and see the status change.
- [ ] Export the session, reload the page, import it back: nothing changes.
- [ ] Import `testdata/legacy/session-v4.json`: it loads and is upgraded.
- [ ] Light and dark mode, a narrow window, and keyboard only through a dialog.

## D. The repository page

- [ ] README renders on GitHub: images, links, badges and the anchor links at the top.
- [ ] Private vulnerability reporting is enabled; the repository description and topics are set.
- [ ] The release is marked as a pre-release and has every file from `dist/` plus `SHA256SUMS`.
