/**
 * lib/html-to-text.js — Convierte HTML a texto plano a mano.
 *
 * No hay DOMParser en un service worker MV3, así que esto reemplaza tags por
 * saltos de línea/viñetas y decodifica entidades con regex. Vive en su propio
 * módulo (en vez de dentro de background.js) para poder testearlo con Node
 * sin necesidad de un navegador ni de stubear chrome.*: es una función pura,
 * string entra, string sale.
 */

const HTML_ENTITIES = {
    '&nbsp;': ' ', '&amp;': '&', '&lt;': '<', '&gt;': '>',
    '&quot;': '"', '&#39;': "'", '&apos;': "'", '&hellip;': '…',
    '&mdash;': '—', '&ndash;': '–'
};

export function htmlToText(html) {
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
        .replace(/[ \t ]+/g, ' ')
        .replace(/ *\n */g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}
