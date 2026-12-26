import test from 'node:test';
import assert from 'node:assert/strict';
import { withAppBrowser } from './helpers/app-browser.mjs';
import { bindFixtureModels } from './fixtures/model-api/consumer.mjs';

test('switching media provider keeps the reference port, edge and draft even when capacity becomes zero', async () => {
    const session = {
        autoCheckUpdatesOnLoad: false,
        models: [{ id: 'm', modelId: 'gpt-image-1', protocol: 'openai', name: 'fixture', taskType: 'image',
            providerIds: ['a', 'b'], mediaProfiles: { b: { maxReferences: 0 } } }],
        providers: ['a','b'].map(id => ({ id, name: id, endpoint: 'https://' + id + '.invalid', apikey: 'test' })),
        nodes: [{ id: 'source', type: 'ImageImport', x: 0, y: 0 },
            { id: 'target', type: 'ImageGenerate', x: 450, y: 0, apiConfigId: 'm', providerId: 'a', prompt: 'draft' }],
        connections: [{ id: 'ref', type: 'image', from: { nodeId: 'source', port: 'image' },
            to: { nodeId: 'target', port: 'referenceImages' } }]
    };
    bindFixtureModels(session);
    session.nodes[1].apiConfigId = session.models.find(model => model.providerId === 'a').id;
    await withAppBrowser(session, async app => {
        const result = await app.evaluate(`(async () => {
            const {state} = await (await import('/js/app/bootstrap.js')).bootstrapCainFlowApp();
            const {resolveImageGenerationInputContract} = await import('/js/nodes/universal-input-policy.js');
            const node = state.nodes.get('target');
            const picker = () => document.getElementById('target-model-picker');
            const rows = [];
            for (const id of ['b', 'a']) {
                picker().open = true;
                picker().querySelector('[data-site="' + id + '"]').click();
                await new Promise(resolve => requestAnimationFrame(resolve));
                const choice = picker().querySelector('.picker-models [data-choice]');
                if (choice && choice.getAttribute('aria-pressed') !== 'true') {
                    choice.click();
                    await new Promise(resolve => requestAnimationFrame(resolve));
                }
                rows.push({ id: node.providerId, limit: resolveImageGenerationInputContract(state,node).maxReferences,
                    edge: state.connections.find(c => c.id === 'ref')?.to.port,
                    port: !!document.querySelector('#target [data-port=referenceImages]'), draft: document.getElementById('target-prompt').value });
            }
            return rows;
        })()`);
        assert.equal(result[0].limit, 0, JSON.stringify(result));
        assert.ok(result[1].limit > 0);
        assert.deepEqual(result.map(({ limit, ...item }) => item), ['b', 'a'].map(id => ({
            id, edge: 'referenceImages', port: true, draft: 'draft'
        })));
    });
});
