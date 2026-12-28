import test from 'node:test';
import assert from 'node:assert/strict';
import { scanLegacyBrowserStorage, clearLegacyBrowserStorage } from '../js/services/browser-storage-migration.js';

test('legacy scan and cleanup are confined to legacy documents and NodeFlowDB', async t => {
    const items = new Map([
        ['nodeflow_ai_state', '{"name":"old"}'], ['cainflow_network_sample', 'test'],
        ['cainflow:cainflow-web:appearance', 'web'], ['another-app', 'value']
    ]);
    const accessed = [];
    const storage = {
        get length() { return items.size; },
        key: index => [...items.keys()][index],
        getItem(key) { accessed.push(key); return items.get(key) ?? null; },
        removeItem(key) { accessed.push(key); items.delete(key); }
    };
    const databases = [];
    function request(name) {
        databases.push(name);
        const result = {};
        queueMicrotask(() => result.onerror());
        return result;
    }
    for (const [key, value] of Object.entries({ localStorage: storage, indexedDB: { open: request, deleteDatabase: request } })) {
        const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
        Object.defineProperty(globalThis, key, { value, configurable: true });
        t.after(() => descriptor ? Object.defineProperty(globalThis, key, descriptor) : delete globalThis[key]);
    }
    const { documents } = await scanLegacyBrowserStorage();
    assert.deepEqual(documents, { session: { name: 'old' }, network_detection: { cainflow_network_sample: 'test' } });
    await clearLegacyBrowserStorage();
    assert.deepEqual(databases, ['NodeFlowDB', 'NodeFlowDB']);
    assert.deepEqual([...items.values()], ['web', 'value']);
    assert.equal(accessed.some(key => items.has(key)), false);
});
