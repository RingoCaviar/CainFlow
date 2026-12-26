import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { imageParameterCapabilities } from '../js/features/prompt-agent/prompt-agent-model.js';
import { executeSavedWorkflow } from '../js/features/canvas-mcp/saved-canvas-execution.js';
import { archivedSeedreamBody } from './fixtures/model-api/seedream.mjs';
import { validateRemoteSeedreamTransparency } from '../js/features/execution/seedream-editing.js';
import { extractImageResult } from '../js/features/execution/provider-request-utils.js';
import { seedreamResultMetadata } from '../js/features/execution/seedream.js';

const ids = { five: 'doubao-seedream-5-5-261028', pro: 'doubao-seedream-5-0-pro-260628',
    flash: 'doubao-seedream-5-0-flash-260915', four: 'doubao-seedream-4-0-260415' };
function plan(id, values, referenceImages = []) {
    return archivedSeedreamBody({ protocol: 'seedream', modelId: id }, values, referenceImages, '', '将框内改为蓝色');
}
test('5.5 encodes a transparent text generation in archived request bodies; 4.0 ignores a prior draft', () => {
    const generation = plan(ids.five, { background: 'transparent' });
    assert.equal(generation.background, 'transparent');
    assert.throws(() => plan(ids.five, { background: 'transparent', output_format: 'jpeg' }), /PNG/i);
    assert.equal(plan(ids.five, { background: 'auto' }).background, 'auto');
    assert.ok(!Object.hasOwn(plan(ids.four, { background: 'transparent' }), 'background'));
});

test('Pro and Flash require one alpha PNG for transparency, including URLs verified only on execution', async () => {
    const alpha = await readFile(new URL('./fixtures/seedream-alpha.png', import.meta.url));
    const rgb = await readFile(new URL('./fixtures/reference-red.png', import.meta.url));
    const inline = bytes => 'data:image/png;base64,' + bytes.toString('base64');
    const settings = { background: 'transparent', output_format: 'png' };
    for (const id of [ids.pro, ids.flash]) {
        const remote = 'https://images.example.test/source';
        const remotePlan = plan(id, settings, [remote]);
        assert.equal(remotePlan.image, remote);
        await assert.rejects(validateRemoteSeedreamTransparency(remotePlan, id, async () => new Blob([rgb])), /Alpha/);
        await validateRemoteSeedreamTransparency(remotePlan, id, async url => { assert.equal(url, remote); return new Blob([alpha]); });
        assert.equal(plan(id, settings, [inline(alpha)]).background, 'transparent');
        assert.throws(() => plan(id, settings, []), /一张/);
        assert.throws(() => plan(id, settings, [inline(alpha), inline(alpha)]), /一张/);
        assert.throws(() => plan(id, settings, [inline(rgb)]), /Alpha/);
        assert.throws(() => plan(id, { background: 'auto' }), /模式/);
        assert.throws(() => plan(id, { background: 'transparent' }, [inline(alpha)]), /PNG/);
        assert.ok(!Object.hasOwn(plan(id, {}), 'background'));
    }
    assert.equal(plan(ids.five, settings, [inline(rgb)]).image, inline(rgb));
});

test('Agent and saved Canvas MCP use the same background choices and preserve actual output alpha', async () => {
    const alpha = await readFile(new URL('./fixtures/seedream-alpha.png', import.meta.url));
    const model = { id: 'm', modelId: ids.five, taskType: 'image', protocol: 'seedream', providerIds: ['p'] };
    const provider = { id: 'p', endpoint: 'https://ark.example.test', apikey: 'local' };
    const properties = version => imageParameterCapabilities({ ...model, modelId: version }, provider).parameters.protocolParams.properties;
    assert.deepEqual(properties(ids.pro).background.enum, ['', 'opaque', 'transparent']);
    assert.deepEqual(properties(ids.five).background.enum, ['', 'auto', 'opaque', 'transparent']);
    assert.ok(!Object.hasOwn(properties(ids.four), 'background'));
    const saved = { workflowId: 'authorized', nodes: [{ id: 'draw', type: 'ImageGenerate', apiConfigId: 'm',
        prompt: '透明素材', protocolParams: { background: 'transparent' } }], connections: [] };
    const response = { data: [{ b64_json: alpha.toString('base64'), output_format: 'png', background: 'transparent' }] };
    assert.equal(extractImageResult(provider, response, model).dataUrl, 'data:image/png;base64,' + alpha.toString('base64'));
    const metadata = seedreamResultMetadata(response, new Headers());
    assert.equal(metadata.background, 'transparent');
    Object.assign(saved.nodes[0], { mediaAssetKeys: ['media:alpha'], imageCount: 1, seedreamResults: [metadata] });
    let creates = 0;
    for (const output_format of ['png', 'jpeg']) {
        saved.nodes[0].protocolParams.output_format = output_format;
        const result = await executeSavedWorkflow({ document: saved, nodeIds: ['draw'], models: [model], providers: [provider],
            requestProvider: () => { creates++; } });
        assert.equal(result.outcome, 'failed');
        assert.deepEqual(result.document.nodes[0].mediaAssetKeys, ['media:alpha']);
        assert.deepEqual(result.document.nodes[0].seedreamResults, [metadata]);
    }
    assert.equal(creates, 0);
});
