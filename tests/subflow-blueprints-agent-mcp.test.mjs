import test from 'node:test';
import assert from 'node:assert/strict';
import { createSavedCanvasDocument } from '../js/features/canvas-mcp/saved-canvas-document.js';
import { createCainflowAppActions } from '../js/features/canvas-mcp/cainflow-app-actions.js';
import { parseAgentAppRequest, runAgentAppRequest } from '../js/features/prompt-agent/prompt-agent-app-actions.js';
import { expandSubflowBlueprintGraph } from '../js/features/subflow-blueprints/subflow-blueprint-model.js';

const blueprint = {
    id: 'bp_123456789abc', name: '精修', tags: ['人像', 'token=secret'], description: '来源 C:\\private\\hero.png',
    graph: {
        nodes: [
            { id: 'a', type: 'ImageImport', importMode: 'original', fileImport: { name: 'hero.png', kind: 'image' } },
            { id: 'b', type: 'ImageGenerate', customTitle: 'sk-secret', prompt: 'Bearer secret',
                apiConfigId: 'missing', providerId: 'missing', apiKey: 'secret' }
        ],
        connections: [{ from: { nodeId: 'a', port: 'image' }, to: { nodeId: 'b', port: 'image' } }],
        groups: [{ id: 'g', title: '/private/home', nodeIds: ['a', 'b'], noteIds: ['n'] }],
        notes: [{ id: 'n', text: 'secret', groupId: 'g' }]
    }
};
const scope = { workflowId: 'workflow', revision: 'r1' };
function savedCanvas(record = blueprint) {
    return createSavedCanvasDocument({
        document: { workflowId: scope.workflowId, nodes: [], connections: [] }, revision: scope.revision,
        async rpc(method, args) {
            if (method === 'listBlueprints') return { blueprints: [record], total: 2, nextOffset: 1 };
            if (method === 'getBlueprint' && args.blueprintId === record.id) return record;
            throw new Error('Unexpected RPC ' + method);
        }
    });
}

test('blueprint discovery exposes paginated summaries and topology without raw node or note data', async () => {
    const canvas = savedCanvas();
    const { result: page } = await canvas.dispatch('list_blueprints', { query: '精修', tag: '人像', limit: 1 });
    assert.equal(page.nextOffset, 1);
    assert.equal(page.blueprints[0].name, '精修');
    assert.equal(page.blueprints[0].summary.nodeCount, 2);
    assert.equal(page.blueprints[0].graph, undefined);
    const { result: detail } = await canvas.dispatch('get_blueprint', { blueprintId: blueprint.id });
    assert.equal(detail.graph.nodes[1].type, 'ImageGenerate');
    assert.equal(detail.graph.connections[0].from.nodeId, detail.graph.nodes[0].id);
    assert.deepEqual(detail.graph.groups[0].nodeIds, detail.graph.nodes.map(node => node.id));
    assert.doesNotMatch(JSON.stringify([page, detail]), /secret|private|hero\.png/);
    await assert.rejects(canvas.dispatch('get_blueprint', { blueprintId: '../private' }));
    await assert.rejects(canvas.dispatch('list_blueprints', { limit: -1 }));
});

test('imported UUIDs remain addressable while metadata credentials and unregistered ports stay private', async () => {
    const record = structuredClone(blueprint);
    record.id = 'bc4c323b-ab7c-4de0-900e-230534a1a7da';
    record.name = 'Basic dXNlcjpwYXNz';
    record.tags = ['pwd=example', '授权 Authorization', '有效标签'];
    record.graph.connections[0].from.port = 'private-value';
    const canvas = savedCanvas(record);
    const { result: page } = await canvas.dispatch('list_blueprints');
    assert.equal(page.blueprints[0].id, record.id);
    const { result: detail } = await canvas.dispatch('get_blueprint', { blueprintId: record.id });
    assert.deepEqual(detail.tags, ['有效标签']);
    assert.doesNotMatch(JSON.stringify([page, detail]), /dXNlcjpwYXNz|example|private-value/);
    await assert.rejects(canvas.dispatch('insert_blueprint', { ...scope, blueprintId: record.id }), /端口/);
    assert.equal((await canvas.dispatch('read_canvas', scope)).result.totalNodes, 0);
});

test('asking how to save a blueprint never triggers an immediate write', () => {
    assert.equal(parseAgentAppRequest('把选中节点保存为工作流片段怎么做'), null);
    assert.equal(parseAgentAppRequest('把选中节点保存为工作流片段精修吗'), null);
});

test('local Agent resolves filters and selection, rejects overwrites and keeps previews non-mutating', async () => {
    const context = { workflowId: 'w', nodes: [{ id: 'a' }, { id: 'b' }], groups: [{ id: 'g', nodeIds: ['a', 'b'] }],
        summary: { selectedIds: ['a'] } };
    const inserted = [];
    const sources = [];
    const actions = createCainflowAppActions({ blueprintApi: () => ({
        listBlueprints: async ({ tag, query, offset }) => ({
            blueprints: tag === '人像' && query === '精修' && offset === 10 ? [blueprint] : [], total: 21, nextOffset: 20
        }),
        getBlueprint: async () => blueprint,
        saveSelectionAsBlueprint: async ({ source }) => { sources.push(source); return blueprint; },
        expandBlueprint: expandSubflowBlueprintGraph,
        applyBlueprint: expanded => inserted.push(...expanded.nodes)
    }) });
    const request = text => runAgentAppRequest(parseAgentAppRequest(text), actions, { context });
    const filtered = await request('列出工作流片段 关键词「精修」 标签「人像」 第 2 页');
    assert.match(filtered, /精修 · bp_/);
    assert.match(filtered, /关键词「精修」 标签「人像」 第 3 页/);
    assert.doesNotMatch(await request('查看工作流片段 ID ' + blueprint.id), /private|secret/);
    await request('把选中节点保存为工作流片段「单选」');
    await request('把分组 ID g 保存为工作流片段「整组」');
    assert.deepEqual(sources, [{ sourceKind: 'selection', selectedNodeIds: ['a'] }, { sourceKind: 'group', sourceGroupId: 'g' }]);
    for (const method of ['delete_blueprint', 'update_blueprint', 'overwrite_blueprint']) assert.equal(actions.supports(method), false);
    await assert.rejects(actions.dispatch('save_blueprint', { name: '替换', nodeIds: ['a'], blueprintId: blueprint.id }, { context }));
    assert.equal(parseAgentAppRequest('不要插入工作流片段 ID ' + blueprint.id), null);
    for (const verb of ['预览插入', '可以插入', '只预览', '']) {
        const preview = await request(verb + '工作流片段 ID ' + blueprint.id);
        assert.equal(preview.blueprintPreview.summary.nodeCount, 2);
        await assert.rejects(preview.blueprintPreview.apply(() => false));
    }
    assert.equal(inserted.length, 0);
    const result = await request('直接插入工作流片段 ID ' + blueprint.id);
    assert.equal(inserted.length, 2);
    assert.deepEqual(result.unboundFileNodeIds, [inserted[0].id]);
    assert.equal(result.degradedNodes[0].nodeId, inserted[1].id);
    assert.doesNotMatch(JSON.stringify(result), /private|secret/);
});
