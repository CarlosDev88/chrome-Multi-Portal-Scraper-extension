/**
 * getonbrd-list-content.js — Scraper de la lista de resultados de empleo en Get on Board.
 *
 * A diferencia de LinkedIn, un clic en una tarjeta navega la página completa
 * (se pierde la lista) en vez de abrir un panel lateral. Por eso este script
 * SOLO extrae lo que ya está en la lista (titulo/empresa/ubicacion/link);
 * la descripción y el estado de postulación se sacan aparte, abriendo cada
 * link en una pestaña de fondo — ver getonbrd-detail-content.js y la
 * orquestación en background.js.
 */

const SELECTORS = {
    resultsContainer: '#jobs-result',
    card: 'a.results-item',
    title: '.results-list-title strong',
    company: '.results-list-info .size0 strong',
    // La ubicación es un <span> dentro de .size0, pero hay otro <span> vacío
    // antes (separador) — se identifica por ser el que tiene texto, no por posición.
    locationContainer: '.results-list-info .size0',
    loadMoreButtonText: 'Cargar más empleos',
};

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function safeNotify(msg) {
    try {
        chrome.runtime.sendMessage(msg);
    } catch (_) { }
}

function extractLocation(card) {
    const container = card.querySelector(SELECTORS.locationContainer);
    if (!container) return null;

    const span = Array.from(container.querySelectorAll('span'))
        .find(s => s.textContent.trim().length > 0);

    return span ? span.textContent.trim() : null;
}

function extractCard(card) {
    const titulo = card.querySelector(SELECTORS.title)?.textContent.trim() || null;
    const empresa = card.querySelector(SELECTORS.company)?.textContent.trim() || null;
    const ubicacion = extractLocation(card);

    const href = card.getAttribute('href');
    const link = href ? new URL(href, location.origin).href : null;

    return { titulo, empresa, ubicacion, link };
}

function findLoadMoreButton() {
    return Array.from(document.querySelectorAll('button'))
        .find(b => b.textContent.trim() === SELECTORS.loadMoreButtonText) || null;
}

async function loadAllCards() {

    let previousCount = document.querySelectorAll(SELECTORS.card).length;
    let stagnantRounds = 0;

    while (stagnantRounds < 2) {

        const button = findLoadMoreButton();

        if (!button) break;

        button.scrollIntoView({ behavior: 'auto', block: 'center' });
        button.click();

        await sleep(1500);

        const currentCount = document.querySelectorAll(SELECTORS.card).length;

        stagnantRounds = currentCount === previousCount ? stagnantRounds + 1 : 0;
        previousCount = currentCount;

        safeNotify({ type: 'PROGRESS_LIST', current: currentCount, label: 'tarjetas' });
    }
}

async function extractJobList() {

    if (!document.querySelector(SELECTORS.resultsContainer)) {
        return { error: 'No se encontró la lista de empleos' };
    }

    await loadAllCards();

    const cards = Array.from(document.querySelectorAll(SELECTORS.card));

    if (cards.length === 0) {
        return { error: 'No se encontraron tarjetas de empleo' };
    }

    const jobs = cards
        .map(extractCard)
        .filter(job => job.link);

    console.log(`[JobTracker] Get on Board: ${jobs.length} empleos en la lista`);

    return { jobs, total: jobs.length };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {

    if (message.type === 'START_EXTRACTION_GETONBRD_LIST') {

        extractJobList()
            .then(sendResponse)
            .catch(err => {
                console.error(err);
                sendResponse({ error: err.message });
            });

        return true;
    }
});
