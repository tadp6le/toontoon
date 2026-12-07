'use strict';

/**
 * Scraper for WEBTOON (www.webtoons.com / m.webtoons.com).
 *
 * Verified against the live site (Dec 2026):
 *  - List page:  https://www.webtoons.com/en/sf/space-boy/list?title_no=400
 *      li._episodeItem[data-episode-no] > a.detail_list_link
 *        span.subj > span  = episode title ("Ep. 388")
 *        span.date         = release date
 *        span.tx           = "#396" user-facing chapter index
 *      span.episode_count = "396 Episodes"
 *      div.paginate > a.pg_page (page=N links)
 *      Works for Originals AND Canvas titles with the same markup.
 *  - Viewer page: /viewer?title_no=X&episode_no=Y
 *      div#_imageList > img._images[data-url="https://webtoon-phinf..."]
 *  - m.webtoons.com redirects to www.webtoons.com, so requests go to www.
 *
 * Requests need a browser-like User-Agent and the cookies
 * `needGDPR=false; ageGateDone=true` or the site answers with a redirect loop.
 */

const cheerio = require('cheerio');

const BROWSER_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
  'Cookie': 'needGDPR=false; ageGateDone=true; locale=en',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Fetch a page as text with a timeout. Throws Error with .status on HTTP errors. */
async function fetchText(url, { timeoutMs = 20000, referer } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: referer ? { ...BROWSER_HEADERS, Referer: referer } : BROWSER_HEADERS,
      redirect: 'follow',
      signal: controller.signal,
    });
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status} when fetching ${url}`);
      err.status = res.status;
      throw err;
    }
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Turn *any* webtoons URL the user may paste into a canonical /list URL.
 * Accepted inputs (all tested):
 *   https://m.webtoons.com/en/sf/space-boy/list?title_no=400
 *   https://www.webtoons.com/en/sf/space-boy/list?title_no=400
 *   https://www.webtoons.com/en/sf/space-boy/ep-388/viewer?title_no=400&episode_no=402
 *   https://www.webtoons.com/en/canvas/viva-la-love/list?title_no=523023
 *   URLs in other languages (fr, es, de, id, th, zh-hans, ...) - the language
 *   segment of the pasted URL is preserved.
 *   URLs missing the title_no param are resolved via the page's canonical link.
 */
async function toListUrl(raw) {
  let u;
  try {
    u = new URL(raw.trim());
  } catch {
    throw Object.assign(new Error('That does not look like a valid URL.'), { status: 400 });
  }

  const host = u.host.toLowerCase();
  if (!/(^|\.)webtoons\.com$/.test(host)) {
    throw Object.assign(
      new Error('Only webtoons.com URLs are supported (e.g. https://m.webtoons.com/en/.../list?title_no=...).'),
      { status: 400 }
    );
  }
  if (host === 'm.webtoons.com') u.host = 'www.webtoons.com'; // mobile redirects there anyway
  u.protocol = 'https:';

  const path = u.pathname.replace(/\/+$/, '');

  // Already a list page with the required title_no.
  if (path.endsWith('/list') && u.searchParams.get('title_no')) return u.toString();

  // Episode viewer / detail page: strip the episode slug AND the trailing
  // segment ("/en/<genre>/<series>/<ep-slug>/viewer" -> "/en/<genre>/<series>/list"),
  // keep title_no. Verified: "/ep-388/viewer" -> "/list" (the ep slug must go too).
  if (u.searchParams.get('title_no') && /\/[^/]+\/(viewer|detail)$/.test(path)) {
    u.pathname = path.replace(/\/[^/]+\/(viewer|detail)$/, '/list');
    u.searchParams.delete('episode_no');
    u.searchParams.delete('readingLanguageCode');
    return u.toString();
  }

  // Anything else: fetch the page and look for a canonical list link.
  const html = await fetchText(u.toString());
  const $ = cheerio.load(html);
  const candidates = [];
  const canonical = $('link[rel="canonical"]').attr('href');
  if (canonical) candidates.push(canonical);
  $('link[rel="alternate"]').each((_, el) => candidates.push($(el).attr('href') || ''));
  const canonicalList = candidates.find((c) => /webtoons\.com\//.test(c) && /\/list/.test(c) && /title_no=\d+/.test(c));
  if (canonicalList) {
    const cu = new URL(canonicalList, 'https://www.webtoons.com');
    cu.host = 'www.webtoons.com';
    return cu.toString();
  }
  throw Object.assign(
    new Error(
      'Could not find the series list for that URL. Paste a link like https://m.webtoons.com/en/<genre>/<slug>/list?title_no=...'
    ),
    { status: 400 }
  );
}

/** "Ep. 388" list-page title; "#396" -> 396 */
function parseIndex(tx) {
  const m = /#?\s*(\d+)/.exec(tx || '');
  return m ? Number(m[1]) : null;
}

function cleanTitle(t) {
  return (t || '').replace(/\s*\|\s*WEBTOON\s*$/i, '').trim() || 'webtoon';
}

/**
 * Fetch all pages of the episode list.
 * Returns { title, count, listUrl, episodes: [{no, index, title, date, href}] }
 */
async function fetchChapters(listUrl, { onProgress, maxPages = 150, pageDelayMs = 250 } = {}) {
  const firstUrl = new URL(listUrl, 'https://www.webtoons.com');
  firstUrl.searchParams.delete('page'); // always start at page 1

  const episodes = new Map();
  let title = '';
  let count = null;

  const parsePage = (html, pageUrl) => {
    const $ = cheerio.load(html);
    if (!title) title = cleanTitle($('title').first().text());
    if (count === null) {
      const ec = $('.episode_count').first().text();
      const m = /([\d,]+)/.exec(ec);
      if (m) count = Number(m[1].replace(/,/g, ''));
    }
    let added = 0;
    $('li._episodeItem').each((_, el) => {
      const no = Number($(el).attr('data-episode-no'));
      if (!no || episodes.has(no)) return;
      const href = $(el).find('a.detail_list_link').attr('href') || $(el).find('a').attr('href');
      if (!href) return;
      episodes.set(no, {
        no,
        index: parseIndex($(el).find('span.tx').first().text()),
        title: $(el).find('.subj').first().text().trim() || `Episode ${no}`,
        date: $(el).find('.date').first().text().trim(),
        href: new URL(href, pageUrl).toString(),
      });
      added += 1;
    });
    return added;
  };

  // Page 1
  const page1 = await fetchText(firstUrl.toString());
  parsePage(page1, firstUrl.toString());
  if (episodes.size === 0) {
    throw Object.assign(new Error('No episodes found on the list page. Is this a supported webtoon?'), { status: 400 });
  }

  // Remaining pages: estimate from the episode count (10 items per page),
  // fetch in small parallel batches, stop as soon as pages come back empty.
  const perPage = 10;
  const estimate = count ? Math.ceil(count / perPage) : maxPages;
  const totalPages = Math.min(estimate, maxPages);

  const BATCH = 4;
  for (let page = 2; page <= totalPages; page += BATCH) {
    const batch = [];
    for (let p = page; p < page + BATCH && p <= totalPages; p++) {
      const pu = new URL(firstUrl.toString());
      pu.searchParams.set('page', String(p));
      batch.push(pu.toString());
    }
    let addedInBatch = 0;
    const results = await Promise.allSettled(batch.map((pu) => fetchText(pu)));
    results.forEach((r, i) => {
      if (r.status === 'fulfilled') addedInBatch += parsePage(r.value, batch[i]);
    });
    if (onProgress) onProgress({ stage: 'listing', current: Math.min(page + BATCH - 1, totalPages), total: totalPages });
    if (addedInBatch === 0) break; // ran past the last page
    if (count !== null && episodes.size >= count) break;
    await sleep(pageDelayMs);
  }

  // Sort ascending by user-facing index, falling back to episode number.
  const list = [...episodes.values()];
  list.forEach((e, i) => {
    if (e.index === null) e.index = i + 1;
  });
  list.sort((a, b) => a.index - b.index || a.no - b.no);
  return { title, count: count !== null ? count : list.length, listUrl: firstUrl.toString(), episodes: list };
}

module.exports = { toListUrl, fetchChapters, fetchText, BROWSER_HEADERS };
