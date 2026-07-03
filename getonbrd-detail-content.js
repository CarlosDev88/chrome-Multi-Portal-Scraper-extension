/**
 * getonbrd-detail-content.js — Se inyecta en cada pestaña de fondo que abre
 * background.js para un empleo puntual. Extrae la descripción completa y
 * determina si el empleo sigue siendo postulable.
 */

const SELECTORS = {
    // Microdata schema.org — no depende de clases CSS, mucho más estable.
    description: '#job-body[itemprop="description"]',
    hiringOrganizationName: '[itemprop="hiringOrganization"] [itemprop="name"]',

    // El mismo id aparece en los 3 estados posibles del botón de postulación;
    // se distinguen por su texto, no por su clase (la clase cambia entre estados).
    applyButton: '#apply_bottom',
};

// Único texto de #apply_bottom que indica que el empleo sigue disponible
// para postular. Cualquier otro texto ("Ver tu postulación", "Tu país no
// coincide...", etc.) significa que este empleo no nos sirve.
const APPLY_BUTTON_OK_TEXT = 'Postular';

function cleanText(el) {
    if (!el) return null;

    return el.textContent
        .replace(/[ \t]+/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

function isPostulable() {
    const btn = document.querySelector(SELECTORS.applyButton);
    return btn ? btn.textContent.trim() === APPLY_BUTTON_OK_TEXT : false;
}

function extractDetail() {

    const detalle = {
        empresa: document.querySelector(SELECTORS.hiringOrganizationName)?.textContent.trim() || null,
        descripcion: cleanText(document.querySelector(SELECTORS.description)),
        postulable: isPostulable()
    };

    console.log("[JobTracker] Detalle Get on Board extraído:", detalle);

    return detalle;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {

    if (message.type === 'EXTRACT_GETONBRD_DETAIL') {

        try {
            sendResponse(extractDetail());
        } catch (err) {
            console.error(err);
            sendResponse({ error: err.message });
        }
    }
});
