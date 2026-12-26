import assert from 'node:assert/strict';
import test from 'node:test';
import { createSavedCanvasDocument } from '../js/features/canvas-mcp/saved-canvas-document.js';
import { imageParameterCapabilities } from '../js/features/prompt-agent/prompt-agent-model.js';
import { resolveAgentParameterPatch } from '../js/features/prompt-agent/prompt-agent-parameters.js';
import { createCanvasContext } from '../js/features/prompt-agent/prompt-agent-canvas-context.js';
import '../js/features/execution/protocols/seedream.js';

const provider = { id: 'ark', name: '方舟', endpoint: 'https://ark.example.test', apikey: 'local-test-secret' };

test('both canvas readers recover the selected media and public OCR fields from a saved layer', async () => {
    const box = { absolute: [12, 18, 150, 62], normalized: [12, 18, 150, 62] };
    const ocr = { text: '海报', lines: [{ bounding_box: box, runs: [
        { text: '海报', style: { foreground_color: '#112233', bold: false } }] }] };
    const document = { workflowId: 'poster', connections: [], nodes: [{
        type: 'ImageGenerate', id: 'poster-node', mediaAssetKeys: ['media:base', 'media:text'], imagePreviewIndex: 1,
        seedreamResults: [{ z_index: 0 }, { z_index: 1, name: '标题', bounding_box: box,
            text_recognition: { ...ocr, debug: 'provider-private' }, url: 'private-signed-url' }]
    }] };
    const app = createCanvasContext(document).read({ nodeIds: ['poster-node'] }).nodes[0];
    const saved = createSavedCanvasDocument({ document, revision: 'rev-a' });
    const mcp = (await saved.dispatch('read_canvas', { workflowId: 'poster', revision: 'rev-a' })).result.nodes[0];
    assert.deepEqual(app.seedream, mcp.seedream);
    assert.equal(app.seedream.selectedIndex, 1);
    const layer = app.seedream.results[1];
    assert.equal(layer.assetKey, 'media:text');
    assert.equal(layer.z_index, 1);
    assert.deepEqual(layer.text_recognition, ocr);
    assert.doesNotMatch(JSON.stringify(app), /private-signed-url|provider-private/);
});
test('an interrupted request with no successful image exposes a terminal diagnostic on both canvas readers', async () => {
    const document = { workflowId: 'interrupted', connections: [], nodes: [{ id: 'series', type: 'ImageGenerate',
        seedreamLastFailure: { status: 'interrupted', completed: false, failure: '连接已关闭',
            errors: [{ image_index: 1, code: 'Item', message: '读取 https://private.test/?key=secret 失败' }] } }] };
    const agent = createCanvasContext(document).read({ nodeIds: ['series'] }).nodes[0];
    const { dispatch } = createSavedCanvasDocument({ document, revision: 'saved' });
    const mcp = (await dispatch('read_canvas', { workflowId: 'interrupted', revision: 'saved' })).result.nodes[0];
    assert.deepEqual(mcp.seedream, agent.seedream);
    assert.equal(mcp.seedream.selectedIndex, null);
    assert.equal(mcp.seedream.lastFailure.status, 'interrupted');
    assert.equal(mcp.seedream.lastFailure.errors[0].message, '读取 [链接] 失败');
});

const versions = [
    ['doubao-seedream-4-0-260415', { sequential_image_generation: 'auto', max_images: 3, stream: 'true' },
        { sequential_image_generation: 'disabled', max_images: 3 }],
    ['doubao-seedream-5-0-pro-260628', { output_format: 'png', background: 'transparent' },
        { background: 'transparent', output_format: 'jpeg' }],
    ['doubao-seedream-5-0-flash-260915', { layer_decomposition: 'true' },
        { layer_decomposition: 'true', text_recognition: 'true' }],
    ['doubao-seedream-5-5-261028', { layer_decomposition: 'true', layer_max_images: 4, text_recognition: 'true' },
        { layer_decomposition: 'false', text_recognition: 'true' }],
    ['', { watermark: 'false', response_format: 'b64_json' }, { response_format: 'invalid' }]
];

for (const [version, legal, invalid] of versions) {
    test(`archived Seedream options stay available to Agent drafts but cannot authorize saved MCP edits on ${version || 'an unbound endpoint'}`, async () => {
        const model = { id: 'm', modelId: 'ep-private', seedreamModelId: version, taskType: 'image',
            protocol: 'seedream', providerIds: [provider.id] };
        const scope = { workflowId: 'authorized', revision: 'stored-1' };
        const { dispatch } = createSavedCanvasDocument({ revision: scope.revision,
            document: { workflowId: scope.workflowId, connections: [], nodes: [
                { id: 'art', type: 'ImageGenerate', apiConfigId: model.id, providerId: provider.id }] },
            models: [model], providers: [provider] });
        const catalog = await dispatch('list_models', {});
        const schema = imageParameterCapabilities(model, provider).parameters;
        assert.deepEqual(catalog.result.models, []);
        assert.doesNotMatch(JSON.stringify(catalog), /local-test-secret|ark\.example\.test/);
        const applyAgent = fields => resolveAgentParameterPatch({ protocolParams: fields },
            Object.fromEntries(Object.keys(fields).map(key => ['protocolParams.' + key, '本轮设置'])), schema);
        const edit = (fields, target = scope) => dispatch('edit_canvas', { ...target, plan: { version: 1, steps: [
            { id: 'edit', nodeId: 'art', type: 'ImageGenerate', execute: false, parameters: { protocolParams: fields } }
        ] } });
        const before = (await dispatch('read_canvas', scope)).result.nodes[0];
        assert.deepEqual(applyAgent(legal).protocolParams, legal);
        assert.throws(() => applyAgent(invalid));
        await assert.rejects(edit(legal), { code: 'edit_failed' });
        await assert.rejects(edit(invalid), { code: 'edit_failed' });
        await assert.rejects(edit(legal, { ...scope, workflowId: 'elsewhere' }));
        await assert.rejects(edit(legal, { ...scope, revision: 'stale' }));
        assert.deepEqual((await dispatch('read_canvas', scope)).result.nodes[0], before);
    });
}
