/**
 * tests/state/queue-and-resume.test.js
 *
 * Verifica la propiedad que hace posible retomar una corrida sin re-descargar
 * lo ya guardado: la cola persistida (LINKEDIN_QUEUE_KEY) y los resultados
 * (LINKEDIN_RESULTS_KEY) se actualizan en el MISMO ciclo — cada lote de
 * ofertas guardadas saca de la cola exactamente esos links, ni más ni menos.
 *
 * background.js es un service worker MV3 (usa chrome.storage/tabs/alarms).
 * Para importarlo en Node sin errores, se define un stub minimo de `chrome`
 * ANTES del import — background.js nunca llega a ejecutar nada real de
 * Chrome durante el test, solo se usan las funciones de persistencia.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

function fakeChromeStorage() {
    let store = {};
    return {
        get: async (keys) => {
            const ks = Array.isArray(keys) ? keys : [keys];
            const out = {};
            for (const k of ks) if (k in store) out[k] = store[k];
            return out;
        },
        set: async (obj) => { store = { ...store, ...structuredClone(obj) }; },
        remove: async (keys) => {
            for (const k of (Array.isArray(keys) ? keys : [keys])) delete store[k];
        },
        _dump: () => store
    };
}

global.chrome = {
    storage: { local: fakeChromeStorage() },
    runtime: {
        onMessage: { addListener: () => {} },
        sendMessage: () => {},
        get lastError() { return null; }
    },
    alarms: {
        create: () => {},
        clear: (_, cb) => cb && cb(),
        onAlarm: { addListener: () => {} }
    },
    tabs: {
        update: () => {}, remove: () => {}, create: () => {}, get: () => {},
        onUpdated: { addListener: () => {}, removeListener: () => {} },
        sendMessage: () => {}
    },
    downloads: { download: (_, cb) => cb(1) },
    scripting: {}
};

const {
    saveQueue,
    pruneQueue,
    readStoredQueue,
    readStoredResults,
    appendStoredResults
} = await import('../../background.js');

test('podar la cola en lotes deja pendientes exactamente los links no procesados', async () => {
    const jobs = Array.from({ length: 420 }, (_, i) => ({ link: `job-${i}`, page: Math.floor(i / 25) + 1 }));
    await saveQueue(jobs, 'salida.json', 'run-1');

    // Simula 6 lotes de 5 (= 30 ofertas), como hace RESULTS_FLUSH_EVERY en el pipeline real.
    for (let lote = 0; lote < 6; lote++) {
        const batch = jobs.slice(lote * 5, lote * 5 + 5);
        await appendStoredResults(batch.map(j => ({ link: j.link, titulo: `Puesto ${j.link}` })));
        await pruneQueue(batch.map(j => j.link));
    }

    const cola = await readStoredQueue();
    const resultados = await readStoredResults();

    assert.equal(resultados.length, 30, 'debe haber 30 ofertas guardadas');
    assert.equal(cola.pending.length, 390, 'deben quedar 390 pendientes');
    assert.equal(cola.total, 420, 'el total original se conserva para poder calcular el progreso');

    // La propiedad central: nada de lo guardado vuelve a aparecer en pendientes.
    const yaGuardados = new Set(resultados.map(r => r.link));
    const repetidos = cola.pending.filter(j => yaGuardados.has(j.link));
    assert.deepEqual(repetidos, [], 'ningun link guardado debe seguir en la cola de pendientes');

    // Y el orden se conserva: el primer pendiente es el siguiente no procesado, no job-0.
    assert.equal(cola.pending[0].link, 'job-30');
});

test('una corrida que arranca de nuevo resetea la cola anterior (no arrastra jobs de otra búsqueda)', async () => {
    await saveQueue([{ link: 'viejo-1' }], 'anterior.json', 'run-viejo');
    await saveQueue([{ link: 'nuevo-1' }, { link: 'nuevo-2' }], 'nueva.json', 'run-nuevo');

    const cola = await readStoredQueue();
    assert.equal(cola.runId, 'run-nuevo');
    assert.equal(cola.pending.length, 2);
    assert.ok(!cola.pending.some(j => j.link === 'viejo-1'));
});
