import test from 'node:test';
import assert from 'node:assert/strict';
import { createWebBlueprintStore } from '../js/services/web-blueprints.js';

const template = {
    name: 'Source',
    tags: ['Reusable'],
    graph: {
        nodes: [
            { id: 'text', type: 'Text', text: 'sample', executionMode: 'freeze',
                options: { cookie: 'sentinel', authorization: 'sentinel', apiKey: 'sentinel', token: 'sentinel',
                    temp: 'blob:sentinel', image: 'media:sentinel', path: '/private/sentinel',
                    privateData: 'https://example.invalid/data?signature=sentinel' } },
            { id: 'ref', type: 'FileImport', fileImport: { id: 'a'.repeat(32), name: 'source.png', kind: 'image' },
                text: 'sentinel', mediaAssetKeys: ['sentinel'], image: 'data:image/png;base64,sentinel' }
        ],
        connections: []
    }
};

function documents() {
    let value = null, updatedAt = 0;
    return {
        async read() { return { value: structuredClone(value), updatedAt }; },
        async write(name, next, { expectedUpdatedAt }) {
            if (expectedUpdatedAt !== updatedAt) return false;
            value = structuredClone(next);
            updatedAt++;
            return true;
        }
    };
}

test('Web blueprints strip private resources and safely merge imports with fresh public IDs', async () => {
    const backend = documents();
    const store = createWebBlueprintStore(backend);
    const saved = await store.create(template);
    assert.doesNotMatch(JSON.stringify(await backend.read()), /sentinel|a{32}/);
    assert.equal(saved.graph.nodes[0].executionMode, 'active');
    assert.deepEqual(saved.graph.nodes[1].fileImport, { name: 'source.png', kind: 'image' });
    const bundle = await store.exportBundle([saved.id]);
    bundle.blueprints[0].id = 'sentinel-private';
    bundle.blueprints[0].graph.nodes[0].headers = { Cookie: 'sentinel' };
    const { added, renamedCount } = await store.importBundle(bundle);
    assert.equal(renamedCount, 1);
    assert.notEqual(added[0].id, saved.id);
    assert.doesNotMatch(JSON.stringify(await store.exportBundle()), /sentinel|a{32}/);
    const page = await store.list({ query: 'source', tag: 'Reusable', limit: 1 });
    assert.equal(page.total, 2);
    assert.equal(page.nextOffset, 1);
    assert.ok(!('graph' in page.blueprints[0]));
    await assert.rejects(store.update(added[0].id, { name: 'SOURCE' }), /同名/);
    await store.remove(added[0].id);
    assert.deepEqual(await store.get(saved.id), saved);
});

test('Web blueprints reject stale writes without replacing the committed version and allow retry', async () => {
    const backend = documents();
    const store = createWebBlueprintStore(backend);
    const other = createWebBlueprintStore(backend);
    const saved = await store.create(template);
    const race = await Promise.allSettled([
        store.update(saved.id, { description: 'first' }),
        other.update(saved.id, { description: 'second' })
    ]);
    assert.equal(race[0].status, 'fulfilled');
    assert.match(race[1].reason.message, /其他页面/);
    assert.equal((await other.get(saved.id)).description, 'first');
    await other.update(saved.id, { description: 'retried' });
    assert.equal((await store.get(saved.id)).description, 'retried');
    await assert.rejects(store.create(template), /同名/);
    assert.equal((await store.list()).total, 1);
});
