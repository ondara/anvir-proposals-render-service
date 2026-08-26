# Deploys render-service/ to Render.com's free web service tier (or any
# other Docker-based host) with Chromium's system dependencies already
# present. Hostinger shared hosting (where the PHP app lives) can't run
# Chromium at all — no root access, no way to install the ~15 system
# libraries Chromium needs — which is why this runs as its own separate
# service instead of alongside the PHP app. See README.md for the full
# picture and RENDER_SERVICE_URL in config/config.php for wiring it up.
#
# Puppeteer's own official image already has every system dependency
# Chromium needs installed, and runs as a non-root user — building on
# plain node:20-slim and apt-get-installing those dependencies by hand is
# the usual alternative, but it's a long, version-fragile package list to
# maintain; this avoids that entirely.
FROM ghcr.io/puppeteer/puppeteer:24.15.0

WORKDIR /usr/src/app

COPY package*.json ./
# Deliberately NOT setting PUPPETEER_SKIP_DOWNLOAD here. That flag would
# skip downloading Chrome and try to reuse whatever's pre-installed in the
# base image instead — but `npm ci` resolves puppeteer per package.json's
# own version range ("^24.15.0"), which can land on a newer patch than the
# exact one this base image was built for, and every Puppeteer release is
# pinned to one specific Chrome build. A mismatch there fails at launch
# with "Could not find Chrome (ver. ...)", naming the version the newer
# Puppeteer wants — not the one actually sitting in the cache. Letting
# `npm ci` download Chrome itself guarantees the Puppeteer in this image
# and the Chrome it launches are always the matched pair, regardless of
# exactly which patch version gets resolved.
RUN npm ci --omit=dev

COPY --chown=pptruser:pptruser index.js ./

ENV PORT=3000
EXPOSE 3000
CMD ["node", "index.js"]
