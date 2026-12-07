'use strict';

/**
 * Episode downloader: fetch the viewer page, collect the image URLs from
 * div#_imageList (img[data-url]), download them sequentially with a small
 * politeness delay and retries.
 *
 * Image quality (verified against the webtoon-phinf CDN):
 *  - JPEG pages (episodes of older series): the viewer serves "?type=q90".
 *    The CDN accepts lower JPEG quality params (q50 gives ~45% smaller files,
 *    identical pixel dimensions).
 *  - PNG pages (most Canvas/newer series): qNN params have no effect; the
 *    smallest valid variant is "?type=opti" (the optimized PNG the viewer
 *    itself uses, ~62% smaller than the raw PNG, same dimensions).
 * So "low"/"medium"/"high" map to q50/q70/q90 for JPEGs, and always opti for
 * PNGs. If a rewritten URL fails, we retry the exact URL the viewer served.
 */

const { fetchText, BROWSER_HEADERS } = require('./scraper');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const QUALITY_BY_LEVEL = {
  low: 'q50',
  medium: 'q70',
  high: 'q90',
};

/** Rewrite an image URL to the requested quality variant.
 *  Returns null when we should use the URL exactly as the viewer served it. */
function qualityUrl(url, quality) {
  if (!quality || quality === 'original') return null;
  const path = url.split('?')[0].toLowerCase();
  const isPng = path.endsWith('.png') || /_png\//.test(path);
  const isJpg = path.endsWith('.jpg') || path.endsWith('.jpeg') || /_jpeg\//.test(path);
  if (!isPng && !isJpg) return null; // unknown type: leave untouched
  try {
    const u = new URL(url);
    u.searchParams.delete('type');
    u.searchParams.set('type', isPng ? 'opti' : QUALITY_BY_LEVEL[quality] || 'q50');
    return u.toString();
  } catch {
    return null;
  }
}

const EXT_BY_TYPE = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

/** Extract ordered image URLs from a viewer page. */
function extractImageUrls(html) {
  const { load } = require('cheerio');
  const $ = load(html);
  const urls = $('#_imageList img[data-url]')
    .map((_, el) => $(el).attr('data-url').trim())
    .get()
    .filter(Boolean);
  if (urls.length) return urls;
  // Fallback: regex scan of the _imageList block (in case markup shifts).
  const i = html.indexOf('_imageList');
  if (i >= 0) {
    const seg = html.slice(i, html.indexOf('</div>', i) + 6);
    const m = seg.match(/data-url="([^"]+)"/g) || [];
    return m.map((s) => s.replace(/data-url="([^"]+)"/, '$1'));
  }
  return [];
}

/** Get the image URLs for one episode. */
async function getEpisodeImages(href) {
  const html = await fetchText(href, { referer: 'https://www.webtoons.com/' });
  const urls = extractImageUrls(html);
  if (!urls.length) {
    throw new Error(`No images found on viewer page ${href} (site markup may have changed, or the episode is geo/age restricted).`);
  }
  return urls;
}

/** Download a single image with retries. Returns {buffer, contentType, ext}. */
async function downloadImage(url, { retries = 3, timeoutMs = 30000 } = {}) {
  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let res;
      try {
        res = await fetch(url, {
          headers: {
            'User-Agent': BROWSER_HEADERS['User-Agent'],
            'Referer': 'https://www.webtoons.com/',
            'Accept': 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
          },
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
      if (!res.ok) throw new Error(`HTTP ${res.status} for image`);
      const contentType = (res.headers.get('content-type') || 'image/jpeg').split(';')[0].toLowerCase();
      if (!contentType.startsWith('image/')) throw new Error('Response is not an image (got ' + contentType + ')');
      const buffer = Buffer.from(await res.arrayBuffer());
      if (buffer.length < 100) throw new Error('Suspiciously small image response');
      const urlExt = (url.split('?')[0].match(/\.([a-z0-9]{3,4})$/i) || [])[1];
      const ext = EXT_BY_TYPE[contentType] || urlExt || 'jpg';
      return { buffer, contentType, ext };
    } catch (err) {
      lastErr = err;
      await sleep(600 * attempt); // simple backoff
    }
  }
  throw new Error(`Failed to download image ${url}: ${lastErr && lastErr.message}`);
}

/** Download all images of an episode sequentially.
 *  quality: 'low' | 'medium' | 'high' | 'original' (default 'low'). */
async function downloadEpisodeImages(href, { onImage, imageDelayMs = 120, quality = 'low' } = {}) {
  const urls = await getEpisodeImages(href);
  const images = [];
  for (let i = 0; i < urls.length; i++) {
    let img;
    const qUrl = qualityUrl(urls[i], quality);
    if (qUrl && qUrl !== urls[i]) {
      try {
        img = await downloadImage(qUrl);
      } catch {
        img = await downloadImage(urls[i]); // fall back to the served variant
      }
    } else {
      img = await downloadImage(urls[i]);
    }
    images.push({ ...img, name: `${String(i + 1).padStart(4, '0')}.${img.ext}` });
    if (onImage) onImage(i + 1, urls.length);
    await sleep(imageDelayMs); // politeness delay
  }
  return images;
}

module.exports = { getEpisodeImages, downloadImage, downloadEpisodeImages, qualityUrl };

