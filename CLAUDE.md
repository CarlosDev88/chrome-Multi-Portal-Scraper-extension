# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A Chrome extension (Manifest V3) that scrapes job postings from LinkedIn Jobs search results and exports them as a JSON file, for consumption by an external/local pipeline. No build step, no package manager, no tests — plain JS files loaded directly by the browser.

## Development / testing

There is no build/lint/test tooling. To iterate:

1. Open `chrome://extensions`, enable Developer Mode, "Load unpacked", select this directory.
2. After editing any file, click the reload icon on the extension card in `chrome://extensions`.
3. Navigate to `linkedin.com/jobs/search...`, open the extension popup, click "Extraer ofertas".
4. Debug `content.js` via the page's own DevTools console (it runs in the LinkedIn tab). Debug `background.js` via the service worker's "inspect" link on `chrome://extensions`. Debug `popup.js` via right-click → Inspect on the open popup.

## Architecture

Three isolated JS contexts communicate via `chrome.runtime` messages — there is no shared state or imports between them:

- **`popup.js`** (popup UI, `popup.html`/`styles/popup.css`) — orchestrates a run. On "Extraer ofertas": verifies the active tab is on `linkedin.com/jobs`, injects `content.js` via `chrome.scripting.executeScript` (ignoring the "already injected" error on repeat runs), sends it a `START_EXTRACTION` message, then on response sends the result to the background script as `DOWNLOAD_JSON` and triggers the file save. Also listens for `PROGRESS` messages to drive the progress bar.
- **`content.js`** (injected into the LinkedIn tab) — the actual scraper. `extractAllJobs()` iterates the job-card list (`li.jobs-search-results__list-item` / `li.scaffold-layout__list-item`), and for each card: re-queries the card list fresh each iteration (LinkedIn's virtualized list detaches/reorders DOM nodes), dispatches synthetic `mousedown`/`mouseup`/`click` events on the card's link (LinkedIn's SPA routing doesn't respond to `.click()`), waits for the right-hand detail panel to update via `waitForPanelUpdate` (polls title+description text until they change and are non-empty, with an 8s timeout), then scrapes title/company/location/description via `extractJobDetail`. Sends `PROGRESS` updates after each card and returns `{ ofertas, total }` (or `{ error }`) as the response to `START_EXTRACTION`.
- **`background.js`** (service worker) — stateless. Handles `DOWNLOAD_JSON` by JSON-stringifying the payload into a `data:` URL (service workers can't use `URL.createObjectURL`/Blob the way page contexts can) and calling `chrome.downloads.download`.

Key fragility points to preserve when editing the scraper:
- Card selectors and detail-panel selectors are LinkedIn's internal class names (`job-details-jobs-unified-top-card__*`, `jobs-description__content`, etc.) with fallback selectors (`h1.t-24`, `#job-details`) for LinkedIn's alternate/legacy layout — keep both variants when changing selectors.
- The card list must be re-fetched (`getJobCards()`) on every loop iteration, not cached, since LinkedIn virtualizes/reflows it during scrolling.
- Real click events (not `.click()`) are required for LinkedIn's SPA to navigate the detail panel.
- Dedup is by job link (stripped of query string) via the `seen` Set.
- All UI-facing/log strings are in Spanish (`es`); keep this consistent.

## Manifest / permissions

`manifest.json` declares `activeTab`, `scripting`, `storage`, `downloads`, and host permission for `https://www.linkedin.com/*`. `storage` permission is currently unused in code — check before assuming it's load-bearing.
