/**
 * posts-content.js — Scraper de la sección "Publicaciones" de LinkedIn Jobs
 * (posts del feed que a veces traen una tarjeta de empleo embebida con botón "Ver empleo").
 *
 * IMPORTANTE: las clases CSS de esta sección son hashes generados dinámicamente
 * (ej. "_4e88d095") y cambian entre builds de LinkedIn — por eso NO se usan como
 * selectores. Todo se ubica por atributos semánticos (data-testid, href, aria-label)
 * y por posición estructural relativa, que son mucho más estables.
 *
 * Si LinkedIn cambia el markup, lo único que hay que tocar es el objeto SELECTORS
 * de más abajo.
 */

const SELECTORS = {
    // Contenedor de cada publicación individual en el feed.
    postContainer: '[role="listitem"]',

    // Span que contiene el texto completo del post (el texto real ya está
    // completo en el DOM aunque se vea truncado visualmente con "...más").
    postText: '[data-testid="expandable-text-box"]',

    // Botón decorativo "...más" — se elimina del texto extraído, no se clickea.
    seeMoreButton: '[data-testid="expandable-text-button"]',

    // Link(s) hacia la oferta embebida. Puede haber 2 <a> con el mismo href:
    // el que envuelve toda la tarjeta (título/empresa/ubicación) y el botón "Ver empleo".
    jobLink: 'a[href*="/jobs/view/"]',

    // Link al perfil de quien publicó el post — se usa solo como respaldo de "link"
    // cuando el post no trae empleo embebido.
    authorLink: 'a[href*="/in/"], a[href*="/company/"]',
};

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

    if (anchors.length === 0) {
        return null;
    }

    // El <a> "tarjeta" trae título+empresa+ubicación (varios <p>); el <a> "Ver empleo" no.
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

    if (!titulo && !empresa && !link) {
        return null;
    }

    return { titulo, empresa, ubicacion, link };
}

function extractAuthorProfileUrl(container) {
    const authorAnchor = container.querySelector(SELECTORS.authorLink);
    return authorAnchor?.href ? authorAnchor.href.split('?')[0] : null;
}

// Largo arbitrario para el título de respaldo cuando el post no trae tarjeta
// de empleo (no hay patrón confiable para "adivinar" un título real).
const FALLBACK_TITLE_LENGTH = 80;

function fallbackTitle(descripcion) {
    if (!descripcion) return null;

    const oneLine = descripcion.replace(/\s+/g, ' ').trim();

    if (oneLine.length <= FALLBACK_TITLE_LENGTH) {
        return oneLine;
    }

    return oneLine.slice(0, FALLBACK_TITLE_LENGTH).trim() + '...';
}

function extractPost(container) {

    const descripcion = cleanText(container.querySelector(SELECTORS.postText));

    const jobCard = extractJobCard(container);

    const oferta = {
        titulo: jobCard?.titulo || fallbackTitle(descripcion),
        empresa: jobCard?.empresa || null,
        ubicacion: jobCard?.ubicacion || null,
        descripcion,
        link: jobCard?.link || extractAuthorProfileUrl(container),
        extraido_en: new Date().toISOString()
    };

    console.log("[JobTracker] Publicación extraída:", oferta);

    // dedupeKey solo existe si hay link de empleo. Un post de solo texto
    // no tiene una clave natural de identidad, así que nunca se descarta
    // como duplicado de otro post de texto (aunque sea del mismo autor).
    const dedupeKey = jobCard?.link || null;

    return { oferta, dedupeKey };
}

function extractAllPosts() {

    const containers = Array.from(
        document.querySelectorAll(SELECTORS.postContainer)
    );

    const total = containers.length;

    if (total === 0) {
        return { error: "No se encontraron publicaciones" };
    }

    console.log(`[JobTracker] Encontradas ${total} publicaciones`);

    const ofertas = [];
    const seen = new Set();

    containers.forEach((container, i) => {

        try {

            const { oferta, dedupeKey } = extractPost(container);

            if (dedupeKey && seen.has(dedupeKey)) {
                console.warn("[JobTracker] Publicación duplicada:", dedupeKey);
            } else {
                if (dedupeKey) seen.add(dedupeKey);
                ofertas.push(oferta);
            }

        } catch (err) {
            console.error(`[JobTracker] Error publicación ${i + 1}`, err);
        }

        chrome.runtime.sendMessage({
            type: "PROGRESS",
            current: i + 1,
            total
        });
    });

    console.log("[JobTracker] FIN publicaciones");
    console.log(ofertas);

    return {
        ofertas,
        total: ofertas.length
    };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {

    if (message.type === "START_EXTRACTION_POSTS") {

        try {
            const result = extractAllPosts();
            sendResponse(result);
        } catch (err) {
            console.error(err);
            sendResponse({ error: err.message });
        }

        return true;
    }
});
