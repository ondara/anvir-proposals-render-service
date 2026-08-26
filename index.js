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
// The viewport only matters for the brief moment setContent() first lays the
// page out under normal screen CSS (1000px-wide on-screen slide design,
// before print pagination below takes over) — wide enough that nothing wraps
// differently than the on-screen view. It has no bearing on the actual PDF
// page size any more (see PAGE FORMAT below).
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
 * Does the actual work: renders the proposal to a real, uniformly-sized
 * multi-page PDF and compresses it. Shared by both the legacy synchronous
 * POST /render endpoint and the job-based flow below — the only difference
 * is that this reports progress via the callback as it goes, which the
 * job-based flow uses to update a pollable job record and the legacy
 * endpoint simply ignores.
 *
 * PAGE FORMAT
 * -----------
 * This used to print every .slide as its own single PDF page sized to that
 * slide's own measured content height — meaning "pages" were really just
 * the on-screen slide deck cut into chunks, each a different height. That's
 * gone: every page here is real A4 landscape (297mm x 210mm), the same size
 * as every other page, and content flows across as many of them as it
 * needs via Chromium's own print pagination — the same mechanism a browser
 * uses for "File > Print" on a long web page. A section too tall for one
 * page now splits cleanly onto the next instead of becoming one oversized
 * custom page; a short section still just takes one page. See
 * assets/css/proposal.css's @media print block for the actual page-break
 * rules (which components must never split mid-way, and where a section
 * always starts a fresh page).
 *
 * THREE-PART RENDER
 * ------------------
 * Rendered as three separate page.pdf() calls — cover alone, then every
 * non-cover/non-closing .slide together, then closing alone — merged with
 * pdf-lib, rather than one single call over the whole document. Two things
 * need this split:
 *   1. The anti-plagiarism watermark (.pdf-watermark, position:fixed) is
 *      meant to repeat on every page EXCEPT the cover and closing pages
 *      (which already show the logo directly). Chromium has no CSS way to
 *      say "hide this fixed element on page 1 and the last page only" —
 *      isolating cover/closing into their own print calls lets us just
 *      toggle the watermark's visibility per call instead.
 *   2. The cover is a deliberately full-bleed design (no page margin, photo
 *      to the edge) while the middle content needs no such treatment —
 *      keeping them as separate calls means each can use the page.pdf()
 *      options that actually suit it.
 * Confirmed via a standalone test (multi-page content, position:fixed
 * elements) that Chromium's print pagination genuinely repeats
 * position:fixed elements on every physical page of a single print call —
 * this is what makes the watermark work correctly across however many
 * pages the (variable-length) middle section ends up needing.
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

    await page.setRequestInterception(true);
    page.on('request', async (request) => {
      if (request.resourceType() !== 'image') { request.continue(); return; }
      try {
        const res = await fetch(request.url());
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

    // Switch to 'print' (not 'screen') so assets/css/proposal.css's
    // @media print block actually applies — that's where real A4-landscape
    // sizing and the page-break rules live. The old per-slide approach
    // deliberately forced 'screen' here to avoid that stylesheet; this is
    // the one line that most fundamentally changes what this service does.
    await page.emulateMediaType('print');

    // Guards against printing before self-hosted @font-face files have
    // actually finished loading.
    await page.evaluate(() => document.fonts.ready);

    const totalSlides = await page.$$eval('.slide', (els) => els.length);
    if (totalSlides === 0) {
      const err = new Error('No .slide elements found in the supplied HTML.');
      err.statusCode = 422;
      throw err;
    }

    // Isolates one bucket of .slide elements (by toggling display: none on
    // the rest) and prints it as its own PDF — see the THREE-PART RENDER
    // note above for why. Returns null (nothing to print) if the bucket
    // turns out to be empty, e.g. a proposal with no non-cover/closing
    // content at all.
    async function printBucket(bucket, hideWatermark) {
      await page.evaluate((bucket, hideWm) => {
        document.querySelectorAll('.slide').forEach((el) => {
          const isCover = el.classList.contains('cover-slide');
          const isClosing = el.classList.contains('closing-slide');
          const visible = bucket === 'cover' ? isCover
            : bucket === 'closing' ? isClosing
            : !isCover && !isClosing;
          el.style.display = visible ? '' : 'none';
        });
        const watermark = document.querySelector('.pdf-watermark');
        if (watermark) watermark.style.display = hideWm ? 'none' : '';
        void document.body.offsetHeight; // force layout to settle before measuring/printing
      }, bucket, hideWatermark);

      const visibleCount = await page.$$eval('.slide', (els) => els.filter((el) => el.style.display !== 'none').length);
      if (visibleCount === 0) return null;

      if (job && job.cancelled) {
        const err = new Error('Cancelled by user.');
        err.cancelled = true;
        throw err;
      }

      return page.pdf({
        format: 'A4',
        landscape: true,
        printBackground: true,
        // Full bleed on every part — the page-number caption is stamped
        // afterwards with pdf-lib instead of Puppeteer's own header/footer
        // template, so no margin needs to be reserved for it here.
        margin: { top: '0mm', bottom: '0mm', left: '0mm', right: '0mm' },
        // page.pdf() defaults to a 30-second internal timeout on the print
        // itself (separate from, and in addition to, everything else in
        // this function) — fine for the cover/closing passes, but the
        // "middle" bucket has to lay out and paginate every content page
        // in one Chromium print call, and on a free-tier host's shared,
        // often-throttled CPU that can genuinely take longer than 30s once
        // a proposal runs into double-digit pages with real photos. This
        // was hit in practice: a 4-page proposal rendered fine, a 17-page
        // one failed with "Timed out after waiting 30000ms" — this is
        // exactly that default firing. The overall job is already async
        // and polled for completion (see /render/start below), so there's
        // no reason for this specific internal step to enforce its own
        // separate cap — disabled entirely rather than just raised, so a
        // future, even larger proposal doesn't hit the same wall again.
        timeout: 0,
      });
    }

    onProgress({ status: 'rendering', current: 0, total: 3 });
    const coverBytes = await printBucket('cover', true);
    onProgress({ status: 'rendering', current: 1, total: 3 });
    const middleBytes = await printBucket('middle', false);
    onProgress({ status: 'rendering', current: 2, total: 3 });
    const closingBytes = await printBucket('closing', true);
    onProgress({ status: 'rendering', current: 3, total: 3 });

    const merged = await PDFDocument.create();
    const numberFont = await merged.embedFont(StandardFonts.HelveticaOblique);

    async function appendAll(bytes) {
      if (!bytes) return 0;
      const src = await PDFDocument.load(bytes);
      const copied = await merged.copyPages(src, src.getPageIndices());
      copied.forEach((p) => merged.addPage(p));
      return copied.length;
    }

    await appendAll(coverBytes);
    await appendAll(middleBytes);
    await appendAll(closingBytes);

    // Page numbers, centered near the bottom — every page except the first
    // (cover) and last (closing), matching this app's numbering convention
    // from before (see the removed DOM-based script this replaces, in
    // includes/proposal_template.php).
    const totalPages = merged.getPageCount();
    merged.getPages().forEach((p, i) => {
      if (i === 0 || i === totalPages - 1) return;
      const label = `— ${i + 1} —`;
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

    onProgress({ status: 'compressing', current: 3, total: 3 });
    if (job && job.cancelled) {
      const err = new Error('Cancelled by user.');
      err.cancelled = true;
      throw err;
    }
    const mergedBytes = await merged.save();
    const finalBytes = process.env.USE_GHOSTSCRIPT_COMPRESSION === 'true'
      ? await compressPdf(Buffer.from(mergedBytes))
      : Buffer.from(mergedBytes);
    onProgress({ status: 'done', current: 3, total: 3 });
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

app.listen(PORT, () => console.log(`render-service listening on :${PORT} — build marker: 2026-08-25-a4-landscape-pagination. USE_GHOSTSCRIPT_COMPRESSION=${process.env.USE_GHOSTSCRIPT_COMPRESSION || '(not set — Ghostscript disabled by default)'}`));
