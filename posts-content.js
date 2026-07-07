/**
 * posts-content.js — Scraper de la sección "Publicaciones" de LinkedIn Jobs
 * (posts del feed que a veces traen una tarjeta de empleo embebida con botón "Ver empleo").
 *
 * IMPORTANTE: las clases CSS de esta sección son hashes generados dinámicamente
 * (ej. "_4e88d095") y cambian entre builds de LinkedIn — por eso NO se usan como
 * selectores. Todo se ubica por atributos semánticos (data-testid, href, aria-label)
 * y por posición estructural relativa, que son mucho más estables.
 *
 * Si LinkedIn cambia el markup, lo único que hay que tocar es el objeto SELECTORS.
 *
 * Todo va dentro de un IIFE con guard de idempotencia (window.__jtPostsLoaded)
 * por la misma razón que content.js: evita registrar listeners duplicados si el
 * archivo se reinyecta.
 *
 * Dedup ENTRE CORRIDAS: los posts vistos se persisten en chrome.storage.local
 * (clave SEEN_STORE_KEY) para que una segunda corrida no vuelva a traer los
 * posts que ya se capturaron antes. Antes el Set `seen` nacía y moría en cada
 * corrida, así que re-scrapear devolvía todo lo que siguiera en el DOM.
 */
(function () {

    if (window.__jtPostsLoaded) {
        return;
    }
    window.__jtPostsLoaded = true;

    const SELECTORS = {
        postContainer: '[role="listitem"]',
        postText: '[data-testid="expandable-text-box"]',
        seeMoreButton: '[data-testid="expandable-text-button"]',
        jobLink: 'a[href*="/jobs/view/"]',
        authorLink: 'a[href*="/in/"], a[href*="/company/"]',
    };

    const FALLBACK_TITLE_LENGTH = 80;

    // Persistencia de dedup entre corridas.
    const SEEN_STORE_KEY = 'seenPosts';
    const SEEN_TTL_MS = 14 * 24 * 60 * 60 * 1000; // 14 días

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

    function extractAuthorProfileUrl(container) {
        const authorAnchor = container.querySelector(SELECTORS.authorLink);
        return authorAnchor?.href ? authorAnchor.href.split('?')[0] : null;
    }

    function fallbackTitle(descripcion) {
        if (!descripcion) return null;
        const oneLine = descripcion.replace(/\s+/g, ' ').trim();
        if (oneLine.length <= FALLBACK_TITLE_LENGTH) return oneLine;
        return oneLine.slice(0, FALLBACK_TITLE_LENGTH).trim() + '...';
    }

    function extractPost(container) {

        const descripcion = cleanText(container.querySelector(SELECTORS.postText));
        const jobCard = extractJobCard(container);
        const autorPerfil = extractAuthorProfileUrl(container);

        const oferta = {
            titulo: jobCard?.titulo || fallbackTitle(descripcion),
            empresa: jobCard?.empresa || null,
            ubicacion: jobCard?.ubicacion || null,
            descripcion,
            link: jobCard?.link || autorPerfil,
            extraido_en: new Date().toISOString()
        };

        // Clave de dedup entre corridas: link del empleo si existe; si no, hash
        // del perfil del autor + la descripción COMPLETA. Usar la descripción
        // completa (vía hash) en vez de los primeros 80 chars hace la colisión
        // entre dos posts distintos del mismo autor prácticamente imposible, así
        // que sirve tanto dentro de la corrida como entre corridas.
        const dedupeKey =
            jobCard?.link
            || (descripcion ? hashKey((autorPerfil || 'anon') + '\n' + descripcion) : null);

        return { oferta, dedupeKey };
    }

    async function extractAllPosts() {

        const containers = Array.from(
            document.querySelectorAll(SELECTORS.postContainer)
        );

        const total = containers.length;
        if (total === 0) {
            return { error: "No se encontraron publicaciones" };
        }

        const persisted = await loadSeen();      // { key: timestamp } de corridas anteriores
        const seen = new Set(Object.keys(persisted));
        const ofertas = [];

        containers.forEach((container, i) => {

            try {
                const { oferta, dedupeKey } = extractPost(container);

                // Sin dedupeKey (post de solo texto sin descripción legible) no se
                // puede identificar de forma estable: se incluye igual, sin dedup.
                if (dedupeKey && seen.has(dedupeKey)) {
                    // Ya visto (en esta corrida o en una anterior) → se salta.
                } else {
                    if (dedupeKey) {
                        seen.add(dedupeKey);
                        persisted[dedupeKey] = Date.now();
                    }
                    ofertas.push(oferta);
                }

            } catch (err) {
                console.error(`[JobTracker] Error publicación ${i + 1}`, err);
            }

            safeNotify({ type: "PROGRESS", current: i + 1, total });
        });

        await saveSeen(persisted);

        console.log(`[JobTracker] FIN publicaciones — ${ofertas.length} nuevas de ${total} en pantalla`);

        return { ofertas, total: ofertas.length };
    }

    function safeNotify(msg) {
        try {
            chrome.runtime.sendMessage(msg, () => { void chrome.runtime.lastError; });
        } catch (_) { }
    }

    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {

        if (message.type === "START_EXTRACTION_POSTS") {

            extractAllPosts()
                .then(sendResponse)
                .catch(err => {
                    console.error(err);
                    sendResponse({ error: err.message });
                });

            return true;
        }
    });

})();
