/**
 * content.js — Recolector de LINKS de la lista de LinkedIn Jobs (modo "Empleos").
 *
 * Este script YA NO clickea tarjetas ni espera el panel de detalle. LinkedIn
 * sirve dos layouts distintos (viejo con anchors /jobs/view/, nuevo con clases
 * hasheadas y sin anchors) y el click sintético + selectores del panel se
 * rompían en el nuevo. En su lugar: se recolectan los links de la lista (el
 * id del empleo está en data-occludable-job-id en AMBOS layouts) y el detalle
 * lo extrae background.js abriendo cada /jobs/view/<id>/ en una pestaña de
 * fondo — mismo patrón que el pipeline de Get on Board.
 *
 * Todo el archivo va dentro de un IIFE con un guard de idempotencia
 * (window.__jtJobsLoaded): chrome.scripting.executeScript RE-EJECUTA este archivo
 * cada vez que el popup arranca una extracción, y sin el guard cada reinyección
 * agregaba OTRO chrome.runtime.onMessage.addListener sin quitar el anterior.
 */
(function () {

    if (window.__jtJobsLoaded) {
        return; // Ya inyectado en esta pestaña: no re-registrar el listener.
    }
    window.__jtJobsLoaded = true;

    // Cuántas veces scrolleamos sin que aparezcan tarjetas nuevas antes de dar
    // la lista por terminada (la lista está virtualizada, hay que scrollear para
    // que rendericen las siguientes).
    const MAX_EMPTY_SCROLLS = 3;

    // Al entrar por navegación SPA (sin recargar) la lista puede no haber
    // hidratado todavía. Se espera a que aparezca al menos una tarjeta en vez
    // de abortar en seco con "No se encontraron tarjetas".
    const WAIT_FOR_CARDS_MS = 12000;
    const LINKEDIN_PAGE_SIZE = 25;
    let extractionCancelled = false;

    function sleep(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    function safeNotify(msg) {
        try {
            chrome.runtime.sendMessage(msg, () => { void chrome.runtime.lastError; });
        } catch (_) { }
    }

    // Espera guiada por cambios reales del DOM. MutationObserver sigue
    // recibiendo la hidratación de React aunque la pestaña pierda el foco;
    // los bucles con setTimeout, en cambio, son ralentizados por Chrome.
    function waitForDomCondition(check, timeoutMs) {
        return new Promise(resolve => {
            let settled = false;
            const observers = [];

            const finish = (value) => {
                if (settled) return;
                settled = true;
                clearTimeout(timeoutHandle);
                observers.forEach(observer => observer.disconnect());
                window.removeEventListener('__jtLinkedinCancel', onCancel);
                resolve(value);
            };

            const onCancel = () => finish(false);

            const test = () => {
                try {
                    if (check()) finish(true);
                } catch (_) { }
            };

            const roots = [document.documentElement, ...queryAllDeep('*')
                .map(el => el.shadowRoot)
                .filter(Boolean)];

            for (const root of roots) {
                const observer = new MutationObserver(test);
                observer.observe(root, { childList: true, subtree: true, attributes: true });
                observers.push(observer);
            }

            const timeoutHandle = setTimeout(() => finish(false), timeoutMs);
            window.addEventListener('__jtLinkedinCancel', onCancel, { once: true });
            test();
        });
    }

    // Selector que identifica el link/target dentro de una tarjeta. Cubre los
    // layouts conocidos: /jobs/view/ID (clásico) y ?currentJobId=ID (páginas
    // de recomendados y el frontend nuevo "interop" de clases hasheadas).
    const CARD_LINK_SELECTOR = 'a[href*="/jobs/view/"], a[href*="currentJobId="]';

    // querySelectorAll que ADEMÁS entra en shadow roots abiertos. El frontend
    // nuevo de LinkedIn monta parte de la UI dentro de #interop-outlet con
    // shadowrootmode="open", invisible para document.querySelectorAll.
    function queryAllDeep(selector) {
        const out = [];
        const walk = (root) => {
            out.push(...root.querySelectorAll(selector));
            root.querySelectorAll('*').forEach(el => {
                if (el.shadowRoot) walk(el.shadowRoot);
            });
        };
        walk(document);
        return out;
    }

    // El buscador actual tiene varias LazyColumn: resultados, detalle y
    // módulos laterales. Solo esta columna contiene las tarjetas y el paginador.
    function getSearchResultsRoot() {
        return queryAllDeep('[componentkey="SearchResultsMainContent"]')[0]
            || queryAllDeep('[data-testid="lazy-column"]').find(el =>
                el.querySelector('[componentkey^="job-card-component-ref-"]')
                || el.querySelector('[data-testid="pagination-controls-next-button-visible"]')
            )
            || document;
    }

    /**
     * Junta candidatos de TODAS las estrategias y filtra por identidad real.
     * OJO: acá no hay short-circuit "si la clase conocida matchea, usar eso":
     * LinkedIn deja en el DOM <li class="scaffold-layout__list-item"> fantasma
     * (sin link ni data-job-id) mientras las cards reales son <li> de clase
     * hasheada con data-occludable-job-id. Si se devuelven los fantasmas, el
     * fallback bueno nunca corre y todo muere en "No se encontraron tarjetas".
     * Por eso: reunir todo, dedupear, y quedarse solo con lo que tiene link o
     * job-id resolvible.
     */
    function getJobCards() {
        const root = getSearchResultsRoot();
        const seen = new Set();
        const candidates = [];

        const add = (el) => {
            if (el && !seen.has(el)) {
                seen.add(el);
                candidates.push(el);
            }
        };

        // 0) Frontend actual (agosto de 2026): cada tarjeta es un DIV-botón,
        // no un anchor. El id real está en componentkey y es la señal más
        // precisa disponible: job-card-component-ref-4451472319.
        root.querySelectorAll(
            '[role="button"][componentkey^="job-card-component-ref-"]'
        ).forEach(add);

        // Variante del mismo layout donde role="button" vive en un ancestro.
        root.querySelectorAll('[componentkey^="job-card-component-ref-"]').forEach(el => {
            add(el.closest('[role="button"][componentkey^="job-card-component-ref-"]') || el);
        });

        // 1) Cards marcadas con el id del empleo (data-occludable-job-id en el
        //    <li> virtualizado, data-job-id en el contenedor interno). Son los
        //    atributos más estables: el propio JS de LinkedIn depende de ellos.
        root.querySelectorAll('[data-occludable-job-id], [data-job-id]').forEach(el => {
            add(el.closest('[data-occludable-job-id]') || el);
        });

        // 2) Anchors de empleo (/jobs/view/ o currentJobId=). En el frontend
        //    nuevo el anchor NO tiene ancestros <li> / .job-card-container /
        //    [data-job-id] (solo <div> de clases hasheadas): si ningún
        //    contenedor conocido existe, la card ES el anchor mismo — nunca
        //    descartar el anchor porque los closest() fallen.
        root.querySelectorAll(CARD_LINK_SELECTOR).forEach(a => {
            add(
                a.closest('[data-occludable-job-id]') ||
                a.closest('li') ||
                a.closest('.job-card-container') ||
                a.closest('[data-job-id]') ||
                a
            );
        });

        // 3) Clases de layouts anteriores, por si LinkedIn revierte.
        root.querySelectorAll(
            'li.jobs-search-results__list-item, li.scaffold-layout__list-item'
        ).forEach(add);

        // Solo cards con identidad real: descarta los <li> fantasma.
        return candidates.filter(c => cardLink(c));
    }

    // Id numérico del empleo desde los atributos data-* de la card (o de un
    // descendiente). Es la fuente de identidad cuando no hay anchor utilizable.
    function cardJobId(card) {
        const componentKey =
            card.getAttribute?.('componentkey')
            || card.querySelector?.('[componentkey^="job-card-component-ref-"]')
                ?.getAttribute('componentkey');
        const componentMatch = componentKey?.match(/job-card-component-ref-(\d+)/);
        if (componentMatch) return componentMatch[1];

        const own =
            card.getAttribute?.('data-occludable-job-id') ||
            card.getAttribute?.('data-job-id');
        if (own && /^\d+$/.test(own)) return own;

        const inner = card.querySelector?.('[data-job-id], [data-occludable-job-id]');
        const val =
            inner?.getAttribute('data-job-id') ||
            inner?.getAttribute('data-occludable-job-id');
        return val && /^\d+$/.test(val) ? val : null;
    }

    function cardLink(card) {
        // La card puede SER el anchor (frontend nuevo, sin contenedor conocido):
        // querySelector no matchea el propio elemento, hay que chequearlo aparte.
        const selfIsAnchor = card.matches?.(CARD_LINK_SELECTOR) ? card : null;

        const a = card.matches?.('a[href*="/jobs/view/"]')
            ? card
            : card.querySelector('a[href*="/jobs/view/"]');
        if (a?.href) return a.href.split("?")[0];

        // Recomendados / frontend nuevo: el id viene en ?currentJobId=ID. Se
        // normaliza a /jobs/view/ID/ para que el dedup y el link guardado sean
        // consistentes con el otro layout.
        const a2 = selfIsAnchor || card.querySelector('a[href*="currentJobId="]');
        const m = a2?.href?.match(/currentJobId=(\d+)/);
        if (m) return `https://www.linkedin.com/jobs/view/${m[1]}/`;

        // Sin anchor utilizable: derivar el link del data-job-id de la card.
        const jobId = cardJobId(card);
        if (jobId) return `https://www.linkedin.com/jobs/view/${jobId}/`;

        return null;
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
        const resultsRoot = getSearchResultsRoot();
        if (resultsRoot !== document && resultsRoot.scrollHeight > resultsRoot.clientHeight + 4) {
            resultsRoot.scrollTop += resultsRoot.clientHeight * 0.85;
            return;
        }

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

    // El frontend actual puede paginar resultados con un botón "Siguiente"
    // (ver moks/pagina-busqueda.html), en lugar de cargar todo con scroll.
    // No se usa una clase porque LinkedIn las hashea en cada despliegue.
    function findNextPageButton() {
        const root = getSearchResultsRoot();
        const stableButton = root.querySelector(
            '[data-testid="pagination-controls-next-button-visible"]'
        );
        if (stableButton
            && !stableButton.disabled
            && stableButton.getAttribute('aria-disabled') !== 'true') {
            return stableButton;
        }

        return [...root.querySelectorAll('button')].find(button => {
            const label = button.innerText?.replace(/\s+/g, ' ').trim();
            return label === 'Siguiente'
                && !button.disabled
                && button.getAttribute('aria-disabled') !== 'true';
        }) || null;
    }

    async function goToNextPage(seenLinks) {
        const button = findNextPageButton();
        if (!button) return false;

        button.scrollIntoView({ behavior: 'auto', block: 'center' });
        button.click();

        // La navegación es SPA: esperar por mutaciones a que aparezca al menos
        // una tarjeta que no pertenecía a la página anterior.
        return waitForDomCondition(
            () => getJobCards().some(card => {
                const link = cardLink(card);
                return link && !seenLinks.has(link);
            }),
            8000
        );
    }

    async function waitForCards() {
        // getJobCards ya filtra por identidad resolvible, así que "hay una
        // card" implica "hay una card con un id real".
        return waitForDomCondition(() => getJobCards().length > 0, WAIT_FOR_CARDS_MS);
    }

    function currentPageNumber() {
        const start = Number(new URL(location.href).searchParams.get('start') || 0);
        return Math.floor(start / 25) + 1;
    }

    /**
     * Recorre la lista por IDENTIDAD DE LINK, no por índice (la lista está
     * virtualizada: ~6-9 <li> vivos a la vez, reciclados al scrollear), y
     * SOLO junta links — sin clickear ni esperar el panel. Scrollea hasta que
     * MAX_EMPTY_SCROLLS pasadas seguidas no aporten links nuevos. Si el
     * frontend muestra el botón "Siguiente", continúa con la siguiente página.
     */
    async function collectJobLinks() {

        const hayTarjetas = await waitForCards();

        if (extractionCancelled) return { cancelled: true };

        if (!hayTarjetas) {
            return { error: "No se encontraron tarjetas. Asegurate de estar en la lista de empleos y que haya cargado." };
        }

        const seen = new Set();
        const jobs = [];
        let emptyScrolls = 0;

        while (true) {

            if (extractionCancelled) return { cancelled: true };

            const cards = getJobCards();

            let added = 0;
            for (const card of cards) {
                const link = cardLink(card);
                if (link && !seen.has(link)) {
                    seen.add(link);
                    jobs.push({ link, page: currentPageNumber() });
                    added++;
                }
            }

            if (added > 0) {
                emptyScrolls = 0;
                safeNotify({ type: "PROGRESS_LIST", current: jobs.length, label: "empleos" });

                // El layout actual entrega las 25 tarjetas de la página en el
                // DOM de una vez. Avanzar inmediatamente evita scrolls y timers
                // innecesarios que se congelan al cambiar de pestaña.
                if (cards.length >= LINKEDIN_PAGE_SIZE && findNextPageButton()) {
                    const advanced = await goToNextPage(seen);
                    if (extractionCancelled) return { cancelled: true };
                    if (advanced) continue;
                }
            } else {
                emptyScrolls++;

                // Una lista con paginador ya entregó todos los resultados de
                // esta página; no hace falta gastar otros scrolls de sondeo.
                if (findNextPageButton()) {
                    const advanced = await goToNextPage(seen);
                    if (extractionCancelled) return { cancelled: true };
                    if (advanced) {
                        emptyScrolls = 0;
                        continue;
                    }
                }

                if (emptyScrolls >= MAX_EMPTY_SCROLLS) {
                    const advanced = await goToNextPage(seen);
                    if (extractionCancelled) return { cancelled: true };
                    if (advanced) {
                        emptyScrolls = 0;
                        continue;
                    }
                    break; // lista agotada y no hay otra página
                }
            }

            scrollToLoadMore(cards);
            await sleep(700);
        }

        console.log(`[JobTracker] Lista recolectada — ${jobs.length} links`);

        if (jobs.length === 0) {
            return { error: "No se pudo obtener ningún link de empleo de la lista." };
        }

        return { jobs, total: jobs.length };
    }

    // Lock de corrida en curso. El guard __jtJobsLoaded evita listeners
    // duplicados, pero NO evita que el usuario dispare una segunda recolección
    // mientras la primera sigue viva (el popup se cierra solo al perder foco).
    let extractionRunning = false;

    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {

        if (message.type === 'CANCEL_LINKEDIN_COLLECTION') {
            extractionCancelled = true;
            window.dispatchEvent(new Event('__jtLinkedinCancel'));
            sendResponse({ stopped: true });
            return false;
        }

        if (message.type === "START_EXTRACTION") {

            if (extractionRunning) {
                sendResponse({ error: "Ya hay una extracción en curso en esta pestaña. Esperá a que termine (o recargá la página para cortarla)." });
                return false;
            }

            extractionRunning = true;
            extractionCancelled = false;
            sendResponse({ started: true });

            collectJobLinks()
                .then(result => {
                    if (result.cancelled) return;
                    if (result.error) {
                        safeNotify({
                            type: 'LINKEDIN_LIST_ERROR',
                            error: result.error
                        });
                        return;
                    }

                    // El relevo al background sale directamente desde la
                    // pestaña. Así no se pierde si el popup ya fue destruido.
                    safeNotify({
                        type: 'LINKEDIN_LIST_READY',
                        jobs: result.jobs,
                        total: result.total,
                        filename: message.filename,
                        runId: message.runId
                    });
                })
                .catch(err => {
                    console.error(err);
                    safeNotify({ type: 'LINKEDIN_LIST_ERROR', error: err.message });
                })
                .finally(() => {
                    extractionRunning = false;
                });

            return false;
        }
    });

    // Gancho de test: `module` no existe en el navegador, así que esto nunca
    // corre ahí — es exactamente el mismo código que ejecuta Chrome. Solo se
    // activa cuando Node importa este archivo con jsdom proveyendo
    // document/window (ver tests/dom/linkedin-list.test.js). No cambia nada
    // del comportamiento real de la extensión.
    if (typeof module !== 'undefined') {
        module.exports = { cardLink, cardJobId, getJobCards, currentPageNumber };
    }

})();
