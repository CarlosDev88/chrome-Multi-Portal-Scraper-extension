/**
 * linkedin-feed-content.js — Scraper del feed principal de LinkedIn (infinite scroll).
 *
 * A diferencia de posts-content.js (búsqueda "Publicaciones", ya filtrada por
 * keyword), el feed principal trae contenido sin filtrar: hay que hacer scroll
 * para que cargue, y buena parte de lo que aparece no tiene nada que ver con
 * empleo. Por eso esto NO usa el schema estándar de oferta — guarda todo tal
 * cual, con un booleano tiene_tarjeta_empleo, para que el filtrado real
 * (¿esto es una oferta o no?) se resuelva después en el pipeline de Python.
 *
 * El feed está virtualizado igual que la lista de Jobs: los posts que quedan
 * arriba se pueden reciclar del DOM a medida que se scrollea. Por eso se
 * extrae de forma incremental en cada tick de scroll, no todo al final.
 *
 * Reusa el mismo componente de post que posts-content.js (mismas clases
 * dinámicas hasheadas → mismos selectores por atributo/estructura, no CSS).
 */

// Cuánto tiempo se le permite scrollear al feed por corrida. El tiempo manda;
// la cantidad de scrolls es solo la consecuencia de este número.
const FEED_SCROLL_MS = 60000;
const FEED_SCROLL_WAIT_MS = 900;
const FEED_SCROLL_STEP_RATIO = 0.85; // fracción del alto de ventana por scroll

// Salvavidas: no debería activarse nunca en condiciones normales, solo evita
// un bucle infinito si el chequeo de tiempo fallara por algún motivo.
const MAX_SCROLL_ITERATIONS = 100;

const SELECTORS = {
    postContainer: '[role="listitem"]',
    postText: '[data-testid="expandable-text-box"]',
    seeMoreButton: '[data-testid="expandable-text-button"]',
    jobLink: 'a[href*="/jobs/view/"]',
    authorLink: 'a[href*="/in/"], a[href*="/company/"]',
    // alt="Ver imagen" es el texto de accesibilidad genérico que LinkedIn usa
    // para las imágenes adjuntas a un post — no depende del autor ni la empresa,
    // a diferencia del alt del avatar ("Ver perfil de X") o el logo de empresa.
    postImage: 'img[alt="Ver imagen"]',
};

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function safeNotify(msg) {
    try {
        chrome.runtime.sendMessage(msg);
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

    if (anchors.length === 0) {
        return null;
    }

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

function extractAuthor(container) {

    // El post suele traer 2 <a> al mismo perfil: uno envuelve solo el avatar
    // (sin texto, solo <img>) y otro envuelve el nombre/encabezado. Se busca
    // el que tenga texto en vez de asumir que es siempre el primero en el DOM.
    const authorAnchors = Array.from(container.querySelectorAll(SELECTORS.authorLink));

    if (authorAnchors.length === 0) {
        return { nombre: null, perfil: null };
    }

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

    // Sin permalink real del post (LinkedIn no lo expone en el DOM del feed),
    // así que se arma una clave compuesta para no duplicar un post que sigue
    // presente en el DOM entre dos "harvests" consecutivos, o que reaparece
    // tras el reciclado de la lista virtualizada.
    const dedupeKey =
        jobCard?.link
        || `${autor.perfil || 'anon'}::${(descripcion || '').slice(0, 60)}`;

    return { oferta, dedupeKey };
}

// El feed suele renderizarse dentro de una lista virtualizada
// (data-component-type="LazyColumn") con SU PROPIO contenedor de scroll
// interno, no el de la ventana — hacer scroll de la ventana no mueve nada
// ahí. Se detecta el ancestro real con scroll subiendo desde un post hasta
// encontrar uno con overflow-y auto/scroll y contenido más alto que su caja;
// si no aparece ninguno, se asume que sí es la ventana.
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
    const seen = new Set();
    const ofertas = [];

    function harvest() {
        document.querySelectorAll(SELECTORS.postContainer).forEach(container => {
            try {
                const { oferta, dedupeKey } = extractPost(container);

                if (seen.has(dedupeKey)) return;

                seen.add(dedupeKey);
                ofertas.push(oferta);

            } catch (err) {
                console.error('[JobTracker] Error extrayendo post del feed', err);
            }
        });
    }

    harvest(); // lo que ya esté renderizado antes de empezar a scrollear

    let iterations = 0;

    while (Date.now() < endTime && iterations < MAX_SCROLL_ITERATIONS) {

        // Se re-detecta en cada vuelta: la lista puede reemplazar/recrear su
        // contenedor de scroll a medida que se recicla el contenido virtualizado.
        const scrollContainer = findScrollContainer();
        const step = (scrollContainer ? scrollContainer.clientHeight : window.innerHeight)
            * FEED_SCROLL_STEP_RATIO;

        scrollFeed(scrollContainer, step);

        await sleep(FEED_SCROLL_WAIT_MS);

        harvest();
        iterations++;

        safeNotify({ type: 'PROGRESS_LIST', current: ofertas.length, label: 'publicaciones' });
    }

    console.log(`[JobTracker] Feed: ${ofertas.length} publicaciones en ${iterations} scrolls`);

    return { ofertas, total: ofertas.length };
}

function generateFilename(prefix) {
    const now = new Date();
    const pad = n => String(n).padStart(2, '0');
    const ts = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    return `${prefix}_${ts}.json`;
}

// No se usa sendResponse acá a propósito: la corrida completa dura ~1 minuto
// y no puede depender de que el popup siga abierto escuchándola (se cierra
// solo al perder el foco). En vez de eso, cuando termina, le pide la descarga
// directo a background.js y avisa por un broadcast aparte (FEED_DONE) que el
// popup escucha si sigue abierto — mismo patrón que el pipeline de Get on Board.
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
