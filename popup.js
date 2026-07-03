/**
 * popup.js — Controla la UI del popup y orquesta la extracción.
 */

// --- Helpers de vista ---
function show(id) {
    document.querySelectorAll('main > div').forEach(el => el.classList.add('hidden'));
    document.getElementById(id).classList.remove('hidden');
}

function setProgress(current, total) {
    const pct = total > 0 ? (current / total) * 100 : 0;
    document.getElementById('progress-fill').style.width = `${pct}%`;
    document.getElementById('progress-text').textContent = `${current} / ${total}`;
}

function setStatusLabel(text) {
    document.querySelector('#view-progress .status-label').firstChild.textContent = text;
}

function generateFilename(prefix) {
    const now = new Date();
    const pad = n => String(n).padStart(2, '0');
    const ts = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    return `${prefix}_${ts}.json`;
}

function showResult(total, filename) {
    document.getElementById('result-number').textContent = total;
    document.getElementById('result-filename').textContent = filename;
    show('view-result');
}

function showError(text) {
    show('view-error');
    document.getElementById('error-text').textContent = text;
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
    }
};

// --- Mensajes desde content scripts / background ---
chrome.runtime.onMessage.addListener((message) => {

    if (message.type === 'PROGRESS') {
        document.getElementById('progress-note').classList.remove('hidden');
        setStatusLabel('Extrayendo detalles');
        setProgress(message.current, message.total);
    }

    if (message.type === 'PROGRESS_LIST') {
        setStatusLabel('Cargando lista');
        document.getElementById('progress-text').textContent = `${message.current} tarjetas encontradas`;
    }

    if (message.type === 'GETONBRD_DONE') {
        showResult(message.total, message.filename);
    }
});

// --- LinkedIn: extracción de Empleos / Publicaciones ---
async function startLinkedinExtraction(mode) {
    show('view-progress');
    setStatusLabel('Extrayendo');
    document.getElementById('progress-note').classList.add('hidden');
    setProgress(0, 0);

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

// --- Get on Board: lista (en la pestaña activa) + detalle (pestañas de fondo en background.js) ---
async function startGetonbrdExtraction() {
    show('view-progress');
    setStatusLabel('Cargando lista');
    document.getElementById('progress-note').classList.add('hidden');
    setProgress(0, 0);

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

document.getElementById('btn-extract-jobs').addEventListener('click', () => startLinkedinExtraction('jobs'));
document.getElementById('btn-extract-posts').addEventListener('click', () => startLinkedinExtraction('posts'));

document.getElementById('btn-again').addEventListener('click', () => show('view-portal'));
document.getElementById('btn-retry').addEventListener('click', () => show('view-portal'));
