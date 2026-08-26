import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
    jobIdFromLink,
    isValidDetail,
    parseGuestEndpointHtml,
    parseJsonLdFromHtml
} from '../../lib/linkedin-parsers.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const fixture = name => readFileSync(join(__dirname, '../fixtures', name), 'utf8');

// --- jobIdFromLink ---

test('jobIdFromLink extrae el id del formato /jobs/view/<id>/', () => {
    assert.equal(jobIdFromLink('https://www.linkedin.com/jobs/view/4451472319/'), '4451472319');
});

test('jobIdFromLink extrae el id del formato ?currentJobId=<id>', () => {
    assert.equal(
        jobIdFromLink('https://www.linkedin.com/jobs/search-results/?currentJobId=4427311295&keywords=x'),
        '4427311295'
    );
});

test('jobIdFromLink devuelve null si no hay id reconocible', () => {
    assert.equal(jobIdFromLink('https://www.linkedin.com/jobs/search-results/?keywords=x'), null);
});

// --- isValidDetail ---

test('isValidDetail exige titulo y descripcion de mas de 100 caracteres', () => {
    assert.equal(isValidDetail({ titulo: 't', descripcion: 'x'.repeat(101) }), true);
    assert.equal(isValidDetail({ titulo: 't', descripcion: 'x'.repeat(100) }), false);
    assert.equal(isValidDetail({ titulo: '', descripcion: 'x'.repeat(200) }), false);
    assert.equal(isValidDetail({ titulo: 't', descripcion: null }), false);
    assert.equal(isValidDetail(null), false);
});

// --- parseGuestEndpointHtml ---

test('parseGuestEndpointHtml extrae titulo/empresa/ubicacion/descripcion del endpoint de invitado', () => {
    const html = fixture('guest-endpoint-sample.html');
    const detail = parseGuestEndpointHtml(html);

    assert.equal(detail.titulo, 'Ingeniero de Software Senior');
    assert.equal(detail.empresa, 'Acme Labs');
    assert.equal(detail.ubicacion, 'Bogotá, Colombia');
    assert.match(detail.descripcion, /Node\.js/);
    assert.match(detail.descripcion, /• 3\+ años/); // la viñeta de <li> se conserva
    assert.equal(detail.via, 'guest');
    assert.ok(isValidDetail(detail), 'el fixture debe producir un detalle válido');
});

test('parseGuestEndpointHtml no revienta con HTML sin los bloques esperados', () => {
    const detail = parseGuestEndpointHtml('<html><body>pagina distinta, sin nada reconocible</body></html>');
    assert.equal(detail.titulo, null);
    assert.equal(detail.empresa, null);
    assert.equal(detail.descripcion, null);
    assert.equal(isValidDetail(detail), false);
});

// --- parseJsonLdFromHtml ---

test('parseJsonLdFromHtml extrae el JobPosting embebido en la pagina autenticada', () => {
    const html = fixture('jsonld-sample.html');
    const detail = parseJsonLdFromHtml(html);

    assert.ok(detail, 'debe encontrar un JobPosting válido');
    assert.equal(detail.titulo, 'Ingeniero de Software Senior');
    assert.equal(detail.empresa, 'Acme Labs');
    assert.equal(detail.ubicacion, 'Bogotá, Distrito Capital, CO');
    assert.match(detail.descripcion, /Node\.js/);
    assert.equal(detail.via, 'jsonld');
});

test('parseJsonLdFromHtml devuelve null si no hay ningun JobPosting', () => {
    const html = '<html><head><script type="application/ld+json">{"@type":"WebPage"}</script></head></html>';
    assert.equal(parseJsonLdFromHtml(html), null);
});

test('parseJsonLdFromHtml ignora un bloque JSON-LD malformado y sigue con el siguiente', () => {
    const html = `
      <script type="application/ld+json">{ esto no es JSON valido </script>
      <script type="application/ld+json">
        {"@type":"JobPosting","title":"Otro puesto","description":"${'x'.repeat(150)}"}
      </script>
    `;
    const detail = parseJsonLdFromHtml(html);
    assert.ok(detail);
    assert.equal(detail.titulo, 'Otro puesto');
});

test('parseJsonLdFromHtml soporta @graph con varios tipos mezclados', () => {
    const html = `<script type="application/ld+json">
      {"@graph": [
        {"@type":"BreadcrumbList"},
        {"@type":"JobPosting","title":"Puesto en @graph","description":"${'y'.repeat(150)}"}
      ]}
    </script>`;
    const detail = parseJsonLdFromHtml(html);
    assert.ok(detail);
    assert.equal(detail.titulo, 'Puesto en @graph');
});
