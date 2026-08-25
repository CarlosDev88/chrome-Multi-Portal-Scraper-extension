/**
 * linkedin-detail-content.js — Se inyecta en cada pestaña de fondo que
 * background.js abre sobre /jobs/view/<id>/ (pipeline de LinkedIn Empleos,
 * mismo patrón que getonbrd-detail-content.js). Extrae el detalle de UNA
 * oferta desde la página standalone del empleo, que no está virtualizada ni
 * requiere clicks sintéticos.
 *
 * La pestaña es nueva en cada uso, pero se mantiene el guard de idempotencia
 * igual que en los demás content scripts (una reinyección accidental no debe
 * duplicar el listener).
 */
(function () {

    if (window.__jtLinkedinDetailLoaded) {
        return;
    }
    window.__jtLinkedinDetailLoaded = true;

    // La página llega con status "complete" antes de que el contenido real
    // termine de hidratar: se espera a que haya título + descripción.
    const WAIT_FOR_CONTENT_MS = 12000;

    // querySelector que ADEMÁS entra en shadow roots abiertos: el frontend
    // nuevo de LinkedIn ("interop") monta la página dentro de un shadow root
    // (#interop-outlet), invisible para document.querySelector.
    function queryDeep(selector, root = document) {
        const direct = root.querySelector(selector);
        if (direct) return direct;

        for (const el of root.querySelectorAll('*')) {
            if (el.shadowRoot) {
                const found = queryDeep(selector, el.shadowRoot);
                if (found) return found;
            }
        }
        return null;
    }

    function queryAllDeep(selector, root = document) {
        const matches = [...root.querySelectorAll(selector)];
        for (const el of root.querySelectorAll('*')) {
            if (el.shadowRoot) matches.push(...queryAllDeep(selector, el.shadowRoot));
        }
        return matches;
    }

    function getText(selector) {
        const el = queryDeep(selector);
        return el ? el.innerText.trim() : null;
    }

    // Selectores con fallback: primero las clases "unified-top-card" del
    // layout conocido, después señales genéricas (el h1 de la página de un
    // empleo es siempre el título del puesto; el link /company/ del top card
    // es la empresa).
    function readTitulo() {
        return (
            getText('.job-details-jobs-unified-top-card__job-title')
            || getText('h1.t-24')
            || getText('main h1')
            || getText('h1')
            // El layout "interop" actual no expone un h1. El título de la
            // página sí conserva el formato "Puesto | Empresa | LinkedIn".
            || document.title.split(' | ')[0]?.trim()
            || null
        );
    }

    function readEmpresa() {
        const conocido =
            getText('.job-details-jobs-unified-top-card__company-name')
            || getText('.jobs-unified-top-card__company-name a');
        if (conocido) return conocido;

        // Genérico: primer anchor a /company/ con texto (el del logo no tiene).
        // Se busca también dentro de shadow roots abiertos.
        const roots = [document];
        for (const el of document.querySelectorAll('*')) {
            if (el.shadowRoot) roots.push(el.shadowRoot);
        }
        for (const root of roots) {
            for (const a of root.querySelectorAll('a[href*="/company/"]')) {
                const text = a.innerText?.trim();
                if (text) return text;
            }
        }

        // Fallback para el mismo layout nuevo: título de documento.
        const parts = document.title.split(' | ').map(part => part.trim());
        return parts.length >= 3 && /linkedin/i.test(parts.at(-1))
            ? parts[1] || null
            : null;
    }

    function readUbicacion() {
        const conocida = (
            getText('.job-details-jobs-unified-top-card__bullet')
            || getText('.jobs-unified-top-card__bullet')
            || getText('.job-details-jobs-unified-top-card__primary-description-container span')
        );
        if (conocida) return conocida;

        // Layout actual: la ubicación está en una línea del bloque del título,
        // antes del primer separador "·" (por ejemplo: "Colombia · hace...").
        const titulo = readTitulo();
        const titleEl = queryAllDeep('p, h1').find(el =>
            el.innerText?.split('\n').map(line => line.trim()).includes(titulo)
            || (
                el.innerText?.trim().startsWith(titulo)
                && el.innerText.trim().length < titulo.length * 3 + 80
            )
        );

        for (let el = titleEl?.parentElement; el; el = el.parentElement) {
            const lines = el.innerText?.split('\n').map(line => line.trim()).filter(Boolean) || [];
            const metadataLine = lines.find(line =>
                line.includes('·')
                && !/promocionado|respuestas gestionadas|solicitud sencilla/i.test(line)
            );
            const location = metadataLine?.split('·')[0]?.trim();
            if (location && location !== titulo && location !== readEmpresa()) return location;
            if (lines.length > 20) break;
        }

        return null;
    }

    function readDescripcion() {
        // Layout actual de LinkedIn (ver mocks/empleo-pagina.html). Se ancla
        // primero al encabezado semántico para no confundir la descripción de
        // la oferta con cajas expandibles de módulos de la empresa.
        const aboutHeading = queryAllDeep('h2').find(heading =>
            /^(acerca del empleo|about the job)$/i.test(heading.innerText?.trim())
        );

        let currentLayoutDescription = null;
        for (let el = aboutHeading?.parentElement; el && !currentLayoutDescription; el = el.parentElement) {
            currentLayoutDescription = [...el.querySelectorAll('[data-testid="expandable-text-box"]')]
                .map(box => box.innerText?.trim())
                .find(text => text && text.length > 100) || null;
        }

        // Fallback para variantes que no muestran ese encabezado. Puede haber
        // más de una caja expandible y algunas están vacías.
        currentLayoutDescription ||= queryAllDeep('[data-testid="expandable-text-box"]')
            .map(el => el.innerText?.trim())
            .find(text => text && text.length > 100);

        return (
            currentLayoutDescription
            || getText('#job-details')
            || getText('.jobs-description__content .jobs-box__html-content')
            || getText('.jobs-description__content')
            || getText('[class*="jobs-description"]')
        );
    }

    // Fallback más estable de todos: LinkedIn embebe schema.org JobPosting en
    // <script type="application/ld+json"> por SEO. Inmune a clases hasheadas
    // y shadow DOM. La descripción viene como HTML → se convierte a texto.
    function readJsonLd() {
        for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
            try {
                const data = JSON.parse(script.textContent);
                const posting = [data, ...(Array.isArray(data['@graph']) ? data['@graph'] : [])]
                    .find(d => d && d['@type'] === 'JobPosting');
                if (!posting) continue;

                const tmp = document.createElement('div');
                tmp.innerHTML = posting.description || '';
                const descripcion = tmp.innerText.trim() || null;

                const loc = posting.jobLocation;
                const addr = (Array.isArray(loc) ? loc[0] : loc)?.address;
                const ubicacion = addr
                    ? [addr.addressLocality, addr.addressRegion, addr.addressCountry]
                        .filter(Boolean).join(', ') || null
                    : null;

                return {
                    titulo: posting.title || null,
                    empresa: posting.hiringOrganization?.name || null,
                    ubicacion,
                    descripcion
                };
            } catch (_) { /* JSON malformado → probar el siguiente */ }
        }
        return null;
    }

    function readAvailableDetail() {
            // 1) Schema.org JobPosting embebido (lo más estable).
            const jsonLd = readJsonLd();
            if (jsonLd?.titulo && jsonLd?.descripcion && jsonLd.descripcion.length > 100) {
                return jsonLd;
            }

            // 2) Selectores del DOM (con fallbacks genéricos + shadow DOM).
            const titulo = readTitulo();
            const descripcion = readDescripcion();

            if (titulo && descripcion && descripcion.length > 100) {
                return {
                    titulo,
                    empresa: readEmpresa(),
                    ubicacion: readUbicacion(),
                    descripcion
                };
            }

            return null;
    }

    async function extractDetail() {
        const immediate = readAvailableDetail();
        if (immediate) return immediate;

        // Chrome ralentiza setTimeout/setInterval en pestañas de fondo. La
        // hidratación de LinkedIn sí produce mutaciones del DOM, así que se
        // espera con MutationObserver para continuar aunque el usuario cambie
        // a YouTube u otra pestaña.
        return new Promise(resolve => {
            let settled = false;
            const observers = [];
            const observedRoots = new WeakSet();

            const finish = (result) => {
                if (settled) return;
                settled = true;
                clearTimeout(timeoutHandle);
                observers.forEach(observer => observer.disconnect());
                resolve(result);
            };

            const check = () => {
                const detail = readAvailableDetail();
                if (detail) finish(detail);
            };

            // readAvailableDetail() recorre TODO el árbol (incluidos los shadow
            // roots) por cada selector. Durante la hidratación de LinkedIn
            // llegan cientos de mutaciones por segundo: correrlo en cada una
            // saturaba la CPU y hacía más lenta la propia hidratación. Se
            // agrupa el trabajo en un único chequeo por frame/tick.
            let checkScheduled = false;
            const scheduleCheck = () => {
                if (settled || checkScheduled) return;
                checkScheduled = true;
                // setTimeout(0) en pestaña de fondo se ralentiza pero nunca se
                // congela del todo; queueMicrotask no serviría (correría antes
                // de que el navegador aplique el layout del lote).
                setTimeout(() => {
                    checkScheduled = false;
                    check();
                }, 60);
            };

            const observeRoot = (root) => {
                if (!root || observedRoots.has(root)) return;
                observedRoots.add(root);

                const observer = new MutationObserver((records) => {
                    // Si React acaba de crear nuevos shadow roots, incluirlos.
                    // Solo se inspeccionan los nodos agregados en este lote, no
                    // el árbol completo.
                    for (const record of records) {
                        for (const node of record.addedNodes) {
                            if (node.nodeType !== 1) continue;
                            if (node.shadowRoot) observeRoot(node.shadowRoot);
                            for (const el of node.querySelectorAll?.('*') || []) {
                                if (el.shadowRoot) observeRoot(el.shadowRoot);
                            }
                        }
                    }
                    scheduleCheck();
                });
                observer.observe(root, { childList: true, subtree: true, attributes: true });
                observers.push(observer);
            };

            observeRoot(document.documentElement);
            for (const el of document.querySelectorAll('*')) {
                if (el.shadowRoot) observeRoot(el.shadowRoot);
            }

            const timeoutHandle = setTimeout(() => {
                finish({ error: "Timeout esperando el contenido del empleo (título/descripción no aparecieron)." });
            }, WAIT_FOR_CONTENT_MS);

            check();
        });
    }

    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {

        if (message.type === "EXTRACT_LINKEDIN_DETAIL") {

            extractDetail()
                .then(sendResponse)
                .catch(err => {
                    console.error("[JobTracker] Error extrayendo detalle:", err);
                    sendResponse({ error: err.message });
                });

            return true;
        }
    });

})();
