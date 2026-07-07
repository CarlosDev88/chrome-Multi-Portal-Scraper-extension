/**
 * content.js — Scraper de la lista de resultados de LinkedIn Jobs (modo "Empleos").
 *
 * Todo el archivo va dentro de un IIFE con un guard de idempotencia
 * (window.__jtJobsLoaded): chrome.scripting.executeScript RE-EJECUTA este archivo
 * cada vez que el popup arranca una extracción, y sin el guard cada reinyección
 * agregaba OTRO chrome.runtime.onMessage.addListener sin quitar el anterior. Con 2+
 * listeners, un solo START_EXTRACTION dispara extractAllJobs() 2+ veces en paralelo,
 * duplicando los clicks/fetches contra LinkedIn → 429 "too many requests" y respuestas
 * cruzadas que se veían como "No se encontraron tarjetas" en la 2ª página.
 */
(function () {

    if (window.__jtJobsLoaded) {
        return; // Ya inyectado en esta pestaña: no re-registrar el listener.
    }
    window.__jtJobsLoaded = true;

    // Espera aleatorizada entre tarjetas para no gatillar el rate-limit de LinkedIn.
    const CLICK_MIN_DELAY_MS = 300;
    const CLICK_MAX_DELAY_MS = 650;

    // Si el panel no actualiza varias veces seguidas, casi siempre es LinkedIn
    // rate-limitando: cortamos con lo que haya en vez de seguir martillando.
    const MAX_CONSECUTIVE_TIMEOUTS = 5;

    // Cuántas veces scrolleamos sin que aparezcan tarjetas nuevas antes de dar
    // la lista por terminada (la lista está virtualizada, hay que scrollear para
    // que rendericen las siguientes).
    const MAX_EMPTY_SCROLLS = 3;

    // Al entrar por navegación SPA (sin recargar) la lista puede no haber
    // hidratado todavía. Se espera a que aparezca al menos una tarjeta en vez
    // de abortar en seco con "No se encontraron tarjetas".
    const WAIT_FOR_CARDS_MS = 12000;

    function sleep(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    function randomClickDelay() {
        return CLICK_MIN_DELAY_MS + Math.random() * (CLICK_MAX_DELAY_MS - CLICK_MIN_DELAY_MS);
    }

    function safeNotify(msg) {
        try {
            chrome.runtime.sendMessage(msg, () => { void chrome.runtime.lastError; });
        } catch (_) { }
    }

    function getJobCards() {
        return Array.from(
            document.querySelectorAll(
                'li.jobs-search-results__list-item, li.scaffold-layout__list-item'
            )
        );
    }

    function cardLink(card) {
        const a = card.querySelector('a[href*="/jobs/view/"]');
        return a?.href ? a.href.split("?")[0] : null;
    }

    // Sube desde una tarjeta buscando el ancestro que realmente scrollea
    // (overflow-y auto/scroll y más alto que su caja). La lista de Jobs está
    // virtualizada dentro de su propio contenedor, igual que el feed.
    function findScrollContainer(fromEl) {
        let el = fromEl;
        while (el && el !== document.body) {
            const style = getComputedStyle(el);
            const scrollable =
                /(auto|scroll)/.test(style.overflowY) && el.scrollHeight > el.clientHeight + 4;
            if (scrollable) return el;
            el = el.parentElement;
        }
        return null;
    }

    // Fuerza a la lista virtualizada a renderizar el siguiente lote: lleva la
    // última tarjeta al final del viewport y empuja el contenedor de scroll.
    function scrollToLoadMore(cards) {
        const last = cards[cards.length - 1];
        if (!last) {
            window.scrollBy(0, window.innerHeight * 0.8);
            return;
        }
        last.scrollIntoView({ behavior: "auto", block: "end" });
        const container = findScrollContainer(last);
        if (container) {
            container.scrollTop += container.clientHeight * 0.8;
        }
    }

    async function waitForCards() {
        const start = Date.now();
        while (Date.now() - start < WAIT_FOR_CARDS_MS) {
            if (getJobCards().length > 0) return true;
            await sleep(300);
        }
        return false;
    }

    async function waitForPanelUpdate(oldTitle, timeout = 8000) {

        const start = Date.now();

        while (Date.now() - start < timeout) {

            const title =
                document.querySelector(
                    '.job-details-jobs-unified-top-card__job-title, h1.t-24'
                )?.innerText?.trim();

            const desc =
                document.querySelector(
                    '.jobs-description__content .jobs-box__html-content, #job-details'
                )?.innerText?.trim();

            if (title && title !== oldTitle && desc && desc.length > 100) {
                return true;
            }

            await sleep(150);
        }

        console.warn("[JobTracker] Timeout esperando panel");
        return false;
    }

    function extractJobDetail(link) {

        const getText = (selector) => {
            const el = document.querySelector(selector);
            return el ? el.innerText.trim() : null;
        };

        const titulo =
            getText('.job-details-jobs-unified-top-card__job-title')
            || getText('h1.t-24');

        const empresa =
            getText('.job-details-jobs-unified-top-card__company-name')
            || getText('.jobs-unified-top-card__company-name a');

        const ubicacion =
            getText('.job-details-jobs-unified-top-card__bullet')
            || getText('.jobs-unified-top-card__bullet');

        const descripcion =
            getText('.jobs-description__content .jobs-box__html-content')
            || getText('#job-details');

        return {
            titulo,
            empresa,
            ubicacion,
            descripcion,
            link,
            extraido_en: new Date().toISOString()
        };
    }

    function clickCard(card) {
        const cardLinkEl = card.querySelector('a[href*="/jobs/view/"]');
        const clickTarget = cardLinkEl || card;
        const rect = card.getBoundingClientRect();

        // LinkedIn es una SPA: no responde a .click(), hay que despachar
        // mousedown/mouseup/click reales.
        for (const type of ["mousedown", "mouseup", "click"]) {
            clickTarget.dispatchEvent(
                new MouseEvent(type, {
                    bubbles: true,
                    cancelable: true,
                    clientX: rect.left + 10,
                    clientY: rect.top + 10
                })
            );
        }
    }

    /**
     * Recorre la lista por IDENTIDAD DE LINK, no por índice. La lista de Jobs
     * está virtualizada: el DOM solo tiene ~6-9 <li> a la vez y los recicla al
     * scrollear, así que indexar cards[i] sobre un total fijo (como hacía la
     * versión anterior) saltea la mayoría y repite otros. Acá se busca siempre
     * la primera tarjeta cuyo link no fue visto, se procesa, y cuando no quedan
     * tarjetas nuevas visibles se scrollea para cargar el siguiente lote.
     */
    async function extractAllJobs() {

        const hayTarjetas = await waitForCards();

        if (!hayTarjetas) {
            return { error: "No se encontraron tarjetas. Asegurate de estar en la lista de empleos y que haya cargado." };
        }

        const ofertas = [];
        const seen = new Set();
        let consecutiveTimeouts = 0;
        let emptyScrolls = 0;

        safeNotify({ type: "PROGRESS", current: 0, total: getJobCards().length });

        while (true) {

            const cards = getJobCards();

            // Primera tarjeta con link todavía no procesado.
            let target = null;
            let targetLink = null;
            for (const card of cards) {
                const link = cardLink(card);
                if (link && !seen.has(link)) {
                    target = card;
                    targetLink = link;
                    break;
                }
            }

            // No quedan tarjetas nuevas en el DOM actual → scrollear para cargar más.
            if (!target) {
                scrollToLoadMore(cards);
                await sleep(700);

                const grew = getJobCards().some(c => {
                    const l = cardLink(c);
                    return l && !seen.has(l);
                });

                if (grew) {
                    emptyScrolls = 0;
                    continue;
                }

                emptyScrolls++;
                if (emptyScrolls >= MAX_EMPTY_SCROLLS) break; // lista agotada
                continue;
            }

            // Se marca visto ANTES de procesar: si esta tarjeta falla no queremos
            // quedar en bucle infinito sobre ella.
            seen.add(targetLink);

            try {
                const oldTitle =
                    document.querySelector(
                        '.job-details-jobs-unified-top-card__job-title, h1.t-24'
                    )?.innerText?.trim();

                target.scrollIntoView({ behavior: "auto", block: "center" });
                await sleep(150);

                clickCard(target);

                const loaded = await waitForPanelUpdate(oldTitle);

                if (!loaded) {
                    consecutiveTimeouts++;
                    if (consecutiveTimeouts >= MAX_CONSECUTIVE_TIMEOUTS) {
                        console.warn("[JobTracker] Demasiados timeouts seguidos: probable rate-limit de LinkedIn, cortando.");
                        break;
                    }
                    continue;
                }

                consecutiveTimeouts = 0;

                ofertas.push(extractJobDetail(targetLink));

                safeNotify({
                    type: "PROGRESS",
                    current: ofertas.length,
                    total: Math.max(seen.size, getJobCards().length)
                });

                await sleep(randomClickDelay());

            } catch (err) {
                console.error("[JobTracker] Error procesando tarjeta", targetLink, err);
            }
        }

        console.log(`[JobTracker] FIN — ${ofertas.length} ofertas`);

        if (ofertas.length === 0) {
            return { error: "No se pudo extraer ninguna oferta (posible rate-limit de LinkedIn). Esperá unos minutos e intentá de nuevo." };
        }

        return { ofertas, total: ofertas.length };
    }

    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {

        if (message.type === "START_EXTRACTION") {

            extractAllJobs()
                .then(sendResponse)
                .catch(err => {
                    console.error(err);
                    sendResponse({ error: err.message });
                });

            return true;
        }
    });

})();
