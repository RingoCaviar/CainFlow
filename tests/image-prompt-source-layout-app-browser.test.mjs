import test from 'node:test';
import assert from 'node:assert/strict';
import { withAppBrowser } from './helpers/app-browser.mjs';
import { configuration, openParameters } from './helpers/image-first-integrated-fixture.mjs';

test('the empty card focuses the current prompt source when its text changes before the click', async () => {
    await withAppBrowser({
        ...configuration,
        nodes: [
            { id: 'brief', type: 'Text', x: 20, y: 60, text: '原文' },
            { id: 'gen', type: 'ImageGenerate', x: 400, y: 60, apiConfigId: 'image', providerId: 'p', prompt: '' }
        ],
        connections: [{ id: 'brief-gen', from: { nodeId: 'brief', port: 'text' }, to: { nodeId: 'gen', port: 'prompt' }, type: 'text' }]
    }, async app => {
        await openParameters(app, 'gen');
        await app.evaluate(`document.querySelector('#gen-prompt-source summary').click();
            const upstream = document.getElementById('brief-text');
            upstream.value = '';
            upstream.dispatchEvent(new Event('input', { bubbles: true }));`);
        const button = '#gen .image-first-empty-action';
        await app.waitFor(`document.querySelector('${button}')?.checkVisibility() && document.querySelector('${button}').textContent === '填写提示词'`);
        const result = await app.evaluate(`(() => {
            const local = document.getElementById('gen-prompt');
            const upstream = document.getElementById('brief-text');
            // The live input has changed while the card still displays its previous action.
            upstream.value = '新到文本';
            document.querySelector('${button}').click();
            const source = document.getElementById('gen-prompt-source');
            return { focused: document.activeElement === source.querySelector('summary'),
                open: source.querySelector('details').open, text: source.querySelector('pre').textContent,
                draft: local.value, retained: local === document.getElementById('gen-prompt'), readOnly: local.readOnly };
        })()`);
        assert.deepEqual(result, { focused: true, open: false, text: '新到文本', draft: '', retained: true, readOnly: true });
    });
});

test('changing either endpoint identity opens an equal-text source while repeated renders preserve disclosure', async () => {
    await withAppBrowser({ ...configuration, nodes: [
        { id: 'gen', type: 'ImageGenerate', x: 100, y: 60, prompt: '本地原稿' }
    ] }, async app => {
        await openParameters(app, 'gen');
        const result = await app.evaluate(`(async () => {
            const { readImagePromptSource, renderImagePromptSource } = await import('/js/nodes/image-prompt-source.js');
            const field = document.getElementById('gen-prompt-field').cloneNode(true);
            const details = field.querySelector('.image-prompt-source details');
            const input = field.querySelector('textarea');
            const edge = { to: { nodeId: 'gen', port: 'prompt' } };
            const state = { connections: [edge], nodes: new Map([['a', {}], ['b', {}]]) };
            const select = (nodeId, port) => {
                edge.from = { nodeId, port };
                renderImagePromptSource(field, readImagePromptSource(state, 'gen', () => '相同文本'));
                return details.open;
            };
            const first = select('a', 'part_1');
            details.open = false;
            const same = select('a', 'part_1');
            const portChanged = select('a', 'part_2');
            details.open = false;
            const nodeChanged = select('b', 'part_2');
            return { first, same, portChanged, nodeChanged, draft: input.value };
        })()`);
        assert.deepEqual(result, { first: true, same: false, portChanged: true, nodeChanged: true, draft: '本地原稿' });
    });
});
