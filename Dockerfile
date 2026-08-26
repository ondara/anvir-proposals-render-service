# Deploys render-service/ to Render.com's free web service tier (or any
# other Docker-based host) with Chromium's system dependencies already
# present. Hostinger shared hosting (where the PHP app lives) can't run
# Chromium at all — no root access, no way to install the ~15 system
# libraries Chromium needs — which is why this runs as its own separate
# service instead of alongside the PHP app. See README.md for the full
# picture and RENDER_SERVICE_URL in config/config.php for wiring it up.
#
# Puppeteer's own official image already bundles a matching Chromium build
# plus every system dependency it needs, and runs as a non-root user —
# building on plain node:20-slim and apt-get-installing those dependencies
# by hand is the usual alternative, but it's a long, version-fragile
# package list to maintain; this avoids that entirely.
FROM ghcr.io/puppeteer/puppeteer:24.15.0

# The base image already sets PUPPETEER_EXECUTABLE_PATH to its bundled
# Chromium and runs as the non-root 'pptruser' — both left as-is.
WORKDIR /usr/src/app

COPY package*.json ./
# PUPPETEER_SKIP_DOWNLOAD avoids re-downloading a second Chromium — the
# base image's own copy (matched to the puppeteer version above) is used
# instead.
ENV PUPPETEER_SKIP_DOWNLOAD=true
RUN npm ci --omit=dev

COPY --chown=pptruser:pptruser index.js ./

ENV PORT=3000
EXPOSE 3000
CMD ["node", "index.js"]
