const GETONBRD_CONCURRENCY = 4;
// Incluye carga de red + hidratación del frontend de LinkedIn. El content
// script espera hasta 12 s por el contenido, así que 20 s totales era poco en
// conexiones lentas y podía cerrar la pestaña mientras aún estaba hidratando.
const TAB_TIMEOUT_MS = 35000;

// --- Concurrencia ---
// Ruta rápida (fetch directo, sin abrir pestaña): barata, se puede paralelizar
// mucho más. Ruta lenta (pestaña de fondo con el SPA completo): LinkedIn
// rate-limita agresivo (429), así que se mantiene en 4 y con pausa aleatoria.
// Si reaparecen 429, bajar LINKEDIN_FETCH_CONCURRENCY antes que tocar otra cosa.
const LINKEDIN_FETCH_CONCURRENCY = 5;
const LINKEDIN_TAB_CONCURRENCY = 4;
const LINKEDIN_DELAY_MIN_MS = 120;
const LINKEDIN_DELAY_MAX_MS = 350;

const LINKEDIN_RUN_STATE_KEY = 'linkedinJobsRun';
// Resultados parciales persistidos. Es lo que hace que "Detener y guardar"
// funcione siempre: aunque el service worker MV3 se recicle a mitad de corrida
// (o el usuario detenga durante la recolección), lo extraído ya está en disco.
const LINKEDIN_RESULTS_KEY = 'linkedinJobsResults';
// Cola de vacantes que faltan. Junto con LINKEDIN_RESULTS_KEY es lo que
// permite retomar una corrida si el service worker muere: los links ya
// procesados se van sacando de aca, asi que al reanudar no se vuelve a
// descargar nada que ya este bajado.
const LINKEDIN_QUEUE_KEY = 'linkedinJobsQueue';
const RESULTS_FLUSH_EVERY = 5;

let activeLinkedinRun = null;

// Serializa las escrituras: los workers pueden terminar casi al mismo
// tiempo y no queremos que un contador viejo sobrescriba uno más reciente.
let linkedinStateWriteQueue = Promise.resolve();

function enqueueStateWrite(task) {
    linkedinStateWriteQueue = linkedinStateWriteQueue.catch(() => {}).then(task);
    return linkedinStateWriteQueue;
}

function replaceLinkedinRunState(state) {
    return enqueueStateWrite(() =>
        chrome.storage.local.set({
            [LINKEDIN_RUN_STATE_KEY]: { ...state, updatedAt: Date.now() }
        })
    );
}

function updateLinkedinRunState(patch) {
    return enqueueStateWrite(async () => {
        const data = await chrome.storage.local.get(LINKEDIN_RUN_STATE_KEY);
        await chrome.storage.local.set({
            [LINKEDIN_RUN_STATE_KEY]: {
                ...(data[LINKEDIN_RUN_STATE_KEY] || {}),
                ...patch,
                updatedAt: Date.now()
            }
        });
    });
}

// --- Resultados parciales en disco ---

function resetStoredResults() {
    return enqueueStateWrite(() =>
        chrome.storage.local.set({ [LINKEDIN_RESULTS_KEY]: [] })
    );
}

// Anexa un lote al array persistido. Va por la misma cola serializada que el
// estado para que dos workers no se pisen el array.
function appendStoredResults(batch) {
    if (!batch.length) return linkedinStateWriteQueue;
    const toWrite = batch.slice();
    return enqueueStateWrite(async () => {
        const data = await chrome.storage.local.get(LINKEDIN_RESULTS_KEY);
        const current = Array.isArray(data[LINKEDIN_RESULTS_KEY])
            ? data[LINKEDIN_RESULTS_KEY]
            : [];
        await chrome.storage.local.set({
            [LINKEDIN_RESULTS_KEY]: current.concat(toWrite)
        });
    });
}

function saveQueue(jobs, filename, runId) {
    return enqueueStateWrite(() =>
        chrome.storage.local.set({
            [LINKEDIN_QUEUE_KEY]: { filename, runId, total: jobs.length, pending: jobs }
        })
    );
}

// Saca del disco los links ya procesados (con exito o no). Se hace en la misma
// escritura serializada que los resultados para que cola y resultados nunca
// queden desincronizados.
function pruneQueue(processedLinks) {
    if (!processedLinks.length) return linkedinStateWriteQueue;
    const done = new Set(processedLinks);
    return enqueueStateWrite(async () => {
        const data = await chrome.storage.local.get(LINKEDIN_QUEUE_KEY);
        const stored = data[LINKEDIN_QUEUE_KEY];
        if (!stored?.pending) return;
        await chrome.storage.local.set({
            [LINKEDIN_QUEUE_KEY]: {
                ...stored,
                pending: stored.pending.filter(job => !done.has(job.link))
            }
        });
    });
}

async function readStoredQueue() {
    await linkedinStateWriteQueue.catch(() => {});
    const data = await chrome.storage.local.get(LINKEDIN_QUEUE_KEY);
    return data[LINKEDIN_QUEUE_KEY] || null;
}

async function readStoredResults() {
    await linkedinStateWriteQueue.catch(() => {});
    const data = await chrome.storage.local.get(LINKEDIN_RESULTS_KEY);
    return Array.isArray(data[LINKEDIN_RESULTS_KEY]) ? data[LINKEDIN_RESULTS_KEY] : [];
}

function restoreSourceTabDiscardable(tabId) {
    if (!Number.isInteger(tabId)) return;
    chrome.tabs.update(tabId, { autoDiscardable: true }, () => {
        void chrome.runtime.lastError;
    });
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function randomLinkedinDelay() {
    return LINKEDIN_DELAY_MIN_MS + Math.random() * (LINKEDIN_DELAY_MAX_MS - LINKEDIN_DELAY_MIN_MS);
}

// El SW no tiene Blob URLs, así que se usa data:. Payloads muy grandes pueden
// ser rechazados por chrome.downloads, así que el resultado del error se
// propaga (antes se perdía en silencio y parecía que "no guardaba nada").
function downloadJson(data, filename) {
    return new Promise((resolve) => {
        let dataUrl;
        try {
            const json = JSON.stringify(data, null, 2);
            dataUrl = 'data:application/json;charset=utf-8,' + encodeURIComponent(json);
        } catch (err) {
            resolve({ ok: false, error: `No se pudo serializar el JSON: ${err.message}` });
            return;
        }

        // Ruta relativa a la carpeta de Descargas del sistema (Chrome la crea si no existe)
        const filePath = `JobTracker/${filename}`;

        chrome.downloads.download({
            url: dataUrl,
            filename: filePath,
            saveAs: false
        }, (downloadId) => {
            if (chrome.runtime.lastError) {
                console.error('[JobTracker] Download error:', chrome.runtime.lastError.message);
                resolve({ ok: false, error: chrome.runtime.lastError.message });
            } else {
                resolve({ ok: true, downloadId, filename: filePath });
            }
        });
    });
}

// Notifica al popup si está abierto; si no hay nadie escuchando, Chrome deja
// un lastError silencioso — lo leemos para que no quede como error suelto.
function safeBroadcast(msg) {
    chrome.runtime.sendMessage(msg, () => {
        void chrome.runtime.lastError;
    });
}

// ---------------------------------------------------------------------------
// Ruta rápida: detalle por fetch, sin abrir pestaña
// ---------------------------------------------------------------------------
// Abrir /jobs/view/<id>/ en una pestaña carga el SPA entero (JS, imágenes,
// hidratación de React): 3-8 s por vacante. Los mismos datos están en HTML
// estático en dos sitios accesibles con un simple fetch desde el SW:
//   1) el bloque schema.org JobPosting del propio /jobs/view/<id>/, pedido CON
//      la sesion del usuario (credentials: 'include'). Es la via principal:
//      misma cuenta logueada y misma fuente de texto que ya usaba el content
//      script dentro de la pestana, solo que sin arrancar el SPA.
//   2) el endpoint publico de invitado (jobs-guest/.../jobPosting/<id>), como
//      red de seguridad para vacantes donde el JSON-LD no venga. Es una vista
//      de invitado: puede traer menos datos, por eso va segundo y nunca antes.
// Cualquiera de los dos responde en 200-500 ms. La pestana queda como ultimo
// recurso y tambien corre con la sesion del usuario.

// La pagina autenticada es el HTML completo (cientos de KB), bastante mas
// pesada que el fragmento de invitado: 8 en paralelo era demasiado agresivo.
const FETCH_TIMEOUT_MS = 15000;
const RATE_LIMIT_BASE_MS = 2000;
const RATE_LIMIT_MAX_MS = 60000;
const RATE_LIMIT_RETRIES = 4;
const PATH_FAILURES_BEFORE_DISABLE = 6;

// Fallos CONSECUTIVOS por via. Si una via deja de servir (LinkedIn cambio el
// layout, la sesion cayo), se desactiva sola y se deja de gastar un fetch por
// empleo en ella durante el resto de la corrida.
const pathFailures = { jsonld: 0, guest: 0 };
const pathDisabled = { jsonld: false, guest: false };

let rateLimitedUntil = 0;
let rateLimitBackoffMs = RATE_LIMIT_BASE_MS;

function jobIdFromLink(link) {
    return link.match(/\/jobs\/view\/(\d+)/)?.[1]
        || link.match(/currentJobId=(\d+)/)?.[1]
        || null;
}

const HTML_ENTITIES = {
    '&nbsp;': ' ', '&amp;': '&', '&lt;': '<', '&gt;': '>',
    '&quot;': '"', '&#39;': "'", '&apos;': "'", '&hellip;': '…',
    '&mdash;': '—', '&ndash;': '–'
};

// No hay DOMParser en un service worker MV3: se convierte a texto a mano.
function htmlToText(html) {
    if (!html) return '';
    return html
        .replace(/<script[\s\S]*?<\/script>/gi, '')
        .replace(/<style[\s\S]*?<\/style>/gi, '')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<li[^>]*>/gi, '\n• ')
        .replace(/<\/(p|div|li|ul|ol|h[1-6]|tr|section)>/gi, '\n')
        .replace(/<[^>]+>/g, '')
        .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)))
        .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
        .replace(/&[a-z#0-9]+;/gi, m => HTML_ENTITIES[m.toLowerCase()] ?? m)
        .replace(/[ \t ]+/g, ' ')
        .replace(/ *\n */g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

function isValidDetail(detail) {
    return !!(detail && detail.titulo && detail.descripcion && detail.descripcion.length > 100);
}

// Un fetch sin timeout es un worker colgado para siempre: cuando LinkedIn
// aprieta no siempre responde 429, a veces simplemente deja la conexion
// abierta sin contestar. La ruta de pestana siempre tuvo su TAB_TIMEOUT_MS;
// esta no tenia nada y por eso el pipeline se congelaba en seco.
async function fetchText(url, signal, init = {}) {
    const controller = new AbortController();
    let timedOut = false;

    const onOuterAbort = () => controller.abort();
    signal?.addEventListener('abort', onOuterAbort, { once: true });

    const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
    }, FETCH_TIMEOUT_MS);

    let res;
    try {
        res = await fetch(url, {
            signal: controller.signal,
            redirect: 'follow',
            headers: { 'Accept': 'text/html,application/xhtml+xml' },
            ...init
        });
    } catch (err) {
        if (timedOut) throw new Error(`Timeout de ${FETCH_TIMEOUT_MS} ms en ${url}`);
        throw err;
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onOuterAbort);
    }

    if (res.status === 429) {
        const err = new Error('429');
        err.rateLimited = true;
        throw err;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.text();
}

// 1) Endpoint público de invitado: HTML estático, sin JS ni sesión.
async function detailFromGuestEndpoint(jobId, signal) {
    const html = await fetchText(
        `https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/${jobId}`,
        signal,
        { credentials: 'omit' }
    );

    const descHtml =
        html.match(/class="[^"]*show-more-less-html__markup[^"]*"[^>]*>([\s\S]*?)<\/div>/i)?.[1]
        || html.match(/class="[^"]*description__text[^"]*"[^>]*>([\s\S]*?)<\/section>/i)?.[1];

    const detail = {
        titulo: htmlToText(html.match(/class="[^"]*top-card-layout__title[^"]*"[^>]*>([\s\S]*?)<\/h2>/i)?.[1]) || null,
        empresa: htmlToText(html.match(/class="[^"]*topcard__org-name-link[^"]*"[^>]*>([\s\S]*?)<\/a>/i)?.[1])
            || htmlToText(html.match(/class="[^"]*topcard__flavor[^"]*"[^>]*>([\s\S]*?)<\/(?:a|span)>/i)?.[1])
            || null,
        ubicacion: htmlToText(html.match(/class="[^"]*topcard__flavor--bullet[^"]*"[^>]*>([\s\S]*?)<\/span>/i)?.[1]) || null,
        descripcion: htmlToText(descHtml) || null,
        via: 'guest'
    };

    return isValidDetail(detail) ? detail : null;
}

// 2) schema.org JobPosting embebido en la propia página (mismo bloque que ya
//    usaba linkedin-detail-content.js, pero leído del HTML crudo).
async function detailFromJsonLd(link, signal) {
    const html = await fetchText(link, signal, { credentials: 'include' });

    for (const match of html.matchAll(/<script[^>]+type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi)) {
        let data;
        try {
            data = JSON.parse(match[1]);
        } catch (_) {
            continue;
        }
        const posting = [data, ...(Array.isArray(data['@graph']) ? data['@graph'] : [])]
            .find(d => d && d['@type'] === 'JobPosting');
        if (!posting) continue;

        const loc = Array.isArray(posting.jobLocation) ? posting.jobLocation[0] : posting.jobLocation;
        const addr = loc?.address;

        const detail = {
            titulo: posting.title || null,
            empresa: posting.hiringOrganization?.name || null,
            ubicacion: addr
                ? [addr.addressLocality, addr.addressRegion, addr.addressCountry]
                    .filter(Boolean).join(', ') || null
                : null,
            descripcion: htmlToText(posting.description) || null,
            via: 'jsonld'
        };
        if (isValidDetail(detail)) return detail;
    }
    return null;
}

// Espera a que venza un 429 previo antes de disparar otro fetch.
async function waitOutRateLimit(signal) {
    while (Date.now() < rateLimitedUntil) {
        if (signal?.aborted) return;
        await sleep(Math.min(1000, rateLimitedUntil - Date.now()));
    }
}

function noteRateLimit() {
    const now = Date.now();

    // Los 5 workers chocan con el 429 casi al mismo tiempo. Sin este guard,
    // cada uno duplicaba el backoff y en dos segundos estabamos en el techo de
    // 60 s: la extraccion parecia congelada. Solo escala el primero de la
    // oleada; los demas se cuelgan de la pausa que ya esta en curso.
    if (now < rateLimitedUntil) return;

    // Jitter para que al vencer la pausa no salgan los 5 disparados a la vez.
    const jitter = Math.random() * 500;
    rateLimitedUntil = now + rateLimitBackoffMs + jitter;
    rateLimitBackoffMs = Math.min(rateLimitBackoffMs * 2, RATE_LIMIT_MAX_MS);

    const segundos = Math.round((rateLimitedUntil - now) / 1000);
    console.warn(`[JobTracker] 429 de LinkedIn — pausa de ${segundos} s`);
    // Sin esto la barra se queda quieta y parece que se colgo.
    safeBroadcast({ type: 'RATE_LIMIT_PAUSE', seconds: segundos });
}

async function fetchLinkedinDetailFast(link, signal) {
    const jobId = jobIdFromLink(link);

    // ORDEN IMPORTANTE: primero la pagina real con la sesion del usuario.
    // El endpoint de invitado va despues y solo como respaldo.
    const attempts = [{ name: 'jsonld', run: () => detailFromJsonLd(link, signal) }];
    if (jobId) attempts.push({ name: 'guest', run: () => detailFromGuestEndpoint(jobId, signal) });

    for (const attempt of attempts) {
        if (pathDisabled[attempt.name]) continue;

        for (let intento = 0; intento < RATE_LIMIT_RETRIES; intento++) {
            await waitOutRateLimit(signal);
            if (signal?.aborted) return null;

            try {
                const detail = await attempt.run();
                if (detail) {
                    pathFailures[attempt.name] = 0;
                    rateLimitBackoffMs = RATE_LIMIT_BASE_MS;
                    return detail;
                }
                break; // respondio pero sin datos usables -> probar la via siguiente
            } catch (err) {
                if (signal?.aborted) return null;
                if (err.rateLimited) {
                    // Reintentar LA MISMA via tras el backoff. Antes esto caia
                    // directo a abrir pestanas, que bajo rate-limit es justo lo
                    // peor que se puede hacer.
                    noteRateLimit();
                    continue;
                }
                break; // error duro (404, red) -> probar la via siguiente
            }
        }

        pathFailures[attempt.name]++;
        if (pathFailures[attempt.name] >= PATH_FAILURES_BEFORE_DISABLE) {
            pathDisabled[attempt.name] = true;
            console.warn(`[JobTracker] Via "${attempt.name}" desactivada tras ${PATH_FAILURES_BEFORE_DISABLE} fallos seguidos.`);
        }
    }

    return null;
}

// ---------------------------------------------------------------------------
// Ruta lenta: pestaña de fondo (fallback)
// ---------------------------------------------------------------------------

// Limita cuántas pestañas de fondo hay abiertas a la vez, independiente de
// cuántos workers haya: los workers son 8 porque la vía rápida es barata, pero
// las pestañas siguen topadas en 4.
function createSemaphore(max) {
    let inUse = 0;
    const waiting = [];
    return {
        async acquire() {
            if (inUse < max) { inUse++; return; }
            await new Promise(resolve => waiting.push(resolve));
            inUse++;
        },
        release() {
            inUse--;
            waiting.shift()?.();
        }
    };
}

const tabSemaphore = createSemaphore(LINKEDIN_TAB_CONCURRENCY);

// Abre `url` en una pestaña de fondo, inyecta el content script de detalle
// indicado, le pide la extracción con `messageType` y cierra la pestaña.
// Se resuelve siempre (nunca rechaza) — los errores viajan como { error }
// para no cortar el resto de la cola. Compartido por los pipelines de
// Get on Board y LinkedIn Empleos.
function extractDetailInTab(url, scriptFile, messageType, options = {}) {
    return new Promise((resolve) => {

        let settled = false;
        let extracting = false;
        let tabId = null;
        let onAbort = null;

        const finish = (result) => {
            if (settled) return;
            settled = true;

            clearTimeout(timeoutHandle);
            chrome.tabs.onUpdated.removeListener(onUpdated);
            if (options.signal && onAbort) {
                options.signal.removeEventListener('abort', onAbort);
            }

            if (tabId !== null) {
                chrome.tabs.remove(tabId, () => { void chrome.runtime.lastError; });
            }

            resolve(result);
        };

        const timeoutHandle = setTimeout(() => {
            finish({ error: 'Timeout cargando la pestaña de detalle' });
        }, TAB_TIMEOUT_MS);

        onAbort = () => finish({ cancelled: true });
        if (options.signal?.aborted) {
            onAbort();
            return;
        }
        options.signal?.addEventListener('abort', onAbort, { once: true });

        function injectAndExtract() {
            if (settled || extracting || tabId === null) return;
            extracting = true;

            chrome.scripting.executeScript({
                target: { tabId },
                files: [scriptFile]
            }).then(() => {
                chrome.tabs.sendMessage(tabId, { type: messageType }, (result) => {
                    if (chrome.runtime.lastError || !result) {
                        finish({ error: chrome.runtime.lastError?.message || 'Sin respuesta de la pestaña' });
                        return;
                    }
                    finish(result);
                });
            }).catch(err => finish({ error: err.message }));
        }

        function onUpdated(updatedTabId, changeInfo) {
            if (updatedTabId !== tabId || changeInfo.status !== 'complete') return;
            injectAndExtract();
        }

        chrome.tabs.create({ url, active: false }, (tab) => {
            if (chrome.runtime.lastError || !tab) {
                finish({ error: chrome.runtime.lastError?.message || 'No se pudo abrir la pestaña' });
                return;
            }
            if (settled || options.signal?.aborted) {
                chrome.tabs.remove(tab.id, () => { void chrome.runtime.lastError; });
                return;
            }
            tabId = tab.id;
            chrome.tabs.onUpdated.addListener(onUpdated);
            chrome.tabs.update(tabId, { autoDiscardable: false }, () => {
                void chrome.runtime.lastError;
            });

            // Una pestaña servida desde caché puede llegar a "complete" antes
            // de que alcancemos a registrar onUpdated. Consultar su estado evita
            // esperar 35 s hasta el timeout en ese caso.
            chrome.tabs.get(tabId, (currentTab) => {
                if (chrome.runtime.lastError || !currentTab) return;
                if (currentTab.status === 'complete') injectAndExtract();
            });
        });
    });
}

async function extractLinkedinDetailInTab(link, signal) {
    await tabSemaphore.acquire();
    try {
        if (signal.aborted) return { cancelled: true };
        return await extractDetailInTab(
            link,
            'linkedin-detail-content.js',
            'EXTRACT_LINKEDIN_DETAIL',
            { signal }
        );
    } finally {
        tabSemaphore.release();
    }
}

function extractGetonbrdDetail(url) {
    return extractDetailInTab(url, 'getonbrd-detail-content.js', 'EXTRACT_GETONBRD_DETAIL');
}

// ---------------------------------------------------------------------------
// Cierre de corrida
// ---------------------------------------------------------------------------

// Único punto donde se guarda el parcial y se limpia. Lo llaman tanto el
// pipeline (cuando el abort lo alcanza) como stopLinkedinRun (cuando no hay
// pipeline vivo: fase de recolección, o service worker reciclado).
async function finalizeStoppedRun(filename) {
    const state = (await chrome.storage.local.get(LINKEDIN_RUN_STATE_KEY))[LINKEDIN_RUN_STATE_KEY];
    const sourceTabId = state?.sourceTabId;
    const baseName = filename || state?.filename || 'linkedin_empleos.json';
    const partialFilename = baseName.replace(/\.json$/i, '_parcial.json');

    const ofertas = await readStoredResults();

    let saved = null;
    let saveError = null;
    if (ofertas.length > 0) {
        const result = await downloadJson(ofertas, partialFilename);
        if (result.ok) saved = partialFilename;
        else saveError = result.error;
    }

    await chrome.storage.local.remove([LINKEDIN_RESULTS_KEY, LINKEDIN_QUEUE_KEY]);
    // Se deja el estado en 'done' en vez de borrarlo: si el popup estaba
    // cerrado cuando terminó el guardado, al reabrirlo igual ve el resultado.
    // Lo limpia el botón "Extraer de nuevo" (CLEAR_LINKEDIN_RUN_STATE).
    await replaceLinkedinRunState({
        status: saveError ? 'error' : 'done',
        stopped: true,
        total: ofertas.length,
        filename: saved,
        error: saveError,
        sourceTabId
    });
    restoreSourceTabDiscardable(sourceTabId);

    safeBroadcast({
        type: 'LINKEDIN_JOBS_STOPPED',
        total: ofertas.length,
        filename: saved,
        error: saveError
    });
}

// Pipeline de LinkedIn Empleos: recibe los links recolectados por content.js.
// Cada vacante intenta primero la vía rápida por fetch y solo cae a pestaña de
// fondo si esa falla. Vive acá y no en el popup porque tarda minutos y debe
// sobrevivir a que el popup se cierre.
// progressBase permite retomar: al reanudar, `jobs` son solo las vacantes que
// faltan, pero el contador debe seguir desde donde quedo y sobre el total real.
async function runLinkedinJobsPipeline(jobs, filename, signal, progressBase = {}) {

    const failures = [];
    let completed = progressBase.done || 0;
    let savedCount = progressBase.saved || 0;
    let pendingFlush = [];

    let pendingProcessed = [];

    // Un solo punto de sincronizacion: guarda las ofertas nuevas Y borra de la
    // cola los links ya intentados. Si el SW muere entre dos flush, se repiten
    // como mucho RESULTS_FLUSH_EVERY vacantes, nunca las 400.
    const flush = () => {
        const batch = pendingFlush;
        const done = pendingProcessed;
        pendingFlush = [];
        pendingProcessed = [];
        if (batch.length) appendStoredResults(batch);
        return pruneQueue(done);
    };

    // Un único orden global (los jobs ya vienen ordenados por página desde
    // content.js). Se elimina la barrera por página: antes una vacante lenta
    // dejaba ociosos al resto de los workers hasta terminar la página.
    const queue = [...jobs];
    const total = progressBase.total || jobs.length;

    async function worker() {
        while (queue.length > 0 && !signal.aborted) {
            const job = queue.shift();

            let detail = await fetchLinkedinDetailFast(job.link, signal);
            let usedTab = false;

            if (!detail && !signal.aborted) {
                usedTab = true;
                detail = await extractLinkedinDetailInTab(job.link, signal);
            }

            if (detail?.cancelled) detail = null;

            if (isValidDetail(detail)) {
                const oferta = {
                    titulo: detail.titulo,
                    empresa: detail.empresa,
                    ubicacion: detail.ubicacion,
                    descripcion: detail.descripcion,
                    link: job.link,
                    pagina: job.page || 1,
                    // Diagnostico: por que via salio esta oferta.
                    //   guest  = endpoint publico (fetch, sin pestana)
                    //   jsonld = schema.org del HTML crudo (fetch, sin pestana)
                    //   tab    = fallback lento, pestana de fondo + DOM
                    // Si las descripciones de una via salen sistematicamente
                    // mas cortas que las de 'tab', esa via esta truncando.
                    via: detail.via || 'tab',
                    descripcion_chars: detail.descripcion.length,
                    extraido_en: new Date().toISOString()
                };
                pendingFlush.push(oferta);
                savedCount++;
            } else if (detail?.error) {
                failures.push({ link: job.link, error: detail.error });
                console.warn('[JobTracker] Error en detalle LinkedIn:', job.link, detail.error);
            }

            // Procesado = intentado, con exito o no. Un link que fallo duro no
            // debe reintentarse eternamente al reanudar.
            pendingProcessed.push(job.link);
            // Persistir por lotes: si el SW muere o el usuario detiene, lo
            // extraido hasta aca ya esta en disco.
            if (pendingProcessed.length >= RESULTS_FLUSH_EVERY) flush();

            // Se cuenta incluso si el abort llegó justo ahora: el resultado ya
            // está guardado, tirarlo era exactamente el bug de "detener no
            // guarda nada".
            completed++;
            safeBroadcast({
                type: 'PROGRESS',
                current: completed,
                total,
                page: job.page || 1,
                saved: savedCount
            });
            updateLinkedinRunState({
                status: signal.aborted ? 'stopping' : 'running',
                phase: 'details',
                page: job.page || 1,
                current: completed,
                saved: savedCount,
                total
            });

            if (signal.aborted) break;
            // La pausa anti-429 solo aplica a la ruta de pestaña; la vía rápida
            // ya va serializada por su propio backoff.
            if (usedTab && queue.length > 0) await sleep(randomLinkedinDelay());
        }
    }

    await Promise.all(
        Array.from({ length: Math.min(LINKEDIN_FETCH_CONCURRENCY, queue.length) }, () => worker())
    );

    await flush();

    if (signal.aborted) {
        await finalizeStoppedRun(filename);
        return;
    }

    const ofertas = await readStoredResults();

    if (ofertas.length === 0) {
        const firstError = failures[0]?.error || 'LinkedIn no devolvió descripciones válidas';
        const error = `No se pudo extraer ninguna vacante. Primer error: ${firstError}`;
        safeBroadcast({ type: 'LINKEDIN_JOBS_ERROR', error });
        await updateLinkedinRunState({ status: 'error', error });
        const state = await chrome.storage.local.get(LINKEDIN_RUN_STATE_KEY);
        restoreSourceTabDiscardable(state[LINKEDIN_RUN_STATE_KEY]?.sourceTabId);
        return;
    }

    const download = await downloadJson(ofertas, filename);

    const state = await chrome.storage.local.get(LINKEDIN_RUN_STATE_KEY);
    const sourceTabId = state[LINKEDIN_RUN_STATE_KEY]?.sourceTabId;
    await chrome.storage.local.remove([LINKEDIN_RESULTS_KEY, LINKEDIN_QUEUE_KEY]);
    await replaceLinkedinRunState({
        status: download.ok ? 'done' : 'error',
        total: ofertas.length,
        filename,
        error: download.ok ? null : download.error,
        sourceTabId
    });
    restoreSourceTabDiscardable(sourceTabId);

    safeBroadcast({
        type: 'LINKEDIN_JOBS_DONE',
        total: ofertas.length,
        failed: failures.length,
        filename,
        error: download.ok ? null : download.error
    });
}

// ---------------------------------------------------------------------------
// Keepalive del service worker
// ---------------------------------------------------------------------------
// Chrome mata un service worker MV3 tras ~30 s sin eventos. Un setTimeout NO
// cuenta como evento: mientras los workers esperaban un backoff de 60 s, o un
// fetch lento, el SW se moria y el pipeline desaparecia en silencio — el popup
// se quedaba congelado en "30 / 420" para siempre.
// Llamar cualquier API de chrome.* reinicia ese contador de inactividad, asi
// que un ping cada 20 s mantiene vivo el worker mientras haya corrida.
let keepAliveTimer = null;

function startKeepAlive() {
    chrome.alarms.create(RESUME_ALARM, { periodInMinutes: 1 });
    if (keepAliveTimer !== null) return;
    keepAliveTimer = setInterval(() => {
        chrome.runtime.getPlatformInfo(() => { void chrome.runtime.lastError; });
    }, 20000);
}

function stopKeepAlive() {
    chrome.alarms.clear(RESUME_ALARM, () => { void chrome.runtime.lastError; });
    if (keepAliveTimer === null) return;
    clearInterval(keepAliveTimer);
    keepAliveTimer = null;
}

function launchLinkedinJobsPipeline(jobs, filename, progressBase) {
    if (activeLinkedinRun) {
        return Promise.reject(new Error('Ya hay una extracción de LinkedIn activa.'));
    }

    const controller = new AbortController();
    const run = { controller, filename };
    activeLinkedinRun = run;

    startKeepAlive();

    return runLinkedinJobsPipeline(jobs, filename, controller.signal, progressBase)
        .finally(() => {
            stopKeepAlive();
            if (activeLinkedinRun === run) activeLinkedinRun = null;
        });
}

// ---------------------------------------------------------------------------
// Reanudacion de corridas huerfanas
// ---------------------------------------------------------------------------
// Si el service worker muere a mitad de la fase de detalle, el pipeline se va
// con el pero el estado y la cola quedan en disco. Esta funcion detecta ese
// caso y retoma EXACTAMENTE donde quedo: la cola ya no contiene los links
// procesados, asi que no se vuelve a descargar nada que ya este bajado.
const RESUME_ALARM = 'jobtrackerResume';
let resuming = false;

async function resumeOrphanedRun(motivo) {
    if (activeLinkedinRun || resuming) return false;
    resuming = true;
    try {
        const data = await chrome.storage.local.get(LINKEDIN_RUN_STATE_KEY);
        const state = data[LINKEDIN_RUN_STATE_KEY];

        // Solo se retoma una corrida que estaba extrayendo detalles. Las que
        // estaban recolectando dependen del content script de la pestana, que
        // sigue vivo por su cuenta y avisara con LINKEDIN_LIST_READY.
        if (!state || state.status !== 'running' || state.phase !== 'details') return false;

        const stored = await readStoredQueue();
        if (!stored?.pending?.length) return false;

        const yaGuardadas = (await readStoredResults()).length;
        const hechas = (stored.total || 0) - stored.pending.length;

        console.warn(
            `[JobTracker] Retomando corrida huerfana (${motivo}): ` +
            `faltan ${stored.pending.length} de ${stored.total}, ${yaGuardadas} ya guardadas.`
        );
        safeBroadcast({ type: 'LINKEDIN_JOBS_RESUMED', pending: stored.pending.length });

        launchLinkedinJobsPipeline(stored.pending, stored.filename, {
            done: hechas,
            saved: yaGuardadas,
            total: stored.total
        }).catch(err => console.error('[JobTracker] Falló la reanudación:', err));

        return true;
    } finally {
        resuming = false;
    }
}

// El SW solo revive con un evento. Una alarma periodica garantiza que alguien
// lo despierte para chequear si quedo una corrida a medias.
chrome.alarms.onAlarm.addListener(alarm => {
    if (alarm.name === RESUME_ALARM) resumeOrphanedRun('alarma');
});

// Ademas de la alarma: cada vez que el SW arranca por cualquier motivo
// (abrir el popup, un mensaje) se revisa igual.
resumeOrphanedRun('arranque del service worker')
    .catch(err => console.warn('[JobTracker] Chequeo de reanudación falló:', err));

async function stopLinkedinRun() {
    const data = await chrome.storage.local.get(LINKEDIN_RUN_STATE_KEY);
    const state = data[LINKEDIN_RUN_STATE_KEY];
    const sourceTabId = state?.sourceTabId;
    const runToStop = activeLinkedinRun;

    // Abort primero: evita que los workers sigan encolando contadores después
    // del estado "stopping". Los listeners de abort resuelven en microtareas,
    // así que esta escritura queda encolada antes de la finalización parcial.
    if (runToStop) runToStop.controller.abort();
    await updateLinkedinRunState({ status: 'stopping' });

    if (Number.isInteger(sourceTabId)) {
        chrome.tabs.sendMessage(sourceTabId, { type: 'CANCEL_LINKEDIN_COLLECTION' }, () => {
            void chrome.runtime.lastError;
        });
    }

    if (runToStop) {
        // El pipeline vivo hace el guardado al salir del bucle (finalizeStoppedRun).
        return { stopping: true };
    }

    // No hay pipeline en memoria: o seguimos en la fase de recolección, o el
    // service worker MV3 se recicló y perdió la referencia. En ambos casos hay
    // que guardar igual lo que esté persistido — antes se borraba todo acá y
    // ese era el motivo de que "Detener" no guardara nada.
    await finalizeStoppedRun(state?.filename);
    return { stopped: true };
}

async function runGetonbrdPipeline(jobs, filename) {

    const queue = jobs.map((job, index) => ({ job, index }));
    const ofertas = [];
    let completed = 0;

    async function worker() {
        while (queue.length > 0) {
            const { job } = queue.shift();

            const detail = await extractGetonbrdDetail(job.link);

            completed++;
            safeBroadcast({ type: 'PROGRESS', current: completed, total: jobs.length });

            if (detail && !detail.error && detail.postulable) {
                ofertas.push({
                    titulo: job.titulo,
                    empresa: detail.empresa || job.empresa,
                    ubicacion: job.ubicacion,
                    descripcion: detail.descripcion,
                    link: job.link,
                    extraido_en: new Date().toISOString()
                });
            } else if (detail?.error) {
                console.warn('[JobTracker] Error en detalle Get on Board:', job.link, detail.error);
            }
        }
    }

    const workers = Array.from(
        { length: Math.min(GETONBRD_CONCURRENCY, jobs.length) },
        () => worker()
    );

    await Promise.all(workers);

    await downloadJson(ofertas, filename);

    safeBroadcast({
        type: 'GETONBRD_DONE',
        total: ofertas.length,
        filename
    });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {

    if (message.type === 'INIT_LINKEDIN_RUN') {
        // Cada corrida arranca con el buffer de resultados vacío.
        pathFailures.jsonld = 0;
        pathFailures.guest = 0;
        pathDisabled.jsonld = false;
        pathDisabled.guest = false;
        rateLimitedUntil = 0;
        rateLimitBackoffMs = RATE_LIMIT_BASE_MS;

        resetStoredResults();
        chrome.storage.local.remove(LINKEDIN_QUEUE_KEY);
        replaceLinkedinRunState({
            status: 'running',
            phase: 'collecting',
            current: 0,
            total: 0,
            saved: 0,
            page: 1,
            filename: message.filename,
            runId: message.runId,
            sourceTabId: message.sourceTabId
        }).then(() => sendResponse({ ok: true }));

        if (Number.isInteger(message.sourceTabId)) {
            chrome.tabs.update(message.sourceTabId, { autoDiscardable: false }, () => {
                void chrome.runtime.lastError;
            });
        }
        return true;
    }

    if (message.type === 'PROGRESS_LIST' && sender.tab?.url?.includes('linkedin.com/jobs')) {
        updateLinkedinRunState({
            status: 'running',
            phase: 'collecting',
            current: message.current,
            label: message.label || 'empleos'
        });
        return false;
    }

    if (message.type === 'LINKEDIN_LIST_ERROR') {
        updateLinkedinRunState({ status: 'error', error: message.error });
        restoreSourceTabDiscardable(message.sourceTabId ?? sender.tab?.id);
        safeBroadcast({ type: 'LINKEDIN_JOBS_ERROR', error: message.error });
        sendResponse({ ok: true });
        return false;
    }

    if (message.type === 'LINKEDIN_LIST_READY') {
        (async () => {
            const data = await chrome.storage.local.get(LINKEDIN_RUN_STATE_KEY);
            const state = data[LINKEDIN_RUN_STATE_KEY];

            // Una lista terminada después de pulsar Detener pertenece a una
            // corrida cancelada y no debe volver a arrancar el pipeline.
            if (!state || state.runId !== message.runId || state.status === 'stopping') {
                sendResponse({ started: false, ignored: true });
                return;
            }

            await updateLinkedinRunState({
                status: 'running',
                phase: 'details',
                current: 0,
                saved: 0,
                total: message.jobs.length,
                filename: message.filename
            });

            await saveQueue(message.jobs, message.filename, message.runId);

            launchLinkedinJobsPipeline(message.jobs, message.filename)
                .catch(async err => {
                    console.error('[JobTracker] Pipeline LinkedIn falló:', err);
                    const error = `La extracción se detuvo: ${err.message}`;
                    safeBroadcast({ type: 'LINKEDIN_JOBS_ERROR', error });
                    await updateLinkedinRunState({ status: 'error', error });
                    const latest = await chrome.storage.local.get(LINKEDIN_RUN_STATE_KEY);
                    restoreSourceTabDiscardable(latest[LINKEDIN_RUN_STATE_KEY]?.sourceTabId);
                });

            sendResponse({ started: true });
        })().catch(err => sendResponse({ started: false, error: err.message }));
        return true;
    }

    if (message.type === 'CLEAR_LINKEDIN_RUN_STATE') {
        chrome.storage.local
            .remove([LINKEDIN_RUN_STATE_KEY, LINKEDIN_RESULTS_KEY])
            .then(() => sendResponse({ ok: true }));
        return true;
    }

    if (message.type === 'STOP_LINKEDIN_RUN') {
        stopLinkedinRun().then(sendResponse).catch(err => {
            sendResponse({ stopped: false, error: err.message });
        });
        return true;
    }

    if (message.type === 'DOWNLOAD_JSON') {
        downloadJson(message.data, message.filename).then(sendResponse);
        return true;
    }

    if (message.type === 'START_LINKEDIN_PIPELINE') {
        // Fire-and-forget, igual que el pipeline de Get on Board: puede tardar
        // minutos y debe seguir corriendo aunque se cierre el popup.
        resetStoredResults();
        saveQueue(message.jobs, message.filename, message.runId);
        updateLinkedinRunState({
            status: 'running',
            phase: 'details',
            current: 0,
            saved: 0,
            total: message.jobs.length,
            filename: message.filename
        });

        launchLinkedinJobsPipeline(message.jobs, message.filename)
            .catch(async err => {
                console.error('[JobTracker] Pipeline LinkedIn falló:', err);
                const error = `La extracción se detuvo: ${err.message}`;
                safeBroadcast({ type: 'LINKEDIN_JOBS_ERROR', error });
                await updateLinkedinRunState({ status: 'error', error });
                const state = await chrome.storage.local.get(LINKEDIN_RUN_STATE_KEY);
                restoreSourceTabDiscardable(state[LINKEDIN_RUN_STATE_KEY]?.sourceTabId);
            });

        sendResponse({ started: true });
        return false;
    }

    if (message.type === 'START_GETONBRD_PIPELINE') {
        // No se responde de forma síncrona: el pipeline puede tardar minutos
        // y debe seguir corriendo aunque se cierre el popup. El progreso y el
        // resultado final viajan por separado vía chrome.runtime.sendMessage.
        runGetonbrdPipeline(message.jobs, message.filename)
            .catch(err => console.error('[JobTracker] Pipeline Get on Board falló:', err));

        sendResponse({ started: true });
        return false;
    }
});
