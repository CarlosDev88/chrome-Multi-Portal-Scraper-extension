/**
 * lib/linkedin-parsers.js — Parseo puro de las dos vías de fetch de LinkedIn
 * Empleos (sin abrir pestaña): el endpoint público de invitado y el bloque
 * schema.org JobPosting embebido en la página del empleo.
 *
 * Deliberadamente separado de background.js: estas funciones reciben el HTML
 * ya descargado (string) y devuelven un objeto — nunca llaman a fetch() ni a
 * chrome.*. Eso es lo que permite testearlas con Node contra fixtures HTML
 * sin red y sin stubear la extensión completa. background.js hace el fetch
 * y le pasa el resultado a estas funciones; ver detailFromGuestEndpoint /
 * detailFromJsonLd ahí.
 */

import { htmlToText } from './html-to-text.js';

export function jobIdFromLink(link) {
    return link.match(/\/jobs\/view\/(\d+)/)?.[1]
        || link.match(/currentJobId=(\d+)/)?.[1]
        || null;
}

export function isValidDetail(detail) {
    return !!(detail && detail.titulo && detail.descripcion && detail.descripcion.length > 100);
}

// Parsea el HTML del endpoint público de invitado
// (jobs-guest/jobs/api/jobPosting/<id>). Devuelve el detalle SIN validar —
// isValidDetail() decide si es usable; el llamador es quien filtra.
export function parseGuestEndpointHtml(html) {
    const descHtml =
        html.match(/class="[^"]*show-more-less-html__markup[^"]*"[^>]*>([\s\S]*?)<\/div>/i)?.[1]
        || html.match(/class="[^"]*description__text[^"]*"[^>]*>([\s\S]*?)<\/section>/i)?.[1];

    return {
        titulo: htmlToText(html.match(/class="[^"]*top-card-layout__title[^"]*"[^>]*>([\s\S]*?)<\/h2>/i)?.[1]) || null,
        empresa: htmlToText(html.match(/class="[^"]*topcard__org-name-link[^"]*"[^>]*>([\s\S]*?)<\/a>/i)?.[1])
            || htmlToText(html.match(/class="[^"]*topcard__flavor[^"]*"[^>]*>([\s\S]*?)<\/(?:a|span)>/i)?.[1])
            || null,
        ubicacion: htmlToText(html.match(/class="[^"]*topcard__flavor--bullet[^"]*"[^>]*>([\s\S]*?)<\/span>/i)?.[1]) || null,
        descripcion: htmlToText(descHtml) || null,
        via: 'guest'
    };
}

// Parsea el/los bloque(s) <script type="application/ld+json"> de la página
// autenticada de un empleo. Devuelve el PRIMER JobPosting válido (titulo +
// descripcion > 100 chars) o null si ninguno lo es.
export function parseJsonLdFromHtml(html) {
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
