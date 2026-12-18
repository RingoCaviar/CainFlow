import test from 'node:test';
import assert from 'node:assert/strict';
import { createCainflowAppActions } from '../js/features/canvas-mcp/cainflow-app-actions.js';
import { parseAgentAppRequest, runAgentAppRequest } from '../js/features/prompt-agent/prompt-agent-app-actions.js';

const id = 'a'.repeat(32);
const context = { workflowId: 'workflow' };
const checkpoint = { id, name: '里程碑', kind: 'auto_safety', createdAt: 1700000000000, description: '版本说明',
    summary: { nodeCount: 2, connectionCount: 1, groupCount: 1, noteCount: 0, resultCount: 1 },
    diff: { added: 3, removed: 1, changed: 2 } };

test('snapshot requests use local scope and restore can only prepare a confirmation', async () => {
    let restores = 0;
    const calls = [];
    const actions = createCainflowAppActions({
        snapshotApi: () => ({
            dispatch: async (method, args, scope) => {
                calls.push({ method, args, workflowId: scope.context.workflowId });
                if (method === 'list_snapshots') return { snapshots: [checkpoint], total: 1, nextOffset: null };
                if (method === 'create_snapshot') return checkpoint;
                if (method === 'derive_snapshot') return { workflowId: 'copy', name: args.name };
                return { ...checkpoint, apply: async current => { if (!current()) throw new Error('stale'); restores++; return {}; } };
            }
        })
    });
    const command = text => runAgentAppRequest(parseAgentAppRequest(text), actions, { context });
    const listed = await command('列出工作流快照');
    assert.match(listed, new RegExp(id));
    assert.match(listed, /自动保护/);
    assert.match(listed, /版本说明/);
    assert.match(listed, /1 个分组/);
    assert.match(await command('创建工作流快照「里程碑」'), /里程碑/);
    assert.match(await command('基于工作流快照 ID ' + id + ' 新建副本「独立」'), /独立/);
    const result = await command('直接恢复工作流快照 ID ' + id);
    assert.equal(restores, 0);
    assert.deepEqual(result.snapshotPreview.diff, checkpoint.diff);
    await assert.rejects(result.snapshotPreview.apply(() => false));
    await result.snapshotPreview.apply(() => true);
    assert.equal(restores, 1);
    assert.equal(calls.every(call => call.workflowId === 'workflow'), true);
    await assert.rejects(actions.dispatch('restore_snapshot', { snapshotId: id }, { context }));
    assert.equal(actions.supports('delete_snapshot'), false);
    assert.equal(actions.supports('update_snapshot'), false);
    assert.equal(parseAgentAppRequest('创建工作流快照怎么做'), null);
});
