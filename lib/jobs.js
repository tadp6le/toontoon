'use strict';

/**
 * Job manager: one download job at a time (protects the 512MB free tier),
 * progress polling via GET /api/progress/:id, finished file served from a
 * temp directory that self-cleans.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const archiver = require('archiver');

const { downloadEpisodeImages } = require('./downloader');
const { buildChapterCbz, safeName } = require('./packer');

const TMP_DIR = path.join(os.tmpdir(), 'webtoon-cbz-jobs');
const JOB_TTL_MS = 30 * 60 * 1000; // finished files are removed after 30 min

const MAX_EPISODES_PER_JOB = Number(process.env.MAX_EPISODES_PER_JOB || 100);
const MAX_JOB_MB = Number(process.env.MAX_JOB_MB || 400);

if (!fs.existsSync(TMP_DIR)) fs.mkdirSync(TMP_DIR, { recursive: true });

const jobs = new Map();
let queue = Promise.resolve(); // serializes jobs

/** Remove stale jobs/files (called on an interval). */
function cleanup() {
  const now = Date.now();
  for (const [id, job] of jobs) {
    if (job.done && now - job.finishedAt > JOB_TTL_MS) {
      if (job.filePath) fs.promises.unlink(job.filePath).catch(() => {});
      jobs.delete(id);
    }
  }
}
setInterval(cleanup, 5 * 60 * 1000).unref();

/**
 * Create and queue a download job.
 * @param {{url:string, seriesTitle:string, episodes:Array<{no:number,title:string,href:string}>}} input
 * @returns {{id:string}}
 */
function createJob({ url, seriesTitle, episodes, quality, mode }) {
  if (!episodes || !episodes.length) throw new Error('No chapters selected.');
  if (episodes.length > MAX_EPISODES_PER_JOB) {
    throw new Error(`Too many chapters selected (${episodes.length}). Limit is ${MAX_EPISODES_PER_JOB} per job.`);
  }
  const id = crypto.randomUUID();
  const job = {
    id,
    done: false,
    started: false,
    error: null,
    stage: 'queued',
    current: 0,
    total: episodes.length,
    message: 'Waiting in queue…',
    filePath: null,
    filename: null,
    mime: 'application/zip',
    createdAt: Date.now(),
    finishedAt: null,
    bytes: 0,
  };
  jobs.set(id, job);
  queue = queue.then(() => runJob(job, { url, seriesTitle, episodes, quality, mode })).catch(() => {});
  return { id };
}

function setProgress(job, stage, current, total, message) {
  job.stage = stage;
  job.current = current;
  job.total = total;
  if (message) job.message = message;
}

/**
 * Run one job. Output modes:
 *  - 'zip'    (default): one .cbz per chapter, packed into a single .zip
 *  - 'single': ALL chapters' images flattened into one big .cbz, entries named
 *              "<chapter position>_<page>.jpg" so readers keep page order.
 *              The big cbz streams straight to disk, so RAM stays low even
 *              for the huge experiment files.
 */
async function runJob(job, { url, seriesTitle, episodes, quality = 'low', mode = 'zip' }) {
  if (job.done) return; // abandoned before it started
  job.started = true;
  const title = safeName(seriesTitle || 'webtoon');
  try {
    setProgress(job, 'preparing', 0, episodes.length, 'Preparing…');

    const oneBigCbz = mode === 'single' && episodes.length > 1;
    const multiple = episodes.length > 1;
    const outName = oneBigCbz
      ? `${title} - ${episodes.length} chapters.cbz`
      : multiple
        ? `${title} - ${episodes.length} chapters.zip`
        : `${title} - ${safeName(episodes[0].title)} (Ep ${episodes[0].no}).cbz`;
    const outPath = path.join(TMP_DIR, `${job.id}.tmp`);
    job.mime = multiple && !oneBigCbz ? 'application/zip' : 'application/vnd.comicbook+zip';

    let master = null;
    let out = null;
    let written = 0;

    if (multiple) {
      out = fs.createWriteStream(outPath);
      master = archiver('zip', { store: true });
      master.on('warning', () => {});
      master.pipe(out);
    }

    for (let i = 0; i < episodes.length; i++) {
      const ep = episodes[i];
      if (job.abandoned) break;
      setProgress(job, 'downloading', i, episodes.length, `Downloading ${ep.title || 'chapter'}…`);

      const images = await downloadEpisodeImages(ep.href, {
        quality,
        onImage: (imgIdx, imgTotal) => {
          job.message = `Downloading ${ep.title || 'chapter'} — image ${imgIdx}/${imgTotal} (chapter ${i + 1}/${episodes.length})`;
        },
      });

      setProgress(job, 'packing', i, episodes.length, `Packing ${ep.title || 'chapter'}…`);

      if (oneBigCbz) {
        // Flatten: chapter position prefix keeps every page in reading order.
        const prefix = String(i + 1).padStart(3, '0');
        for (const img of images) {
          written += img.buffer.length;
          master.append(img.buffer, { name: `${prefix}_${img.name}` });
        }
      } else {
        const cbzBuffer = await buildChapterCbz(images);
        written += cbzBuffer.length;
        if (multiple) {
          const entry = `${title} - ${safeName(ep.title) || 'chapter'} (Ep ${ep.no}).cbz`;
          master.append(cbzBuffer, { name: entry });
        } else {
          fs.writeFileSync(outPath, cbzBuffer);
        }
      }
      if (written > MAX_JOB_MB * 1024 * 1024) {
        throw new Error(`Job exceeded the ${MAX_JOB_MB}MB size limit. Try fewer chapters at once.`);
      }
      job.bytes = written;
    }

    if (multiple) {
      setProgress(job, 'finalizing', episodes.length, episodes.length, 'Finalizing archive…');
      await master.finalize();
      await new Promise((resolve, reject) => {
        out.on('finish', resolve);
        out.on('error', reject);
      });
    }

    job.filePath = outPath;
    job.filename = outName;
    job.stage = 'done';
    job.message = 'Ready. Your download should start automatically.';
    job.done = true;
    job.finishedAt = Date.now();
    job.bytes = fs.existsSync(outPath) ? fs.statSync(outPath).size : written;
  } catch (err) {
    job.done = true;
    job.finishedAt = Date.now();
    job.stage = 'error';
    job.error = err.message || String(err);
    job.message = job.error;
  }
}

function getJob(id) {
  return jobs.get(id) || null;
}

/** Mark a job abandoned (client gave up) so a queued job can skip itself. */
function abandonJob(id) {
  const job = jobs.get(id);
  if (job && !job.started) job.abandoned = true;
}

module.exports = { createJob, getJob, abandonJob, TMP_DIR };
