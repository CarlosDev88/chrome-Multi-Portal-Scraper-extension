/**
 * tests/dom/linkedin-list.test.js — content.js extrae links de la lista de
 * LinkedIn Jobs manipulando el DOM real (querySelectorAll, closest, shadow
 * roots). Se prueba con jsdom en vez de con chrome.scripting.
 *
 * content.js se ejecuta tal cual — sin transformarlo ni empaquetarlo — con
 * `new Function(...)`, pasándole window/document/chrome como parámetros
 * locales. Es el mismo mecanismo que usa un <script> clásico en el navegador
 * (variables globales implícitas), así que evita por completo el sistema de
 * módulos de Node: content.js no es un módulo ES ni CommonJS, es un script
 * IIFE que Chrome inyecta tal cual con chrome.scripting.executeScript, y acá
 * se reproduce exactamente ese modo de carga.
 *
 * Las funciones internas quedan expuestas SOLO en este entorno de test
 * gracias al gancho `if (typeof module !== 'undefined')` al final del
 * archivo — en el navegador real `module` no existe, así que ese bloque
 * nunca se ejecuta ahí y el comportamiento de la extensión no cambia.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { JSDOM } from 'jsdom';

const __dirname = dirname(fileURLToPath(import.meta.url));
const contentJsSource = readFileSync(join(__dirname, '../../content.js'), 'utf8');

function cargarContentJsContra(fixtureHtml, url) {
    const dom = new JSDOM(fixtureHtml, { url });
    const chromeStub = {
        runtime: {
            onMessage: { addListener: () => {} },
            sendMessage: () => {},
            get lastError() { return null; }
        }
    };
    const moduleObj = { exports: {} };

    const ejecutar = new Function(
        'module', 'exports', 'window', 'document', 'location', 'chrome', 'getComputedStyle',
        contentJsSource
    );
    ejecutar(
        moduleObj, moduleObj.exports,
        dom.window, dom.window.document, dom.window.location, chromeStub,
        dom.window.getComputedStyle.bind(dom.window)
    );

    return moduleObj.exports;
}

test('getJobCards descarta tarjetas fantasma y devuelve solo las que tienen link', () => {
    const html = readFileSync(join(__dirname, '../fixtures/linkedin-list-classic-layout.html'), 'utf8');
    const { getJobCards } = cargarContentJsContra(html, 'https://www.linkedin.com/jobs/search-results/?start=0');

    const cards = getJobCards();
    assert.equal(cards.length, 2, 'la <li> fantasma sin job-id ni link no debe contarse');
});

test('cardLink normaliza el link y descarta los query params', () => {
    const html = readFileSync(join(__dirname, '../fixtures/linkedin-list-classic-layout.html'), 'utf8');
    const { getJobCards, cardLink } = cargarContentJsContra(html, 'https://www.linkedin.com/jobs/search-results/?start=0');

    const links = getJobCards().map(cardLink);
    assert.deepEqual(links, [
        'https://www.linkedin.com/jobs/view/1001/',
        'https://www.linkedin.com/jobs/view/1002/'
    ]);
});

test('cardLink deriva el link de data-job-id cuando no hay anchor utilizable (frontend nuevo)', () => {
    const html = `<div data-occludable-job-id="4451472319"><span>Sin anchor, solo el id</span></div>`;
    const { getJobCards, cardLink } = cargarContentJsContra(html, 'https://www.linkedin.com/jobs/search-results/');

    const links = getJobCards().map(cardLink);
    assert.deepEqual(links, ['https://www.linkedin.com/jobs/view/4451472319/']);
});

test('currentPageNumber lee el parametro start de la URL (25 por pagina)', () => {
    const html = '<ul></ul>';
    const { currentPageNumber } = cargarContentJsContra(html, 'https://www.linkedin.com/jobs/search-results/?start=50');
    assert.equal(currentPageNumber(), 3); // start=50 -> pagina 3 (0-24=p1, 25-49=p2, 50-74=p3)
});
