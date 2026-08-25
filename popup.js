/**
 * popup.js — Controla la UI del popup y orquesta la extracción.
 */

// --- Helpers de vista ---
function show(id) {
    document.querySelectorAll('main > div').forEach(el => el.classList.add('hidden'));
    document.getElementById(id).classList.remove('hidden');
}

function setProgress(current, total, saved) {
    const pct = total > 0 ? (current / total) * 100 : 0;
    document.getElementById('progress-fill').style.width = `${pct}%`;
    // El contador de "guardadas" es lo que se llevaría el botón Detener.
    const suffix = Number.isInteger(saved) ? ` · ${saved} guardadas` : '';
    document.getElementById('progress-text').textContent = `${current} / ${total}${suffix}`;
}

function setStatusLabel(text) {
    document.querySelector('#view-progress .status-label').firstChild.textContent = text;
}

// Una vez pulsado Detener, el botón queda en "Deteniendo..." hasta que llegue
// el resultado. Los PROGRESS de las vacantes que aún estaban en vuelo siguen
// llegando después, y sin este flag volverían a habilitarlo.
let stopRequested = false;

function setStopButtonVisible(visible) {
    const button = document.getElementById('btn-stop');
    button.classList.toggle('hidden', !visible);
    if (visible && !stopRequested) {
        button.disabled = false;
        button.textContent = 'Detener y guardar lo extraído';
    }
}

function markStopRequested() {
    stopRequested = true;
    const button = document.getElementById('btn-stop');
    button.classList.remove('hidden');
    button.disabled = true;
    button.textContent = 'Deteniendo...';
    setStatusLabel('Guardando resultado parcial');
}

function generateFilename(prefix) {
    const now = new Date();
    const pad = n => String(n).padStart(2, '0');
    const ts = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    return `${prefix}_${ts}.json`;
}

function showResult(total, filename, label = 'ofertas extraídas', buttonText = 'Extraer de nuevo') {
    document.getElementById('result-number').textContent = total;
    document.getElementById('result-label').textContent = label;
    document.getElementById('result-filename').textContent = filename;
    // Tras detener, el archivo ya está guardado: el botón vuelve al inicio en
    // vez de invitar a re-extraer lo mismo.
    document.getElementById('btn-again').textContent = buttonText;
    show('view-result');
}

function showError(text) {
    show('view-error');
    document.getElementById('error-text').textContent = text;
}

const LINKEDIN_RUN_STATE_KEY = 'linkedinJobsRun';
const LINKEDIN_RUN_STATE_TTL_MS = 6 * 60 * 60 * 1000;

async function restoreLinkedinRunState() {
    const data = await chrome.storage.local.get(LINKEDIN_RUN_STATE_KEY);
    const state = data[LINKEDIN_RUN_STATE_KEY];
    if (!state) return;

    if (!state.updatedAt || Date.now() - state.updatedAt > LINKEDIN_RUN_STATE_TTL_MS) {
        await chrome.storage.local.remove(LINKEDIN_RUN_STATE_KEY);
        return;
    }

    if (state.status === 'done') {
        // state.stopped === true → la corrida terminó por "Detener y guardar".
        showResult(
            state.total || 0,
            state.filename || 'Archivo descargado',
            state.stopped ? 'ofertas guardadas al detener' : 'ofertas extraídas',
            state.stopped ? 'Volver al inicio' : 'Extraer de nuevo'
        );
        return;
    }

    if (state.status === 'error') {
        showError(state.error || 'La extracción de LinkedIn falló.');
        return;
    }

    if (state.status === 'running') {
        show('view-progress');
        document.getElementById('progress-note').classList.remove('hidden');

        if (state.phase === 'details') {
            // Solo en fase de detalle hay algo extraído que guardar.
            setStopButtonVisible(true);
            setStatusLabel(state.page ? `Extrayendo página ${state.page}` : 'Extrayendo detalles');
            setProgress(state.current || 0, state.total || 0, state.saved);
        } else {
            setStopButtonVisible(false);
            setStatusLabel('Recolectando vacantes');
            document.getElementById('progress-text').textContent =
                `${state.current || 0} ${state.label || 'empleos'} encontrados`;
        }
    }

    if (state.status === 'stopping') {
        show('view-progress');
        markStopRequested();
    }
}

async function clearLinkedinRunState() {
    await chrome.runtime.sendMessage({ type: 'CLEAR_LINKEDIN_RUN_STATE' });
}

// --- Config LinkedIn: qué script inyectar, qué mensaje enviar y en qué URL debe estar la pestaña ---
const LINKEDIN_MODES = {
    jobs: {
        file: 'content.js',
        messageType: 'START_EXTRACTION',
        filePrefix: 'linkedin_empleos',
        urlCheck: url => url.includes('linkedin.com/jobs'),
        urlHint: 'Abre LinkedIn Jobs primero (linkedin.com/jobs/search)'
    },
    posts: {
        file: 'posts-content.js',
        messageType: 'START_EXTRACTION_POSTS',
        filePrefix: 'linkedin_publicaciones',
        urlCheck: url => url.includes('linkedin.com/search/results/content'),
        urlHint: 'Abre LinkedIn y buscá con el filtro "Publicaciones" primero (linkedin.com/search/results/content/...)'
    },
    feed: {
        file: 'linkedin-feed-content.js',
        messageType: 'START_EXTRACTION_FEED',
        urlCheck: url => url.includes('linkedin.com/feed'),
        urlHint: 'Abre el feed principal de LinkedIn primero (linkedin.com/feed)'
    }
};

// --- Mensajes desde content scripts / background ---
chrome.runtime.onMessage.addListener((message) => {

    // PROGRESS_PAGE / PROGRESS llegan solo en la fase de detalle: es el primer
    // momento en que existe algo extraído, y por tanto el único en que tiene
    // sentido ofrecer "Detener y guardar".
    if (message.type === 'PROGRESS_PAGE') {
        document.getElementById('progress-note').classList.remove('hidden');
        setStopButtonVisible(true);
        setStatusLabel(`Extrayendo página ${message.page}`);
        setProgress(message.current, message.total);
    }

    if (message.type === 'PROGRESS') {
        document.getElementById('progress-note').classList.remove('hidden');
        setStopButtonVisible(true);
        setStatusLabel(message.page ? `Extrayendo página ${message.page}` : 'Extrayendo detalles');
        setProgress(message.current, message.total, message.saved);
    }

    // Fase de recolección: todavía no hay ninguna oferta extraída, así que el
    // botón se mantiene oculto (detener acá solo podía guardar un archivo vacío).
    if (message.type === 'PROGRESS_LIST') {
        setStopButtonVisible(false);
        setStatusLabel('Cargando lista');
        document.getElementById('progress-text').textContent =
            `${message.current} ${message.label || 'elementos'} encontrados`;
    }

    // LinkedIn devolvio 429 y el background esta esperando el backoff. Sin
    // este aviso la barra se queda quieta y parece que la extraccion murio.
    // El service worker murio y la corrida se retomo sola desde la cola en disco.
    if (message.type === 'LINKEDIN_JOBS_RESUMED') {
        show('view-progress');
        setStopButtonVisible(true);
        document.getElementById('progress-note').classList.remove('hidden');
        setStatusLabel(`Reanudando — faltan ${message.pending}`);
    }

    if (message.type === 'RATE_LIMIT_PAUSE') {
        setStatusLabel(`LinkedIn pidio pausa — reintentando en ${message.seconds}s`);
    }

    if (message.type === 'GETONBRD_DONE') {
        showResult(message.total, message.filename);
    }

    if (message.type === 'LINKEDIN_JOBS_DONE') {
        stopRequested = false;
        setStopButtonVisible(false);
        if (message.error) {
            showError(`Se extrajeron ${message.total} ofertas pero falló la descarga: ${message.error}`);
        } else {
            showResult(message.total, message.filename);
        }
    }

    if (message.type === 'LINKEDIN_JOBS_ERROR') {
        showError(message.error);
    }

    // Antes esto volvía al menú sin decir nada: aunque el parcial se hubiera
    // descargado, parecía que "Detener y guardar" no guardaba nada.
    if (message.type === 'LINKEDIN_JOBS_STOPPED') {
        stopRequested = false;
        setStopButtonVisible(false);
        if (message.error) {
            showError(`Detenido con ${message.total} ofertas, pero falló la descarga: ${message.error}`);
        } else if (message.total > 0) {
            showResult(message.total, message.filename, 'ofertas guardadas al detener', 'Volver al inicio');
        } else {
            showError('Se detuvo antes de completar ninguna oferta, así que no había nada que guardar.');
        }
    }

    if (message.type === 'FEED_DONE') {
        showResult(message.total, message.filename, 'publicaciones extraídas');
    }

    if (message.type === 'FEED_ERROR') {
        showError(message.error);
    }
});

// --- LinkedIn Empleos: lista (en la pestaña activa) + detalle (pestañas de
// fondo en background.js), mismo patrón fire-and-forget que Get on Board.
// content.js ya no clickea el panel SPA (frágil ante los layouts A/B de
// LinkedIn): solo junta los links y background.js abre cada /jobs/view/. ---
async function startLinkedinJobsExtraction() {
    stopRequested = false;
    show('view-progress');
    setStatusLabel('Recolectando links');
    document.getElementById('progress-note').classList.add('hidden');
    setProgress(0, 0);
    // Oculto durante la recolección: aparece solo cuando empieza la fase de
    // detalle (primer PROGRESS/PROGRESS_PAGE), que es cuando ya hay ofertas
    // extraídas que guardar.
    setStopButtonVisible(false);

    const { file, messageType, filePrefix, urlCheck, urlHint } = LINKEDIN_MODES.jobs;

    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

    if (!urlCheck(tab.url)) {
        showError(urlHint);
        return;
    }

    const filename = generateFilename(filePrefix);
    const runId = crypto.randomUUID();
    await chrome.runtime.sendMessage({
        type: 'INIT_LINKEDIN_RUN',
        filename,
        runId,
        sourceTabId: tab.id
    });

    await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: [file]
    }).catch(() => { }); // Ya inyectado → ignora error

    chrome.tabs.sendMessage(tab.id, { type: messageType, filename, runId }, (startResult) => {
        if (chrome.runtime.lastError || !startResult) {
            const error = 'No se pudo comunicar con la página. Recarga LinkedIn e intenta de nuevo.';
            chrome.runtime.sendMessage({
                type: 'LINKEDIN_LIST_ERROR',
                error,
                sourceTabId: tab.id
            });
            showError(error);
            return;
        }

        if (startResult.error) {
            chrome.runtime.sendMessage({
                type: 'LINKEDIN_LIST_ERROR',
                error: startResult.error,
                sourceTabId: tab.id
            });
            showError(startResult.error);
            return;
        }
    });
}

// --- LinkedIn: extracción de Publicaciones (espera la respuesta, dura poco) ---
async function startLinkedinExtraction(mode) {
    show('view-progress');
    setStatusLabel('Extrayendo');
    document.getElementById('progress-note').classList.add('hidden');
    setProgress(0, 0);
    setStopButtonVisible(false);

    const { file, messageType, filePrefix, urlCheck, urlHint } = LINKEDIN_MODES[mode];

    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

    if (!urlCheck(tab.url)) {
        showError(urlHint);
        return;
    }

    // Asegura que el content script correcto está inyectado
    await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: [file]
    }).catch(() => { }); // Ya inyectado → ignora error

    chrome.tabs.sendMessage(tab.id, { type: messageType }, (result) => {
        if (chrome.runtime.lastError || !result) {
            showError('No se pudo comunicar con la página. Recarga LinkedIn e intenta de nuevo.');
            return;
        }

        if (result.error) {
            showError(result.error);
            return;
        }

        const filename = generateFilename(filePrefix);
        chrome.runtime.sendMessage({
            type: 'DOWNLOAD_JSON',
            data: result.ofertas,
            filename
        });

        showResult(result.total, filename);
    });
}

// --- LinkedIn: Feed (fire-and-forget, dura ~1 min — no puede depender de que
// el popup siga abierto). El resultado llega después vía FEED_DONE/FEED_ERROR. ---
async function startLinkedinFeedExtraction() {
    show('view-progress');
    setStatusLabel('Escaneando feed');
    document.getElementById('progress-note').classList.remove('hidden');
    setProgress(0, 0);
    document.getElementById('progress-text').textContent = '0 publicaciones encontradas';
    setStopButtonVisible(false);

    const { file, messageType, urlCheck, urlHint } = LINKEDIN_MODES.feed;

    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

    if (!urlCheck(tab.url)) {
        showError(urlHint);
        return;
    }

    await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: [file]
    }).catch(() => { });

    // Sin callback de respuesta: el content script avisa el resultado por su cuenta.
    chrome.tabs.sendMessage(tab.id, { type: messageType });
}

// --- Get on Board: lista (en la pestaña activa) + detalle (pestañas de fondo en background.js) ---
async function startGetonbrdExtraction() {
    show('view-progress');
    setStatusLabel('Cargando lista');
    document.getElementById('progress-note').classList.add('hidden');
    setProgress(0, 0);
    setStopButtonVisible(false);

    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

    if (!tab.url.includes('getonbrd.com')) {
        showError('Abre la lista de empleos de Get on Board primero (getonbrd.com/myjobs o una búsqueda)');
        return;
    }

    await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ['getonbrd-list-content.js']
    }).catch(() => { });

    chrome.tabs.sendMessage(tab.id, { type: 'START_EXTRACTION_GETONBRD_LIST' }, (listResult) => {
        if (chrome.runtime.lastError || !listResult) {
            showError('No se pudo comunicar con la página. Recarga Get on Board e intenta de nuevo.');
            return;
        }

        if (listResult.error) {
            showError(listResult.error);
            return;
        }

        setStatusLabel('Extrayendo detalles');
        setProgress(0, listResult.total);

        const filename = generateFilename('getonbrd_empleos');

        // El pipeline sigue corriendo en background.js aunque se cierre este popup.
        chrome.runtime.sendMessage({
            type: 'START_GETONBRD_PIPELINE',
            jobs: listResult.jobs,
            filename
        });
    });
}

// --- Event listeners ---
document.getElementById('btn-portal-linkedin').addEventListener('click', () => show('view-idle'));
document.getElementById('btn-portal-getonbrd').addEventListener('click', startGetonbrdExtraction);
document.getElementById('btn-back-jobs').addEventListener('click', () => show('view-portal'));

document.getElementById('btn-extract-jobs').addEventListener('click', startLinkedinJobsExtraction);
document.getElementById('btn-extract-posts').addEventListener('click', () => startLinkedinExtraction('posts'));
document.getElementById('btn-extract-feed').addEventListener('click', startLinkedinFeedExtraction);

document.getElementById('btn-stop').addEventListener('click', async (event) => {
    const button = event.currentTarget;
    markStopRequested();

    try {
        await chrome.runtime.sendMessage({ type: 'STOP_LINKEDIN_RUN' });
    } catch (err) {
        stopRequested = false;
        button.disabled = false;
        button.textContent = 'Reintentar detener';
        console.error('[JobTracker] No se pudo detener:', err);
    }
});

// Vuelve al estado inicial y deja el popup listo para otra corrida.
async function resetToStart() {
    stopRequested = false;
    setStopButtonVisible(false);
    await clearLinkedinRunState();
    show('view-portal');
}

document.getElementById('btn-again').addEventListener('click', resetToStart);
document.getElementById('btn-retry').addEventListener('click', resetToStart);

// Limpia la memoria de dedup entre corridas (posts + feed). Sin esto, solo se
// vacía sola por el TTL de 14 días. Útil para volver a capturar todo desde cero.
document.getElementById('btn-clear-dedupe').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const prev = btn.textContent;

    try {
        await chrome.storage.local.remove(['seenPosts', 'seenFeed']);
        btn.textContent = '✓ Memoria limpiada';
    } catch (err) {
        btn.textContent = 'No se pudo limpiar';
    }

    btn.disabled = true;
    setTimeout(() => {
        btn.textContent = prev;
        btn.disabled = false;
    }, 1600);
});

// Un popup de Chrome se destruye al perder el foco. Al abrir uno nuevo,
// reconstruye la vista usando el estado persistido por background.js.
restoreLinkedinRunState().catch(err => {
    console.warn('[JobTracker] No se pudo restaurar el progreso:', err);
});
