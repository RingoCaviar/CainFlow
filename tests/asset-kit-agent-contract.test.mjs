import test from 'node:test';
import assert from 'node:assert/strict';
import { createCainflowAppActions } from '../js/features/canvas-mcp/cainflow-app-actions.js';
import { parseAgentAppRequest, runAgentAppRequest } from '../js/features/prompt-agent/prompt-agent-app-actions.js';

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
