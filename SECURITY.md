# Security policy

Rack Planner is a small Go server plus a browser frontend. It serves the page and validates JSON files you import or export.
It stores nothing on the server: your plan lives in your browser (localStorage). The hosted edition is meant to sit behind
the operator's own TLS terminator. Treat plan files from untrusted people like any other input to a web app.

## Reporting a vulnerability

Please use GitHub's private reporting: **Security tab, then "Report a vulnerability"**. Don't open a public issue for
security problems. You can expect an acknowledgement within about a week.

## Supported versions

Only the latest release receives fixes.

## Known limitations in 0.1.0

An automated security review of the whole repository found six issues before this release. One is fixed (a crafted PDU
outlet count could force a huge allocation). The others are known and not yet fixed:

- **Large validation responses.** A crafted file near the 5 MB body limit can make `/api/validate` and `/api/export`
  respond with a much larger body, because long strings are repeated in error messages. This costs the server memory and
  bandwidth per request. If you run the hosted edition publicly, put a rate limit and a response size limit in front of it.
- **CSV export.** Cell text that starts with `=`, `+`, `-` or `@` (for example a unit label) is written as is, so a
  spreadsheet may treat it as a formula. Open exported CSVs with formulas disabled if you don't trust the plan's source.
- **Standalone launcher.** A second launch reopens whatever answers on `127.0.0.1:47821` as "already running". On a shared
  computer another local user could occupy that port. Don't use the standalone edition on a multi-user machine you don't trust.
- **Very large imports.** A crafted plan within the size limits can make the page slow or unresponsive, and because the
  plan is saved in the browser, reloading can stay slow until you clear the site's data.

## Notes

- The server sets security headers (CSP, `nosniff`, no-referrer) in the hosted edition only.
- There are no dependencies beyond the Go standard library, so there is nothing to update for third-party advisories.
