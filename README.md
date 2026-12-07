# Webtoon → CBZ Downloader

A small Node.js (Express) web app that lets you paste **any** webtoons.com series URL, tick the chapters you want, and download a **single zip containing one valid `.cbz` file per chapter** (readable in any comic reader app).

Built to run comfortably on **Render's free tier** (512MB RAM, no persistent disk needed — finished files live in a temp dir and self-clean).

> **Personal use only.** WEBTOON content belongs to its creators. Use this for offline reading of free series you can legally access, and be kind to the site (the scraper already rate-limits itself).

---

## What it does

| Feature | Detail |
| --- | --- |
| Any URL | Accepts `m.webtoons.com` or `www.webtoons.com` list URLs, episode/viewer URLs, Canvas titles, and non-English language sections (`/en/`, `/fr/`, `/es/`, ...). The URL parser normalizes everything to the series list page (missing `title_no` is resolved via the page's canonical link). |
| Chapter list | Paginates the whole list (10 episodes per page, fetched in batches), shows chapter number, title and release date. |
| Selection | Checkboxes, select all/none, one click download. |
| Output | 1 chapter selected → a single `.cbz`. Multiple chapters → one zip with `Title - Ep N.cbz` inside. |
| Image quality | Choose Low / Medium / High / As served before downloading. Verified against the webtoon-phinf CDN: JPEG pages accept lower quality params (`q50` is ~45% smaller than the served `q90`, identical pixel dimensions) and PNG pages are fetched as the optimized `?type=opti` variant (~62% smaller than raw, no downscaling). Low is the default; if a rewritten URL fails, the downloader falls back to the exact URL the site served. |
| Progress | Polling-based progress ("Downloading Ep. 388 — image 12/35, chapter 3/10"). |
| Safety limits | Max 100 chapters per job, max ~400MB per job, one job at a time, 30-minute file TTL — all tunable via env vars. |

## Run locally

```bash
npm install
npm start
# open http://localhost:3000
```

Requires Node.js 18+ (uses the built-in `fetch`).

## Deploy on Render (free tier)

### Option A — Blueprint (fastest)

1. Push this folder to a GitHub repository.
2. In Render: **New → Blueprint**, select the repo. Render reads `render.yaml` and creates the service with the right settings.
3. Click **Apply**. Done — your app is on `https://<service-name>.onrender.com`.

### Option B — Manual Web Service

1. Push this folder to GitHub.
2. Render: **New → Web Service**, connect the repo.
3. Settings:
   - **Runtime:** Node
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Plan:** Free
4. (Optional) Environment variables:
   - `MAX_EPISODES_PER_JOB` = `100`
   - `MAX_JOB_MB` = `400`
   - `MAX_LIST_PAGES` = `150`
5. **Create Web Service**.

### Free-tier notes

- The instance sleeps after ~15 minutes of inactivity; the first request after that takes ~30-60s (cold start).
- Downloads of very long series (100 chapters, several hundred MB) take a while — keep the tab open; progress is shown per chapter.
- Storage is ephemeral: finished zips are kept for 30 minutes, then deleted. That is by design; you download them immediately.

## Project layout

```
webtoon-cbz-scraper/
├── server.js          # Express app + API endpoints
├── lib/
│   ├── scraper.js     # URL normalization + chapter-list scraping (fetch + cheerio)
│   ├── downloader.js  # Episode image extraction & download (retries + delay)
│   ├── packer.js      # Per-chapter CBZ builder (archiver, low memory)
│   └── jobs.js        # Job queue, progress, temp-file lifecycle
├── public/index.html  # Minimal web UI (single file, no framework)
├── render.yaml        # Render Blueprint config
└── package.json
```

## API

| Method | Endpoint | Purpose |
| --- | --- | --- |
| GET | `/api/chapters?url=<any webtoon url>` | JSON chapter list |
| POST | `/api/download` `{url, seriesTitle, episodes:[{no,title,href}]}` | Start job → `{id}` |
| GET | `/api/progress/:id` | Poll progress |
| GET | `/api/file/:id` | Download finished zip/cbz |
| DELETE | `/api/progress/:id` | Cancel a queued job |

## If the site changes

The scraper targets three verified hooks: `li._episodeItem` on list pages, `div#_imageList img[data-url]` on viewer pages, and the `needGDPR=false; ageGateDone=true` cookies with a browser User-Agent. If WEBTOON changes its markup, `lib/scraper.js` (`parsePage`) and `lib/downloader.js` (`extractImageUrls`) are the two places to update.
