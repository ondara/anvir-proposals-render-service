# render-service

Small Node/Express service that renders the Anvir Safaris proposal HTML in
headless Chromium (via Puppeteer) and returns a real, uniformly-sized PDF —
every page is A4 landscape (297mm x 210mm), with content flowing across as
many pages as it needs, the same way a browser's own "Print to PDF" would
paginate a long web page. This replaces the old Dompdf pipeline in
`public/proposal-pdf.php`, and (as of the A4-landscape rework) an earlier
version of this same service that printed one PDF page per `.slide`
element sized to that slide's own content height — pages of varying size,
not real print pagination.

## Why this exists

Dompdf approximates CSS rather than rendering it — no CSS Grid support at
all, partial/buggy Flexbox, and several quirks specific to its own layout
engine (inline-block whitespace sensitivity, percentage-width rounding,
absolute-positioning edge cases). Every one of those needed its own
Dompdf-only CSS override in `proposal_template.php`, and new ones kept
surfacing. Headless Chromium is a real browser — it renders exactly what
you'd see in Chrome, with zero special-case CSS required.

## Local setup (XAMPP dev machine)

```bash
cd render-service
npm install
npm start
```

This starts the service on `http://127.0.0.1:3000`. Leave it running
alongside Apache while you work — `public/proposal-pdf.php` calls it over
HTTP for every PDF export, using the `RENDER_SERVICE_URL` constant in
`config/config.php`.

Check it's alive: `curl http://127.0.0.1:3000/health` should return `{"ok":true}`.

## How it fits into the app

```
public/proposal-pdf.php
  → builds the full proposal HTML via includes/proposal_template.php
    ($forPdf = true, which adds a <base href> so relative asset paths
    resolve against SITE_URL — see config/config.php)
  → POSTs { html: "..." } to RENDER_SERVICE_URL (this service)
  → this service loads it in headless Chromium under print media, then
    prints it in 3 passes — the cover slide alone, every other slide
    together (this is the pass that can span any number of A4-landscape
    pages), then the closing slide alone — and merges them into one final
    PDF with pdf-lib, stamping page numbers onto the middle pages as it
    goes. See the PAGE FORMAT and THREE-PART RENDER comments on
    renderProposalPdf() in index.js for exactly why it's split this way
    (short version: the anti-plagiarism watermark needs to be hidden on
    just the cover/closing pages, and the cover is full-bleed while the
    rest isn't).
  → returns the merged PDF binary
  → proposal-pdf.php streams it to the browser as a download
```

## Production deployment

Hostinger shared hosting (where the PHP app is deployed) **cannot run
Chromium** — no root access, no way to install its system dependencies.
This service needs to run somewhere else that supports Node.js + Chromium.

**Chosen approach: Render.com's free web service tier ($0/month).** This
folder has a `Dockerfile` (built on Puppeteer's official Chromium-ready
image) and a `render.yaml` blueprint — see the comments in `render.yaml`
for the exact deploy steps and the free tier's trade-offs (spins down
after 15 minutes idle, ~1 minute cold-start on the next request). At the
volume this app actually generates PDFs at, that trade-off is worth
$0/month over paying for always-on hosting.

Other options, if those trade-offs ever stop being worth it:
- **Railway Hobby** ($5/month flat) — always-on, no cold start, simplest
  to operate day-to-day.
- **Browserless.io** — a hosted headless-Chrome API (1,000 free units/month,
  then metered); you'd swap Puppeteer's local `puppeteer.launch()` for
  `puppeteer.connect({ browserWSEndpoint })` pointed at their endpoint
  instead of running Chromium yourself, removing the need to run this
  service at all.
- **A small VPS** (DigitalOcean, Hetzner, etc.) running this service behind
  `pm2` or a systemd unit — not needed at this app's PDF volume, but the
  most control if requirements grow.

Whichever you choose, update `RENDER_SERVICE_URL` and `SITE_URL` in
`config/config.php` to the real production values, and make sure
`SITE_URL` is a URL the render service can actually reach — if
`render-service` runs on a different host than the PHP app, that means the
PHP app's domain needs to be publicly reachable over HTTPS (which it
already is on Hostinger), not `127.0.0.1`.

## Notes

- The service reuses one Chromium instance across requests (see
  `getBrowser()` in `index.js`) rather than launching a fresh one per PDF —
  keep that in mind if you deploy behind a process manager that restarts
  on every request (defeats the point; use a long-running process).
- Page sizing and pagination now come from `assets/css/proposal.css`'s
  `@media print` block (real `@page { size: A4 landscape }`, plus
  `page-break-inside: avoid` on the components that must never split
  mid-way) rather than from anything in this file — if a new section type
  needs to stay on one page, or is meant to flow across several, that's a
  CSS change there, not a code change here.
- `page.pdf()` requires Chromium's headless PDF printing, which needs no
  special OS packages beyond what Puppeteer's own Chromium download
  bundles — no PHP GD extension, no local font installation (fonts are
  loaded the same way a browser loads any webpage: from
  `assets/fonts/*.ttf` via `@font-face` in `proposal.css`).
