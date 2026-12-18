import test from 'node:test';
import assert from 'node:assert/strict';
import { createCainflowAppActions } from '../js/features/canvas-mcp/cainflow-app-actions.js';
import { parseAgentAppRequest, runAgentAppRequest } from '../js/features/prompt-agent/prompt-agent-app-actions.js';
import { findAssetKitConnection } from '../js/features/workflow/asset-kit-actions.js';

test('Agent lists path-free asset summaries and confirms insertion by entry ID only', async () => {
    const id = 'a'.repeat(32), context = { workflowId: 'w', nodes: [{ id: 'target', type: 'ImagePreview' }] };
    let inserts = 0, available = true;
    const actions = createCainflowAppActions({ assetKitApi: () => ({
        list: async () => [{ id, name: 'Reference', group: 'C:\\private', tags: ['useful', '/private/secret'], kind: 'image', mime: 'image/png', available, path: '/private/secret' }],
        insert: async (assetId, target, current) => { assert.equal(assetId, id); assert.equal(target, 'target'); assert.equal(current(), true); inserts++; }
    }) });
    const run = text => runAgentAppRequest(parseAgentAppRequest(text), actions, { context, isCurrent: () => true });
    const list = await run('列出素材夹');
    assert.match(list, /Reference/); assert.match(list, /useful/); assert.doesNotMatch(list, /private|secret/);
    assert.deepEqual(parseAgentAppRequest('列出素材夹 第 2 页').args, { query: '', limit: 20, offset: 20 });
    assert.deepEqual(parseAgentAppRequest('列出素材夹 分组：参考 第 3 页').args, { group: '参考', limit: 20, offset: 40 });
    const plan = await run(`插入素材夹条目 ID ${id} 连接到节点 target`);
    assert.equal(inserts, 0);
    await assert.rejects(plan.assetKitPreview.apply(() => false));
    await plan.assetKitPreview.apply(() => true);
    assert.equal(inserts, 1);
    available = false;
    await assert.rejects(run(`插入素材夹条目 ID ${id}`), /缺失/);
    for (const mutation of ['add_asset_kit', 'update_asset_kit', 'delete_asset_kit', 'relocate_asset_kit']) assert.equal(actions.supports(mutation), false);
    await assert.rejects(actions.dispatch('insert_asset_kit', { assetId: id, path: 'C:\\private' }, { context }));
});

test('shared asset connection uses canonical ports and rejects collapsed and occupied destinations', () => {
    const source = { id: 'file', type: 'ImageImport', importMode: 'original', fileImport: { id: 'b'.repeat(32), name: 'ref.png', kind: 'image' } };
    const chat = { id: 'chat', type: 'TextChat', data: {} };
    const preview = { id: 'preview', type: 'ImagePreview', data: {} };
    const state = { nodes: new Map([source, chat, preview].map(node => [node.id, node])), connections: [], groups: [], models: [], providers: [] };
    const edge = findAssetKitConnection(state, source, chat);
    assert.equal(edge?.to.port, 'referenceImages');
    assert.equal(findAssetKitConnection(state, source, preview)?.to.port, 'image');
    state.groups = [{ id: 'g', collapsed: true, nodeIds: ['preview'] }];
    assert.equal(findAssetKitConnection(state, source, preview), null);
    state.groups = [];
    state.connections = [{ id: 'existing', from: { nodeId: 'other', port: 'image' }, to: { nodeId: 'preview', port: 'image' }, type: 'image' }];
    assert.equal(findAssetKitConnection(state, source, preview), null);
});
