
(function () {

    if (window.__jtFeedLoaded) {
        return;
    }
    window.__jtFeedLoaded = true;

    // Cuánto tiempo se le permite scrollear al feed por corrida. El tiempo manda;
    // la cantidad de scrolls es solo la consecuencia de este número.
    const FEED_SCROLL_MS = 60000;
    const FEED_SCROLL_WAIT_MS = 900;
    const FEED_SCROLL_STEP_RATIO = 0.85;

    const MAX_SCROLL_ITERATIONS = 100;

    // Persistencia de dedup entre corridas.
    const SEEN_STORE_KEY = 'seenFeed';
    const SEEN_TTL_MS = 14 * 24 * 60 * 60 * 1000; // 14 días

    const SELECTORS = {
        postContainer: '[role="listitem"]',
        postText: '[data-testid="expandable-text-box"]',
        seeMoreButton: '[data-testid="expandable-text-button"]',
        jobLink: 'a[href*="/jobs/view/"]',
        authorLink: 'a[href*="/in/"], a[href*="/company/"]',
        postImage: 'img[alt="Ver imagen"]',
    };

    function sleep(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    function safeNotify(msg) {
        try {
            chrome.runtime.sendMessage(msg, () => { void chrome.runtime.lastError; });
        } catch (_) { }
    }

    // Hash estable y compacto (djb2) para no guardar descripciones enteras en storage.
    function hashKey(str) {
        let h = 5381;
        for (let i = 0; i < str.length; i++) {
            h = ((h << 5) + h + str.charCodeAt(i)) | 0;
        }
        return 'h' + (h >>> 0).toString(36);
    }

    async function loadSeen() {
        try {
            const data = await chrome.storage.local.get(SEEN_STORE_KEY);
            const map = data[SEEN_STORE_KEY] || {};
            const now = Date.now();
            const fresh = {};
            for (const [k, ts] of Object.entries(map)) {
                if (now - ts < SEEN_TTL_MS) fresh[k] = ts;
            }
            return fresh;
        } catch (_) {
            return {};
        }
    }

    async function saveSeen(map) {
        try {
            await chrome.storage.local.set({ [SEEN_STORE_KEY]: map });
        } catch (_) { }
    }

    function cleanText(el) {
        if (!el) return null;

        const clone = el.cloneNode(true);
        clone.querySelectorAll(SELECTORS.seeMoreButton).forEach(btn => btn.remove());
        clone.querySelectorAll('br').forEach(br => br.replaceWith('\n'));

        return clone.textContent
            .replace(/[ \t]+/g, ' ')
            .replace(/\n{3,}/g, '\n\n')
            .trim();
    }

    function extractJobCard(container) {

        const anchors = Array.from(container.querySelectorAll(SELECTORS.jobLink));
        if (anchors.length === 0) return null;

        const cardAnchor =
            anchors.find(a => a.querySelectorAll('p').length >= 2) || anchors[0];
        const linkAnchor = anchors[0];
        const ps = cardAnchor.querySelectorAll('p');

        const titulo =
            ps[0]?.querySelector('span')?.textContent?.trim()
            || ps[0]?.textContent?.trim()
            || null;

        const empresa = ps[1]?.textContent?.trim() || null;
        const ubicacion = ps[2]?.textContent?.trim() || null;
        const link = linkAnchor.href ? linkAnchor.href.split('?')[0] : null;

        if (!titulo && !empresa && !link) return null;

        return { titulo, empresa, ubicacion, link };
    }

    function extractAuthor(container) {

        // El post suele traer 2 <a> al mismo perfil: uno envuelve solo el avatar
        // (sin texto, solo <img>) y otro envuelve el nombre/encabezado. Se busca
        // el que tenga texto en vez de asumir que es siempre el primero en el DOM.
        const authorAnchors = Array.from(container.querySelectorAll(SELECTORS.authorLink));
        if (authorAnchors.length === 0) return { nombre: null, perfil: null };

        const perfil = authorAnchors[0].href ? authorAnchors[0].href.split('?')[0] : null;

        const nameAnchor =
            authorAnchors.find(a => a.textContent.trim().length > 0) || authorAnchors[0];
        const namePara = nameAnchor.querySelector('p');

        const nombre =
            namePara?.querySelector('span')?.textContent?.trim()
            || namePara?.textContent?.trim()
            || nameAnchor.textContent.trim()
            || null;

        return { nombre, perfil };
    }

    function extractImages(container) {
        return Array.from(container.querySelectorAll(SELECTORS.postImage))
            .map(img => img.src)
            .filter(Boolean);
    }

    function extractPost(container) {

        const descripcion = cleanText(container.querySelector(SELECTORS.postText));
        const jobCard = extractJobCard(container);
        const autor = extractAuthor(container);
        const imagenes = extractImages(container);

        const oferta = {
            fuente: 'linkedin_feed',
            autor: autor.nombre,
            autor_perfil: autor.perfil,
            descripcion,
            tiene_tarjeta_empleo: jobCard !== null,
            tarjeta_empleo: jobCard,
            imagenes,
            extraido_en: new Date().toISOString()
        };


        const dedupeKey =
            jobCard?.link
            || hashKey((autor.perfil || 'anon') + '\n' + (descripcion || ''));

        return { oferta, dedupeKey };
    }

    function findScrollContainer() {
        let el = document.querySelector(SELECTORS.postContainer);

        while (el && el !== document.body) {
            const style = getComputedStyle(el);
            const isScrollable =
                /(auto|scroll)/.test(style.overflowY) && el.scrollHeight > el.clientHeight + 4;

            if (isScrollable) return el;
            el = el.parentElement;
        }

        return null; // null => usar la ventana
    }

    function scrollFeed(container, amount) {
        if (container) {
            container.scrollTop += amount;
        } else {
            window.scrollBy(0, amount);
        }
    }

    async function scrapeFeed() {

        const endTime = Date.now() + FEED_SCROLL_MS;

        const persisted = await loadSeen();          // { key: ts } de corridas anteriores
        const seen = new Set(Object.keys(persisted)); // se siembra con lo ya visto → se saltea
        const ofertas = [];

        function harvest() {
            document.querySelectorAll(SELECTORS.postContainer).forEach(container => {
                try {
                    const { oferta, dedupeKey } = extractPost(container);

                    if (seen.has(dedupeKey)) return;

                    seen.add(dedupeKey);
                    persisted[dedupeKey] = Date.now();
                    ofertas.push(oferta);

                } catch (err) {
                    console.error('[JobTracker] Error extrayendo post del feed', err);
                }
            });
        }

        harvest(); // lo que ya esté renderizado antes de empezar a scrollear

        let iterations = 0;

        while (Date.now() < endTime && iterations < MAX_SCROLL_ITERATIONS) {

            const scrollContainer = findScrollContainer();
            const step = (scrollContainer ? scrollContainer.clientHeight : window.innerHeight)
                * FEED_SCROLL_STEP_RATIO;

            scrollFeed(scrollContainer, step);

            await sleep(FEED_SCROLL_WAIT_MS);

            harvest();
            iterations++;

            safeNotify({ type: 'PROGRESS_LIST', current: ofertas.length, label: 'publicaciones' });
        }

        await saveSeen(persisted);

        console.log(`[JobTracker] Feed: ${ofertas.length} publicaciones nuevas en ${iterations} scrolls`);

        return { ofertas, total: ofertas.length };
    }

    function generateFilename(prefix) {
        const now = new Date();
        const pad = n => String(n).padStart(2, '0');
        const ts = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
        return `${prefix}_${ts}.json`;
    }

    chrome.runtime.onMessage.addListener((message) => {

        if (message.type === 'START_EXTRACTION_FEED') {

            scrapeFeed()
                .then(({ ofertas, total }) => {
                    const filename = generateFilename('linkedin_feed');

                    chrome.runtime.sendMessage({
                        type: 'DOWNLOAD_JSON',
                        data: ofertas,
                        filename
                    });

                    safeNotify({ type: 'FEED_DONE', total, filename });
                })
                .catch(err => {
                    console.error(err);
                    safeNotify({ type: 'FEED_ERROR', error: err.message });
                });
        }
    });

})();
