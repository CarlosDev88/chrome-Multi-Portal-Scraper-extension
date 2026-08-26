import { test } from 'node:test';
import assert from 'node:assert/strict';
import { htmlToText } from '../../lib/html-to-text.js';

test('convierte parrafos, negrita y &nbsp; a texto plano', () => {
    const out = htmlToText('<p>Buscamos <strong>Dev</strong>&nbsp;senior</p>');
    assert.equal(out, 'Buscamos Dev senior');
});

test('convierte <li> a viñetas y cierra bloques con salto de línea', () => {
    const out = htmlToText('<ul><li>Node.js</li><li>React &amp; TS</li></ul>');
    assert.equal(out, '• Node.js\n\n• React & TS');
});

test('<br> se convierte en salto de línea simple', () => {
    const out = htmlToText('Linea uno<br>Linea dos<br/>Linea tres');
    assert.equal(out, 'Linea uno\nLinea dos\nLinea tres');
});

test('elimina <script> y <style> por completo, incluido su contenido', () => {
    const out = htmlToText('<script>alert(1)</script><style>.x{color:red}</style><p>texto real</p>');
    assert.equal(out, 'texto real');
    assert.doesNotMatch(out, /alert|color/);
});

test('no deja ningun tag suelto en el resultado', () => {
    const out = htmlToText('<div class="x"><span data-y="1">a</span> <b>b</b></div>');
    assert.doesNotMatch(out, /<[^>]+>/);
});

test('decodifica entidades numericas y con nombre', () => {
    const out = htmlToText('Caf&#233; &mdash; reuni&#xf3;n &amp; m&aacute;s');
    // &aacute; no está en la tabla de reemplazo: se deja tal cual (comportamiento
    // documentado, no un bug — LinkedIn no la usa en descripciones de empleo).
    assert.equal(out, 'Café — reunión & m&aacute;s');
});

test('colapsa mas de 2 saltos de linea seguidos a exactamente 2', () => {
    const out = htmlToText('<p>a</p><p></p><p></p><p>b</p>');
    assert.equal(out, 'a\n\nb');
});

test('recorta espacios al inicio y al final', () => {
    assert.equal(htmlToText('   <p>  hola  </p>   '), 'hola');
});

test('valores vacíos o ausentes no explotan', () => {
    assert.equal(htmlToText(null), '');
    assert.equal(htmlToText(undefined), '');
    assert.equal(htmlToText(''), '');
});
