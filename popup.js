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

function generateFilename(prefix) {
    const now = new Date();
    const pad = n => String(n).padStart(2, '0');
    const ts = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    return `${prefix}_${ts}.json`;
}

// --- Config por modo: qué script inyectar, qué mensaje enviar y en qué URL debe estar la pestaña ---
const MODES = {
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

// --- Escucha progreso desde el content script ---
chrome.runtime.onMessage.addListener((message) => {
    if (message.type === 'PROGRESS') {
        setProgress(message.current, message.total);
    }
});

// --- Extracción principal ---
async function startExtraction(mode) {
    show('view-progress');
    setProgress(0, 0);

    const { file, messageType, filePrefix, urlCheck, urlHint } = MODES[mode];

    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

    if (!urlCheck(tab.url)) {
        show('view-error');
        document.getElementById('error-text').textContent = urlHint;
        return;
    }

    // Asegura que el content script correcto está inyectado
    await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: [file]
    }).catch(() => { }); // Ya inyectado → ignora error

    // Envía mensaje al content script
    chrome.tabs.sendMessage(tab.id, { type: messageType }, (result) => {
        if (chrome.runtime.lastError || !result) {
            show('view-error');
            document.getElementById('error-text').textContent =
                'No se pudo comunicar con la página. Recarga LinkedIn e intenta de nuevo.';
            return;
        }

        if (result.error) {
            show('view-error');
            document.getElementById('error-text').textContent = result.error;
            return;
        }

        // Éxito — descarga el JSON
        const filename = generateFilename(filePrefix);
        chrome.runtime.sendMessage({
            type: 'DOWNLOAD_JSON',
            data: result.ofertas,
            filename
        });

        document.getElementById('result-number').textContent = result.total;
        document.getElementById('result-filename').textContent = filename;
        show('view-result');
    });
}

// --- Event listeners ---
document.getElementById('btn-extract-jobs').addEventListener('click', () => startExtraction('jobs'));
document.getElementById('btn-extract-posts').addEventListener('click', () => startExtraction('posts'));
document.getElementById('btn-again').addEventListener('click', () => show('view-idle'));
document.getElementById('btn-retry').addEventListener('click', () => show('view-idle'));