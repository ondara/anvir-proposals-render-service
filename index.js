import express from 'express';
import puppeteer from 'puppeteer';
import { PDFDocument, rgb, StandardFonts } from 'pdf-lib';
import sharp from 'sharp';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const execFileAsync = promisify(execFile);

/**
 * Job store for the progress-reporting render flow (POST /render/start +
 * GET /render/:id/status + GET /render/:id/result). A PDF export used to
 * be one blocking request — the browser had no way to show real progress
 * because it had nothing to poll during the (often longest) part of the
 * work: printing pages server-side, before any bytes exist to stream back
 * at all. Splitting it into a job lets the browser poll actual progress
 * during that phase, then real byte-transfer progress once the finished
 * PDF is ready to download — genuine start-to-finish progress, not a
 * simulated bar.
 *
 * In-memory Map is fine here: this is a single-process Node service with
 * low concurrency (internal proposal tool, not public-facing), so there's
 * no need for a real job queue. Finished/errored jobs are swept out after
 * 10 minutes so a job nobody ever collected doesn't leak memory forever.
 */
const jobs = new Map();
setInterval(() => {
  const cutoff = Date.now() - 10 * 60 * 1000;
  for (const [id, job] of jobs) {
    if (job.createdAt < cutoff) jobs.delete(id);
  }
}, 60 * 1000).unref();

const app = express();
app.use(express.json({ limit: '25mb' }));

const PORT = process.env.PORT || 3000;
// Every .slide is a fixed 1000px-wide design (see assets/css/proposal.css).
// The viewport just needs to be at least that wide so nothing wraps or
// reflows differently than intended; height is irrelevant since we measure
// and print each .slide individually below.
const VIEWPORT = { width: 1200, height: 900 };

let browserPromise = null;
function getBrowser() {
  // Reuse one browser instance across requests instead of paying Chromium's
  // ~1-2s launch cost on every single PDF export.
  //
  // If that one Chromium process crashes (memory pressure being the most
  // likely cause under sustained use), browserPromise was previously left
  // pointing at a dead browser forever — nothing ever told it to relaunch.
  // Every request after that point tried to use a corpse of a connection,
  // which tears down the socket mid-request and shows up on the PHP side
  // as "Connection closed" rather than a clean error — requiring someone
  // to manually restart the whole service to recover. The 'disconnected'
  // listener below clears the cached promise the moment Chromium goes
  // away, so the next request transparently launches a fresh instance
  // instead of failing forever.
  if (!browserPromise) {
    browserPromise = puppeteer.launch({
      headless: 'new',
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
      // Puppeteer's own safety-net timeout for every individual command it
      // sends to Chrome, independent of (and in addition to) the timeout
      // options on specific calls like page.pdf()/page.setContent() below
      // — defaults to 3 minutes. Disabled for the same reason as those:
      // a large, photo-heavy proposal on a free-tier host's shared CPU can
      // legitimately take a while, this service's job is already
      // async/polled so nothing needs an internal hard cap, and the
      // three timeouts in this file are exactly the progression a bigger
      // proposal would trip one at a time otherwise (already hit at 30s
      // and 60s on a 17-page proposal before either was raised).
      protocolTimeout: 0,
    });
    browserPromise.then((browser) => {
      browser.once('disconnected', () => {
        console.error('Chromium disconnected/crashed — will relaunch on next request.');
        browserPromise = null;
      });
    }).catch(() => {
      // Launch itself failed — clear the cache so the next request retries
      // instead of getting stuck on a rejected promise forever.
      browserPromise = null;
    });
  }
  return browserPromise;
}

/**
 * Best-effort Ghostscript recompression pass on the final merged PDF — see
 * getCompressionSettings() below for the primary size-reduction mechanism
 * (per-image recompression at request-interception time), which is what
 * actually matters now. This pass is OFF by default (see
 * USE_GHOSTSCRIPT_COMPRESSION at the bottom) because direct testing found it
 * corrupts at least one embedded image into solid black on this proposal's
 * cover, regardless of PDFSETTINGS preset — kept as an opt-in in case a
 * future Ghostscript version fixes that, or for hosts where the per-image
 * pass alone isn't enough. Never turns a successful render into a failed
 * one, or a smaller file into a larger one — falls back to the uncompressed
 * bytes on any failure or non-improvement.
 */
const GS_COMMAND = process.platform === 'win32' ? 'gswin64c' : 'gs';

async function compressPdf(inputBytes) {
  let dir;
  try {
    dir = await mkdtemp(join(tmpdir(), 'proposal-pdf-'));
    const inPath = join(dir, 'in.pdf');
    const outPath = join(dir, 'out.pdf');
    await writeFile(inPath, inputBytes);

    await execFileAsync(GS_COMMAND, [
      '-sDEVICE=pdfwrite',
      '-dCompatibilityLevel=1.4',
      '-dPDFSETTINGS=/printer',
      '-dNOPAUSE', '-dBATCH', '-dQUIET',
      `-sOutputFile=${outPath}`,
      inPath,
    ], { timeout: 240000, maxBuffer: 1024 * 1024 * 20 });

    const compressed = await readFile(outPath);
    const beforeMB = (inputBytes.length / 1024 / 1024).toFixed(1);
    const afterMB = (compressed.length / 1024 / 1024).toFixed(1);
    if (compressed.length > 0 && compressed.length < inputBytes.length) {
      console.log(`PDF compression: ${beforeMB}MB -> ${afterMB}MB`);
      return compressed;
    }
    console.warn(`PDF compression ran but didn't shrink the file (${beforeMB}MB in, ${afterMB}MB out) — sending the original.`);
    return inputBytes;
  } catch (err) {
    const beforeMB = (inputBytes.length / 1024 / 1024).toFixed(1);
    console.error(`PDF compression pass FAILED (sending uncompressed ${beforeMB}MB original instead) — reason: ${err.code === 'ENOENT' ? 'Ghostscript ("gs") is not installed on this server' : err.killed ? 'Ghostscript timed out' : err.message}`);
    return inputBytes;
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Maps a 1-10 Settings-page compression level to actual JPEG quality and
 * a resolution scale factor. Level 10 = the exact settings this app was
 * tested and confirmed at (quality 70, full per-placement resolution —
 * see PHOTO_SIZE_BY_PATH below). Level 1 scales BOTH quality and
 * resolution down together, since quality alone can't reach a dramatic
 * size reduction without looking genuinely bad well before it gets
 * there — resolution is the lever with more room left to give.
 */
function getCompressionSettings(level) {
  const clamped = Math.max(1, Math.min(10, Number(level) || 10));
  const quality = Math.round(35 + (clamped - 1) * (35 / 9)); // 35 (level 1) -> 70 (level 10)
  const resolutionScale = 0.4 + (clamped - 1) * (0.6 / 9); // 0.4 (level 1) -> 1.0 (level 10)
  return { quality, resolutionScale };
}

// A page number caption ("— N —") is stamped onto every middle page after
// merging (see renderProposalPdf below) using pdf-lib's built-in Helvetica
// Oblique rather than embedding the brand's Cormorant Garamond italic —
// this is a two-character caption, not brand-critical body text, and
// avoiding a font-embedding dependency here keeps render-service a
// self-contained deployable folder with no copy of assets/fonts/ to keep
// in sync. Revisit if exact font parity on this caption ever matters more
// than that simplicity.
const PAGE_NUMBER_SIZE = 9;
const PAGE_NUMBER_COLOR = rgb(0.541, 0.522, 0.467); // approximates proposal.css's --muted

/**
 * Does the actual work: prints every .slide as its own separate PDF page —
 * sized to that slide's OWN measured content height, not a fixed page size
 * — then merges them with pdf-lib and compresses the result. Shared by both
 * the legacy synchronous POST /render endpoint and the job-based flow
 * below — the only difference is that this reports progress via the
 * callback as it goes, which the job-based flow uses to update a pollable
 * job record and the legacy endpoint simply ignores.
 *
 * PAGE FORMAT — back to variable-height-per-slide, on purpose
 * -------------------------------------------------------------
 * A uniform-A4-landscape version of this (real Chromium print pagination,
 * content flowing across as many same-size pages as needed) was tried
 * instead of this per-slide approach. It looked right on short test
 * proposals, but on real, longer ones it sliced chapter-hero sections
 * (photo + title block, ~480px tall) straight across a page boundary
 * whenever one happened to land near the bottom of a page — CSS's
 * `page-break-inside: avoid` is only ever a best-effort hint, and every
 * "keep this together" rule added to chase it down just moved the problem
 * elsewhere. Reverted back to this: every .slide is measured and printed
 * as its own single PDF page at its own real height, so there is no page
 * boundary for anything to land on top of in the first place — nothing to
 * split, ever, by construction. The tradeoff (pages differ in physical
 * size depending on how much content is on each) is exactly what this app
 * looked like before the A4-landscape experiment, and is the same
 * tradeoff Print-to-PDF-from-browser always had — accepted as the price of
 * every page always looking clean. Hosting this on Render.com's free tier
 * instead of a paid VPS (the actual original goal) has nothing to do with
 * page sizing — that's all in Dockerfile/render.yaml below and is
 * unaffected by this.
 *
 * The watermark (.pdf-watermark, position:fixed) doesn't need any special
 * multi-pass handling here the way real print pagination did — each slide
 * is printed in total isolation as a lone page, so its visibility is just
 * toggled per slide in the same evaluate() call that measures it (shown on
 * every slide except cover/closing, which already show the logo directly).
 */
async function renderProposalPdf(html, onProgress = () => {}, job = null, compressionLevel = 10) {
  const { quality: jpegQuality, resolutionScale } = getCompressionSettings(compressionLevel);
  let page;
  try {
    let browser = await getBrowser();
    try {
      page = await browser.newPage();
    } catch (err) {
      console.error('newPage() failed on cached browser, forcing relaunch:', err.message);
      browserPromise = null;
      browser = await getBrowser();
      page = await browser.newPage();
    }
    await page.setViewport(VIEWPORT);
    // A descriptive User-Agent so third-party hosts this page pulls
    // resources from (map tiles, etc.) see a real, identifiable client
    // rather than an anonymous default "HeadlessChrome" string — some
    // providers treat the default as a signal of bot/scraper traffic.
    await page.setUserAgent('AnvirProposalsRenderService/1.0 (+PDF export; safari proposal tool)');

    // Compress every image before Chromium ever embeds it in the PDF — see
    // getCompressionSettings() above and PHOTO_SIZE_BY_PATH below for why
    // these specific target widths. Unchanged from before: this logic has
    // nothing to do with page sizing, only with keeping exported file size
    // reasonable.
    const PHOTO_SIZE_BY_PATH = [
      { match: '/uploads/covers/', width: 1050 },
      { match: '/uploads/highlights/', width: 750 },
      { match: '/uploads/upgrades/', width: 750 },
      { match: '/uploads/callouts/', width: 600 },
      { match: '/uploads/accommodations/', width: 500 },
      { match: '/uploads/activities/', width: 500 },
    ];
    const DEFAULT_PHOTO_WIDTH = 1050;

    // Free-tier hosts like Render's have limited RAM (512MB on the free
    // plan), and Chromium fires off requests for every image on a page
    // nearly all at once — each one held in memory here (the original
    // fetched bytes, a decoded raster, and a re-encoded buffer, all at the
    // same time) adds up fast on a page with dozens of photos, which a
    // real 30+ page proposal has. Capping how many of these run
    // concurrently keeps peak memory bounded no matter how many images a
    // page requests at once — a little slower per proposal in exchange for
    // not getting OOM-killed mid-render on a big one, which looks to the
    // browser like render-service just vanishing mid-poll (a truncated
    // response causing "Unexpected end of JSON input" — see the retry/
    // validation added around this in proposal-pdf-status.php and
    // proposal-view.js for the other half of hardening against this).
    const MAX_CONCURRENT_IMAGE_JOBS = 4;
    let activeImageJobs = 0;
    const imageJobQueue = [];
    function runImageJob(fn) {
      const run = () => {
        activeImageJobs++;
        fn().finally(() => {
          activeImageJobs--;
          const next = imageJobQueue.shift();
          if (next) next();
        });
      };
      if (activeImageJobs < MAX_CONCURRENT_IMAGE_JOBS) run();
      else imageJobQueue.push(run);
    }

    await page.setRequestInterception(true);
    page.on('request', (request) => {
      if (request.resourceType() !== 'image') { request.continue(); return; }
      // This per-image fetch+recompress pipeline exists ONLY for this app's
      // own uploaded photos (always served under /uploads/ — see
      // UPLOAD_URL_* in config/config.php and PHOTO_SIZE_BY_PATH above).
      // Since the Itinerary Route Map feature started embedding third-party
      // map tiles as <img>/background images, every one of THOSE was also
      // being routed through here — a redundant second fetch of each tile
      // (on top of Chromium's own request for it), followed by a full
      // sharp decode + resize + re-encode, including the slow
      // compressionLevel: 9 PNG path for any tile with an alpha channel
      // (routine for raster map tiles). With MAX_CONCURRENT_IMAGE_JOBS
      // capping this at 4 at a time, a route map's worth of tiles — easily
      // dozens depending on zoom/bounding box, and potentially several
      // maps per proposal — turned into minutes of unnecessary CPU-bound
      // work on Render's free-tier CPU. This is the actual cause of a
      // 5-page proposal taking 25+ minutes to export. Map tiles don't need
      // this app's photo-compression pipeline at all (the tile provider
      // already serves appropriately-sized, already-compressed images), so
      // skip straight past the recompress pipeline for anything not under
      // /uploads/ — BUT still route it through the same runImageJob queue
      // below rather than calling request.continue() immediately. Doing
      // that unthrottled (as a first pass at this fix did) let Chromium
      // fire off every map tile request the instant the page asked for
      // them, fully in parallel with whatever uploaded photos were already
      // mid fetch+sharp processing — on a proposal with both a busy route
      // map (dozens of tiles) and several photos, that's enough simultaneous
      // in-flight image data to spike past Render's free-tier 512MB RAM cap.
      // The OS then SIGKILLs the process outright, which is exactly why
      // Render's logs showed clean, back-to-back "listening on" restart
      // lines with no error or stack trace logged in between — a crash that
      // never got a chance to log anything, not a caught exception. Waiting
      // on this request's own 'requestfinished'/'requestfailed' event (not
      // just on request.continue() resolving, which happens instantly and
      // wouldn't actually throttle anything) keeps total concurrent
      // in-flight image traffic — tiles and photos combined — capped at
      // MAX_CONCURRENT_IMAGE_JOBS, trading a little latency for not
      // crashing outright.
      if (!request.url().includes('/uploads/')) {
        runImageJob(() => new Promise((resolve) => {
          const onSettled = (settledRequest) => {
            if (settledRequest !== request) return;
            page.off('requestfinished', onSettled);
            page.off('requestfailed', onSettled);
            resolve();
          };
          page.on('requestfinished', onSettled);
          page.on('requestfailed', onSettled);
          request.continue();
        }));
        return;
      }
      runImageJob(async () => {
        try {
          // A hard cap on the internal fetch so one slow or unreachable
          // image can't hang this job indefinitely — previously unbounded.
          // An earlier "Lost contact with the PDF render service
          // mid-render" report traced back to this same code path once
          // large numbers of image requests (including, at the time, map
          // tiles) started flowing through it.
          const fetchController = new AbortController();
          const fetchTimeout = setTimeout(() => fetchController.abort(), 20000);
          let res;
          try {
            res = await fetch(request.url(), { signal: fetchController.signal });
          } finally {
            clearTimeout(fetchTimeout);
          }
          if (!res.ok) { request.continue(); return; }
          const original = Buffer.from(await res.arrayBuffer());
          const meta = await sharp(original).metadata();
          let body, contentType;
          if (meta.hasAlpha) {
            body = await sharp(original)
              .resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
              .png({ compressionLevel: 9 })
              .toBuffer();
            contentType = 'image/png';
          } else {
            const tier = PHOTO_SIZE_BY_PATH.find((t) => request.url().includes(t.match));
            const baseWidth = tier ? tier.width : DEFAULT_PHOTO_WIDTH;
            const targetWidth = Math.round(baseWidth * resolutionScale);
            body = await sharp(original)
              .resize({ width: targetWidth, height: targetWidth, fit: 'inside', withoutEnlargement: true })
              .jpeg({ quality: jpegQuality, mozjpeg: true })
              .toBuffer();
            contentType = 'image/jpeg';
          }
          request.respond({ status: 200, contentType, body });
        } catch (err) {
          console.warn(`Image pre-compression failed for ${request.url()}, using original: ${err.message}`);
          request.continue();
        }
      });
    });

    onProgress({ status: 'loading' });
    // proposal_template.php includes a <base href> pointing at SITE_URL
    // when $forPdf is true, so relative asset paths (../assets/...,
    // ../uploads/...) resolve against the real site over HTTP exactly like
    // a normal browser navigation would.
    //
    // waitUntil: 'networkidle0' means this doesn't resolve until every
    // image request has actually finished — including the fetch+sharp
    // round-trip each one goes through above, not just the original
    // request. That's deliberately slower than a plain page load in
    // exchange for correctness (printing before an image is ready would
    // mean a blank/broken photo in the PDF), and on a free-tier host's
    // shared CPU plus normal internet latency to fetch each original
    // photo, a proposal with dozens of real photos can take a while to
    // fully settle. Hit in practice: this timeout (previously 60000ms)
    // fired as "Navigation timeout of 60000 ms exceeded" on a 17-page,
    // photo-heavy proposal right after fixing the same category of issue
    // on page.pdf() below — same root cause, different default. Disabled
    // here too, for the same reason: the job is already async/polled from
    // the PHP side, so no internal step needs its own hard cap.
    await page.setContent(html, { waitUntil: 'networkidle0', timeout: 0 });

    // page.pdf() switches Chromium to "print" media type by default before
    // rendering — and assets/css/proposal.css still has an @media print
    // block (left over from an old browser "File > Print to PDF" fallback,
    // predating this render service, plus a short-lived A4-landscape
    // experiment — see the PAGE FORMAT note above) that redefines .slide's
    // width/padding/min-height for print. Without this line, every slide
    // gets *measured* under normal screen CSS (1000px wide) but then
    // *rendered* under that print CSS instead — a mismatch that would throw
    // off both the page width and the per-slide height this function
    // measures below. Forcing 'screen' means Chromium never touches that
    // stylesheet at all — what gets measured is exactly what gets printed.
    await page.emulateMediaType('screen');

    // Guards against printing before self-hosted @font-face files have
    // actually finished loading.
    await page.evaluate(() => document.fonts.ready);

    const slideHandles = await page.$$('.slide');
    if (slideHandles.length === 0) {
      const err = new Error('No .slide elements found in the supplied HTML.');
      err.statusCode = 422;
      throw err;
    }

    const merged = await PDFDocument.create();
    const numberFont = await merged.embedFont(StandardFonts.HelveticaOblique);

    // .slide is a fixed width: 1000px in assets/css/proposal.css by design
    // — it should never actually vary, so there's no need to (and, as it
    // turns out, real risk in trying to) re-measure it per slide. Only
    // height is genuinely dynamic per page.
    const SLIDE_WIDTH_PX = 1000;
    const total = slideHandles.length;
    onProgress({ status: 'rendering', current: 0, total });

    let i = 0;
    for (const slide of slideHandles) {
      if (job && job.cancelled) {
        const err = new Error('Cancelled by user.');
        err.cancelled = true;
        throw err;
      }

      // Isolate (hide every other .slide, show this one), toggle the
      // watermark for this slide, AND measure its height — all in one
      // evaluate call. Doing this as separate round-trips (evaluate() to
      // toggle display, then a separate boundingBox() call) was the actual
      // bug behind pages going missing in the original version of this
      // approach: if Chrome's layout hadn't fully settled between the two
      // calls, the measurement could come back empty for the just-shown
      // slide, and an empty box silently skipped it. One evaluate call,
      // with an explicit forced-reflow read (`offsetHeight`) before
      // measuring, removes that race entirely.
      const height = await page.evaluate((target) => {
        const isCover = target.classList.contains('cover-slide');
        const isClosing = target.classList.contains('closing-slide');
        document.querySelectorAll('.slide').forEach((el) => {
          el.style.display = (el === target) ? '' : 'none';
        });
        // Cover and closing already show the Anvir logo directly, so the
        // repeating anti-plagiarism watermark stays hidden on just those
        // two; every other slide shows it.
        const watermark = document.querySelector('.pdf-watermark');
        if (watermark) watermark.style.display = (isCover || isClosing) ? 'none' : '';
        // .slide has `margin: 26px auto` in the base stylesheet — meant for
        // on-screen display. Actively wrong once this slide is the only
        // visible content and we're printing a page sized to its own box:
        // page.pdf() renders from the viewport's top-left origin (0,0),
        // not cropped to the element's actual position, so with the
        // centering margin still in place the printed page and the
        // slide's real box don't line up.
        target.style.margin = '0';
        void document.body.offsetHeight; // force layout to settle
        return target.getBoundingClientRect().height;
      }, slide);

      i++;
      if (!height) { onProgress({ status: 'rendering', current: i, total }); continue; } // genuinely display:none by design

      const pdfBytes = await page.pdf({
        width: `${SLIDE_WIDTH_PX}px`,
        height: `${Math.ceil(height)}px`,
        printBackground: true,
        margin: { top: 0, right: 0, bottom: 0, left: 0 },
        pageRanges: '1',
        // page.pdf() defaults to a 30-second internal timeout — plenty for
        // one slide normally, but disabled anyway (same reasoning as
        // page.setContent() and puppeteer.launch() above: the overall job
        // is already async/polled, so no internal step needs its own hard
        // cap on a free-tier host's slower, shared CPU).
        timeout: 0,
      });

      const singlePagePdf = await PDFDocument.load(pdfBytes);
      const [copiedPage] = await merged.copyPages(singlePagePdf, [0]);
      merged.addPage(copiedPage);
      onProgress({ status: 'rendering', current: i, total });
    }

    // Page numbers, centered near the bottom — every page except the first
    // (cover) and last (closing). Still stamped post-merge with pdf-lib
    // (Helvetica Oblique) rather than reviving the old DOM-based
    // page-number script in proposal_template.php — that script is still
    // screen-only there (see the `!$forPdf` guard), and there's no reason
    // to bring it back now that this works and doesn't depend on the page
    // format above at all.
    const totalPages = merged.getPageCount();
    merged.getPages().forEach((p, idx) => {
      if (idx === 0 || idx === totalPages - 1) return;
      const label = `— ${idx + 1} —`;
      const { width } = p.getSize();
      const textWidth = numberFont.widthOfTextAtSize(label, PAGE_NUMBER_SIZE);
      p.drawText(label, {
        x: (width - textWidth) / 2,
        y: 22,
        size: PAGE_NUMBER_SIZE,
        font: numberFont,
        color: PAGE_NUMBER_COLOR,
      });
    });

    onProgress({ status: 'compressing', current: total, total });
    if (job && job.cancelled) {
      const err = new Error('Cancelled by user.');
      err.cancelled = true;
      throw err;
    }
    const mergedBytes = await merged.save();
    const finalBytes = process.env.USE_GHOSTSCRIPT_COMPRESSION === 'true'
      ? await compressPdf(Buffer.from(mergedBytes))
      : Buffer.from(mergedBytes);
    onProgress({ status: 'done', current: total, total });
    return finalBytes;
  } finally {
    if (page) await page.close();
  }
}

app.post('/render', async (req, res) => {
  const { html, compressionLevel } = req.body || {};
  if (!html || typeof html !== 'string') {
    return res.status(400).json({ error: 'Request body must be JSON with an "html" string field.' });
  }
  try {
    const finalBytes = await renderProposalPdf(html, undefined, null, compressionLevel);
    res.set('Content-Type', 'application/pdf');
    res.send(finalBytes);
  } catch (err) {
    console.error('Render failed:', err);
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

// ---- Job-based flow (progress reporting) ----

app.post('/render/start', (req, res) => {
  const { html, compressionLevel } = req.body || {};
  if (!html || typeof html !== 'string') {
    return res.status(400).json({ error: 'Request body must be JSON with an "html" string field.' });
  }

  const jobId = randomUUID();
  const job = { status: 'queued', current: 0, total: 0, bytes: null, error: null, cancelled: false, createdAt: Date.now() };
  jobs.set(jobId, job);

  renderProposalPdf(html, (update) => Object.assign(job, update), job, compressionLevel)
    .then((bytes) => { if (!job.cancelled) { job.status = 'done'; job.bytes = bytes; } })
    .catch((err) => {
      if (err.cancelled) {
        job.status = 'cancelled';
        return;
      }
      console.error('Render job failed:', err);
      job.status = 'error';
      job.error = err.message;
    });

  res.json({ jobId });
});

app.post('/render/:jobId/cancel', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Unknown or expired job.' });
  job.cancelled = true;
  job.status = 'cancelled';
  res.json({ success: true });
});

app.get('/render/:jobId/status', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Unknown or expired job.' });
  res.json({ status: job.status, current: job.current, total: job.total, error: job.error });
});

app.get('/render/:jobId/result', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Unknown or expired job.' });
  if (job.status === 'error') return res.status(500).json({ error: job.error });
  if (job.status !== 'done') return res.status(425).json({ error: 'Job is not finished yet.' });

  res.set('Content-Type', 'application/pdf');
  res.send(job.bytes);
  jobs.delete(req.params.jobId);
});

app.get('/health', (req, res) => res.json({ ok: true }));

app.listen(PORT, () => console.log(`render-service listening on :${PORT} — build marker: 2026-09-01-throttle-tile-requests. USE_GHOSTSCRIPT_COMPRESSION=${process.env.USE_GHOSTSCRIPT_COMPRESSION || '(not set — Ghostscript disabled by default)'}`));
