const GETONBRD_CONCURRENCY = 4;
const GETONBRD_TAB_TIMEOUT_MS = 20000;

function downloadJson(data, filename) {
    return new Promise((resolve) => {
        const json = JSON.stringify(data, null, 2);
        const dataUrl = 'data:application/json;charset=utf-8,' + encodeURIComponent(json);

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
                resolve({ ok: true, downloadId });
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

// Abre `url` en una pestaña de fondo, inyecta el content script de detalle,
// extrae la info y cierra la pestaña. Se resuelve siempre (nunca rechaza) —
// los errores viajan como { error } para no cortar el resto de la cola.
function extractGetonbrdDetail(url) {
    return new Promise((resolve) => {

        let settled = false;
        let tabId = null;

        const finish = (result) => {
            if (settled) return;
            settled = true;

            clearTimeout(timeoutHandle);
            chrome.tabs.onUpdated.removeListener(onUpdated);

            if (tabId !== null) {
                chrome.tabs.remove(tabId, () => { void chrome.runtime.lastError; });
            }

            resolve(result);
        };

        const timeoutHandle = setTimeout(() => {
            finish({ error: 'Timeout cargando la pestaña de detalle' });
        }, GETONBRD_TAB_TIMEOUT_MS);

        function onUpdated(updatedTabId, changeInfo) {
            if (updatedTabId !== tabId || changeInfo.status !== 'complete') return;

            chrome.scripting.executeScript({
                target: { tabId },
                files: ['getonbrd-detail-content.js']
            }).then(() => {
                chrome.tabs.sendMessage(tabId, { type: 'EXTRACT_GETONBRD_DETAIL' }, (result) => {
                    if (chrome.runtime.lastError || !result) {
                        finish({ error: chrome.runtime.lastError?.message || 'Sin respuesta de la pestaña' });
                        return;
                    }
                    finish(result);
                });
            }).catch(err => finish({ error: err.message }));
        }

        chrome.tabs.create({ url, active: false }, (tab) => {
            if (chrome.runtime.lastError || !tab) {
                finish({ error: chrome.runtime.lastError?.message || 'No se pudo abrir la pestaña' });
                return;
            }
            tabId = tab.id;
            chrome.tabs.onUpdated.addListener(onUpdated);
        });
    });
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

    if (message.type === 'DOWNLOAD_JSON') {
        downloadJson(message.data, message.filename).then(sendResponse);
        return true;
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
