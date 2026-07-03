# Job Tracker: Multi-Portal Scraper

A Chrome extension (Manifest V3) that scrapes job listings from LinkedIn and Get on Board and saves them as JSON files, for a local/external pipeline to consume. No build step, no dependencies — plain JS loaded directly by the browser.

## What it does

The popup lets you pick a portal, and for LinkedIn, a section:

| Portal | Mode | What you get |
|---|---|---|
| LinkedIn | **Empleos** | Scrapes the Jobs search results list (title, company, location, full description, link) |
| LinkedIn | **Publicaciones** | Scrapes the "Publicaciones" (Posts) search results — posts that sometimes embed a job card |
| LinkedIn | **Feed** | Scrapes the main feed for ~1 minute of scrolling — unfiltered, raw capture for downstream classification |
| Get on Board | *(single mode)* | Scrapes the job search results list, then opens each job's detail page in a background tab to pull the full description, filtering out jobs you've already applied to |

Every run downloads a timestamped `.json` file into `Downloads/JobTracker/`.

## Installation

1. Clone/download this repository.
2. Open `chrome://extensions` in Chrome.
3. Enable **Developer mode** (top-right toggle).
4. Click **Load unpacked** and select this project's folder.
5. Pin the extension for easy access (puzzle-piece icon in the toolbar → pin "Job Tracker").

There's no build step — any edit to the source files just needs a reload from the extension card in `chrome://extensions`.

## Usage

### LinkedIn — Empleos

1. Go to `linkedin.com/jobs/search` and run your search.
2. Open the extension popup → **LinkedIn** → **Extraer Empleos**.
3. The extension clicks through each visible job card, waits for the detail panel to load, and extracts title/company/location/description. Progress is shown live in the popup.

### LinkedIn — Publicaciones

1. Search LinkedIn and filter results by **Publicaciones** (Posts).
2. Open the popup → **LinkedIn** → **Extraer Publicaciones**.
3. Extracts every post's full text and, when a post has an embedded job card ("Ver empleo"), its title/company/location/link too.

### LinkedIn — Feed

1. Go to `linkedin.com/feed` (your main feed).
2. Open the popup → **LinkedIn** → **Extraer Feed (1 min)**.
3. The extension scrolls the feed for about a minute, extracting posts as they load. You can close the popup — it keeps running in the tab and downloads automatically when done.
4. Because the feed isn't filtered by keyword, output uses a different shape than the other modes (see [Output formats](#output-formats)) — deciding whether a given post is actually a job opportunity is left to your own downstream pipeline.

### Get on Board

1. Go to your Get on Board job search results (e.g. `getonbrd.com/myjobs`).
2. Open the popup → **Get on Board**.
3. The extension first scrapes the visible list (clicking "Cargar más empleos" to page through all results), then opens each job's page in a background tab (a few at a time) to grab the full description. Jobs you've already applied to, or that don't match your country, are automatically excluded. You can close the popup during this phase — it keeps running and downloads when done.

## Output formats

**LinkedIn Empleos / Publicaciones and Get on Board** all share the same shape:

```json
{
  "titulo": "Frontend Developer (Vue.js)",
  "empresa": "Affinity",
  "ubicacion": "Lisboa, Portugal (Híbrido)",
  "descripcion": "Full job description text...",
  "link": "https://www.linkedin.com/jobs/view/4436364834/",
  "extraido_en": "2026-07-03T15:00:00.000Z"
}
```

**LinkedIn Feed** uses a different, unclassified shape on purpose — the feed mixes real job posts with everything else, so nothing here asserts "this is a job":

```json
{
  "fuente": "linkedin_feed",
  "autor": "Gabriela Gómez Rodríguez",
  "autor_perfil": "https://www.linkedin.com/in/gabriela-gomez-rodriguez-.../",
  "descripcion": "Full post text...",
  "tiene_tarjeta_empleo": true,
  "tarjeta_empleo": {
    "titulo": "Senior Infrastructure Engineer",
    "empresa": "Experis Colombia",
    "ubicacion": "Bogotá (Híbrido)",
    "link": "https://www.linkedin.com/jobs/view/4436741833/"
  },
  "imagenes": [],
  "extraido_en": "2026-07-03T16:51:25.121Z"
}
```

`tarjeta_empleo` is `null` when the post has no embedded job card. `imagenes` is always an array of image URLs (empty if the post has none).

## A note on risk

This extension automates clicking and scrolling inside your own logged-in browser session — it doesn't call any private API or run headless. That said, automated scraping of any kind is against LinkedIn's and Get on Board's terms of service regardless of technique or frequency. Keep usage light (a couple of runs a day, not continuous loops) to stay on the more conservative end of that risk.

## Project structure

```
manifest.json                    Extension manifest (permissions, icons, popup, background worker)
popup.html / popup.js            Popup UI: portal/mode picker, orchestrates each run
background.js                    Service worker: file downloads + the Get on Board multi-tab pipeline
content.js                       LinkedIn Empleos scraper
posts-content.js                 LinkedIn Publicaciones scraper
linkedin-feed-content.js         LinkedIn main feed scraper
getonbrd-list-content.js         Get on Board results-list scraper
getonbrd-detail-content.js       Get on Board per-job detail scraper (runs in background tabs)
styles/popup.css                 Popup styling
icons/                           Extension icons
```

See `CLAUDE.md` for a deeper architectural write-up (message-passing flow, selector fragility notes, why each scraper is built the way it is).
