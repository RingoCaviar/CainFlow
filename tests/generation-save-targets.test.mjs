import { bindFixtureModels } from './fixtures/model-api/consumer.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

import { prepareGenerationSaveTargets } from '../js/features/execution/generation-save-targets.js';
import { createExecutionCoreApi } from '../js/features/execution/execution-core.js';
import { createWorkflowRunnerApi } from '../js/features/execution/workflow-runner.js';
import { createNodeLifecycleApi } from '../js/nodes/node-lifecycle.js';
import { createNodeSerializer } from '../js/nodes/node-serializer.js';
import { imageSaveNode } from '../js/nodes/types/image-save.js';
import { createWorkflowManagerApi } from '../js/features/workflow/workflow-manager.js';
import { projectCanvasRunScope } from '../js/features/ui/canvas-run-scope.js';

const noop = () => {};
const element = () => ({
    style: {}, dataset: {},
    classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
    querySelector: () => null, querySelectorAll: () => [],
    getBoundingClientRect: () => ({ width: 240 }), addEventListener: noop, remove: noop
});

function fixture(type = 'ImageGenerate') {
    const source = { id: 'generate', type, apiConfigId: 'model', providerId: 'provider', enabled: true, data: { prompt: '受控生成' }, el: element(), x: 0, y: 0, width: 240 };
    const state = {
        nodes: new Map([[source.id, source]]), connections: [],
        providers: [{ id: 'provider', endpoint: 'https://controlled.test/v1', apikey: 'fixture' }],
        models: [{ id: 'model', modelId: 'controlled', protocol: type === 'VideoGenerate' ? 'veo-openai' : 'openai', taskType: type === 'VideoGenerate' ? 'video' : 'image', providerIds: ['provider'] }],
        selectedNodes: new Set(), canvas: { zoom: 1, x: 0, y: 0 }, requestTimeoutEnabled: false
    };
    bindFixtureModels(state);
    const documentRef = {
        defaultView: { requestAnimationFrame: (callback) => callback() },
        getElementById: (id) => id === 'generate-prompt' ? { value: '受控生成' } : null,
        querySelectorAll: () => []
    };
    const nodeConfigs = {
        ImageGenerate: { title: '图片生成', outputs: [{ name: 'image', type: 'image' }] },
        VideoGenerate: { title: '视频生成', outputs: [{ name: 'video', type: 'video' }] },
        ImageSave: imageSaveNode
    };
    const directorySaves = [];
    const core = createExecutionCoreApi({
        state, nodeConfigs, documentRef, windowRef: {}, showToast: noop,
        syncImageSaveNode: async () => {}, refreshDependentImageResizePreviews: async () => {},
        autoSaveToDir: async (nodeId, payload) => directorySaves.push({ nodeId, payload })
    });
    const changes = [];
    let saved = 0;
    let nextId = 0;
    const prepare = (runInput, options = {}) => prepareGenerationSaveTargets({
        state, runInput,
        normalizeRunOptions: core.normalizeRunOptions, resolveExecutionPlan: core.resolveExecutionPlan,
        addNode(nodeType, x, y, restoreData) {
            const id = `auto-${++nextId}`;
            state.nodes.set(id, { id, type: nodeType, x, y, data: {}, el: element(), ...restoreData });
            return id;
        },
        generateId: () => String(++nextId), onConnectionsChanged: (change) => changes.push(change),
        scheduleSave: () => { saved += 1; }, ...options
    });
    const connect = (id, { enabled = true, automatic = false, targetType = 'ImageSave', missing = false } = {}) => {
        if (!missing) state.nodes.set(id, {
            id, type: targetType, enabled, autoAddedForGeneration: automatic,
            data: {}, el: element(), x: 320, y: 0
        });
        const port = type === 'ImageGenerate' ? 'image' : 'video';
        state.connections.push({ id: `to-${id}`, type: port,
            from: { nodeId: source.id, port, type: port }, to: { nodeId: id, port, type: port } });
    };
    return { state, source, documentRef, nodeConfigs, core, prepare, connect, changes, directorySaves, get saved() { return saved; } };
}

test('run scope preview follows fixed results, disabled inputs, and legacy save targets in the execution plan', () => {
    const f = fixture();
    const { state, core } = f;
    f.connect('automatic-save', { automatic: true });
    state.nodes.set('fixed-text', { id: 'fixed-text', type: 'TextChat', isSucceeded: true, data: { text: '固定结果' } });
    state.nodes.set('disabled-input', { id: 'disabled-input', type: 'ImageImport', enabled: false });
    state.nodes.set('external-image', { id: 'external-image', type: 'ImageImport' });
    const getElementById = f.documentRef.getElementById;
    f.documentRef.getElementById = id => id === 'fixed-text-fixed' ? { checked: true } : getElementById(id);
    function connect(sourceId, fromPort, toPort) {
        state.connections.push({ id: sourceId, from: { nodeId: sourceId, port: fromPort }, to: { nodeId: 'generate', port: toPort } });
    }
    connect('fixed-text', 'text', 'prompt');
    connect('disabled-input', 'image', 'referenceImages');
    connect('external-image', 'image', 'referenceImages');
    const project = input => projectCanvasRunScope({ state, plan: core.resolveExecutionPlan(f.prepare(input)),
        isFixedTextChatWithCachedResult: core.isFixedTextChatWithCachedResult });
    const selected = project({ mode: 'selected-only', selectedNodeIds: ['generate'] });
    assert.deepEqual([...selected.runIds], ['generate', 'automatic-save']);
    assert.deepEqual([...selected.reusedIds], ['fixed-text', 'external-image']);
    assert.deepEqual([...selected.routes], [['fixed-text', 'reuse'], ['external-image', 'reuse'], ['to-automatic-save', 'run']]);
    const upstream = project({ mode: 'target-node', targetNodeId: 'generate' });
    assert.deepEqual([...upstream.runIds], ['external-image', 'generate', 'automatic-save']);
    assert.deepEqual([...upstream.reusedIds], ['fixed-text']);
    assert.equal(upstream.routes.get('external-image'), 'run');
    assert.equal(upstream.routes.has('disabled-input'), false);
    assert.deepEqual([...project({ mode: 'target-node', targetNodeId: 'fixed-text' }).runIds], ['fixed-text']);
    state.connections.push({ id: 'chat-reference', from: { nodeId: 'external-image', port: 'image' },
        to: { nodeId: 'fixed-text', port: 'referenceImages' } });
    for (const targetNodeIds of [['generate', 'fixed-text'], ['fixed-text', 'generate']]) {
        const input = { mode: 'target-node', targetNodeIds };
        const plan = core.resolveExecutionPlan(f.prepare(input));
        assert.deepEqual(plan.executionOrder.filter(id => state.nodes.get(id).enabled !== false),
            ['external-image', 'fixed-text', 'generate', 'automatic-save']);
        assert.deepEqual([...project(input).runIds], ['external-image', 'fixed-text', 'generate', 'automatic-save']);
        assert.equal(project(input).routes.get('chat-reference'), 'run');
    }
    assert.equal(core.resolveExecutionPlan({ mode: 'target-node', targetNodeIds: ['generate', 'removed'] }), null);
    const chatOnly = { mode: 'selected-only', selectedNodeIds: ['fixed-text'] };
    assert.deepEqual([...project(chatOnly).reusedIds], ['fixed-text']);
    const refresh = project({ ...chatOnly, refreshTextChatNodeId: 'fixed-text' });
    assert.deepEqual([...refresh.runIds], ['fixed-text']);
    assert.deepEqual([...refresh.reusedIds], ['external-image']);
    assert.equal(refresh.routes.get('chat-reference'), 'reuse');
    state.connections.find(edge => edge.id === 'external-image').to.port = 'mask';
    const rebound = project({ mode: 'selected-only', selectedNodeIds: ['generate'] });
    assert.notEqual(rebound.scopeKey, selected.scopeKey, 'a reassigned port changes the confirmed plan even if the edge id is retained');
});

for (const type of ['ImageGenerate', 'VideoGenerate']) {
    for (const mode of ['all', 'selected-only', 'target-node']) {
        test(`${mode} ${type} passes the generated batch through a legacy save without exporting twice`, async () => {
            const f = fixture(type);
            f.connect('existing-save', { automatic: true });
            const input = { mode, selectedNodeIds: ['generate'], targetNodeId: 'generate' };
            const prepared = f.prepare(input);
            const [saveId] = prepared.includedAutoSaveNodeIds;
            assert.ok(saveId);
            assert.equal(f.state.nodes.get(saveId).autoAddedForGeneration, true);
            assert.equal(f.saved, 0);
            assert.equal(f.changes.length, 0);
            const executed = [];
            let saveInput;
            const images = ['data:image/png;base64,AAAA', 'data:image/png;base64,BBBB'];
            const videos = [{ url: 'first.mp4' }, { url: 'second.mp4' }];
            const runner = createWorkflowRunnerApi({
                state: f.state, nodeConfigs: f.nodeConfigs, documentRef: f.documentRef, confirmRef: () => true,
                normalizeRunOptions: f.core.normalizeRunOptions, resolveExecutionPlan: f.core.resolveExecutionPlan,
                getCachedOutputValue: f.core.getCachedOutputValue,
                executeNode: async (node, inputs) => {
                    executed.push(node.id);
                    if (node.id === 'generate') {
                        if (type === 'ImageGenerate') node.data.imageList = images;
                        else { node.data.videos = videos; node.data.video = videos[0]; }
                    } else {
                        saveInput = inputs;
                        return f.core.executeNode(node, inputs);
                    }
                },
                showToast: noop, addLog: noop, scheduleSave: noop, updatePortStyles: noop,
                getAbortMessage: () => '', playNotificationSound: noop
            });
            const result = await runner.runWorkflow(prepared);
            assert.equal(result.reason, 'finished', JSON.stringify([...f.state.nodes.values()].map((node) => node.executionFailure)));
            assert.deepEqual(executed, ['generate', saveId]);
            assert.deepEqual(type === 'ImageGenerate' ? saveInput.image : saveInput.video, type === 'ImageGenerate' ? images : videos);
            assert.deepEqual(f.directorySaves, [], 'retired Save nodes only pass media through');
            const retryInput = f.prepare(input);
            assert.deepEqual(retryInput.includedAutoSaveNodeIds, [saveId]);
            assert.equal((await runner.runWorkflow(retryInput)).reason, 'finished');
            assert.deepEqual(f.directorySaves, [], 'retry must not export through a retired Save node');
            assert.equal(f.state.nodes.size, 2);
            assert.equal(f.saved, 0);
        });
    }
}

for (const type of ['ImageGenerate', 'VideoGenerate']) {
    for (const mode of ['all', 'selected-only', 'target-node']) {
        test(`${mode} ${type} does not add or recreate save nodes on repeat`, () => {
            const f = fixture(type);
            const input = { mode, selectedNodeIds: ['generate'], targetNodeId: 'generate' };
            for (let attempt = 0; attempt < 2; attempt += 1) {
                const prepared = f.prepare(input);
                assert.deepEqual(prepared.includedAutoSaveNodeIds, []);
                assert.deepEqual(f.core.resolveExecutionPlan(prepared).executionOrder, ['generate']);
                assert.equal(f.state.nodes.size, 1);
                assert.equal(f.state.connections.length, 0);
                assert.equal(f.saved, 0);
                assert.equal(f.changes.length, 0);
            }
        });
    }
}

test('disabled and missing downstream nodes remain unchanged without replacement saves', () => {
    const f = fixture();
    f.connect('disabled', { enabled: false, automatic: true });
    f.connect('missing', { missing: true });
    const prepared = f.prepare({ mode: 'selected-only', selectedNodeIds: ['generate'] });
    assert.deepEqual(prepared.includedAutoSaveNodeIds, []);
    assert.equal(f.state.nodes.get('disabled').enabled, false);
    assert.equal(f.state.nodes.size, 2);
    assert.equal(f.state.connections.length, 2);
});

test('any enabled downstream node prevents creation without adding unrelated nodes to a selected run', () => {
    const f = fixture();
    f.connect('disabled', { enabled: false });
    f.connect('manual-save');
    f.connect('transform', { targetType: 'ImageResize' });
    const prepared = f.prepare({ mode: 'selected-only', selectedNodeIds: ['generate'] });
    assert.deepEqual(prepared.includedAutoSaveNodeIds, []);
    assert.equal(f.saved, 0);
    assert.deepEqual(f.core.resolveExecutionPlan(prepared).executionOrder, ['generate']);
});

test('preparation leaves out-of-scope and disabled generators unchanged', () => {
    const f = fixture();
    f.state.nodes.set('other', { ...f.source, id: 'other', data: {}, x: 700 });
    f.prepare({ mode: 'selected-only', selectedNodeIds: ['generate'] });
    assert.equal(f.state.connections.some((c) => c.from.nodeId === 'other'), false);
    f.source.enabled = false;
    const prepared = f.prepare({ mode: 'selected-only', selectedNodeIds: ['generate'] });
    assert.deepEqual(prepared.includedAutoSaveNodeIds, []);
    assert.equal(f.saved, 0);
});

test('scope extensions reject manual, disabled, disconnected and wrong-port save targets', () => {
    const f = fixture();
    f.connect('valid', { automatic: true });
    f.connect('manual');
    f.connect('disabled', { automatic: true, enabled: false });
    f.connect('wrong-port', { automatic: true });
    f.state.connections.at(-1).to.port = 'video';
    f.state.nodes.set('disconnected', { id: 'disconnected', type: 'ImageSave', enabled: true, autoAddedForGeneration: true });
    const plan = f.core.resolveExecutionPlan({ mode: 'selected-only', selectedNodeIds: ['generate'],
        includedAutoSaveNodeIds: ['valid', 'manual', 'disabled', 'wrong-port', 'disconnected'] });
    assert.deepEqual(plan.executionOrder, ['generate', 'valid']);
});

test('workflow activation invalidates preparation before it mutates nodes or connections', () => {
    const f = fixture();
    assert.throws(() => f.prepare(null, { isWorkflowCurrent: () => false }), /工作流已切换/);
    assert.equal(f.state.nodes.size, 1);
    assert.equal(f.state.connections.length, 0);
});

test('an already running node in the run scope prevents preparation from changing any graph branch', () => {
    const f = fixture();
    f.state.nodes.set('other', { ...f.source, id: 'other', type: 'TextChat', data: {}, x: 700 });
    f.state.runningNodeIds = new Set(['other']);
    assert.throws(() => f.prepare(), /仍在运行/);
    assert.equal(f.state.nodes.size, 2);
    assert.equal(f.state.connections.length, 0);
    assert.equal(f.saved, 0);
});

test('merging a run preserves existing saves and the editor’s latest position, manual size and auto reset', async () => {
    const f = fixture();
    f.connect('existing-save', { automatic: true });
    Object.assign(f.state, { workflowTabs: [], workflowOrder: [], workflowFolders: [] });
    const serializer = createNodeSerializer({ state: f.state, documentRef: f.documentRef });
    const manager = createWorkflowManagerApi({
        state: f.state, nodeSerializer: serializer, viewportApi: { updateCanvasTransform: noop },
        addNode: noop, updateAllConnections: noop, updatePortStyles: noop, scheduleSave: noop, showToast: noop,
        panelManager: {}, prepareDetachedEditorView: async () => ({ async commit() { return true; } }),
        documentRef: f.documentRef, windowRef: { innerWidth: 0, innerHeight: 0 },
        localStorageRef: { getItem: () => null, setItem: noop }
    });
    await manager.activateRestoredWorkflowState({
        workflowTabs: [{ workflowId: 'workflow-a', name: 'A', data: {
            workflowId: 'workflow-a', nodes: serializer.serializeNodes(), connections: []
        } }], activeWorkflowId: 'workflow-a', activeWorkflowName: 'A'
    });
    const prepared = f.prepare({ mode: 'selected-only', selectedNodeIds: ['generate'] });
    const [saveId] = prepared.includedAutoSaveNodeIds;
    const snapshot = manager.getActiveWorkflowSnapshot();
    assert.equal(snapshot.nodes.find((node) => node.id === saveId).autoAddedForGeneration, true);
    assert.equal(snapshot.connections[0].to.nodeId, saveId);
    const runtimeNode = snapshot.nodes.find((node) => node.id === 'generate');
    runtimeNode.lastDuration = 1200;
    Object.assign(runtimeNode, { width: 340, height: 230, userResized: true, textareaHeights: { prompt: 140, manual: true } });
    f.source.x = 180;
    f.source.y = -90;
    Object.assign(f.source, { width: 450, height: 320, userResized: true });
    const mergeOptions = {
        mergeRunResults: true, mergeWithCanvas: true,
        baseNodeIds: new Set(snapshot.nodes.map((node) => node.id)),
        baseConnectionIds: new Set(snapshot.connections.map((connection) => connection.id)),
        mergeNodeIds: new Set(f.core.resolveExecutionPlan(prepared).nodeIds)
    };
    manager.updateWorkflowTabDataById('workflow-a', snapshot, mergeOptions);
    const nextSnapshot = manager.getWorkflowTabSnapshot('A');
    assert.ok(nextSnapshot.nodes.some((node) => node.id === saveId));
    assert.equal(nextSnapshot.connections[0].to.nodeId, saveId);
    const mergedNode = nextSnapshot.nodes.find((node) => node.id === 'generate');
    assert.equal(mergedNode.lastDuration, runtimeNode.lastDuration);
    assert.deepEqual([mergedNode.x, mergedNode.y], [180, -90]);
    assert.deepEqual([mergedNode.width, mergedNode.height, mergedNode.userResized], [450, 320, true]);
    assert.equal(Object.hasOwn(mergedNode, 'textareaHeights'), false);

    Object.assign(f.source, { width: 410, height: 195, userResized: false });
    manager.updateWorkflowTabDataById('workflow-a', snapshot, mergeOptions);
    const reset = manager.getWorkflowTabSnapshot('A').nodes.find(node => node.id === 'generate');
    assert.deepEqual([reset.width, reset.height, reset.userResized], [410, null, false]);
    assert.equal(Object.hasOwn(reset, 'textareaHeights'), false);
});

test('automatic-save identity survives real node serialization and restoration', () => {
    const f = fixture();
    f.connect('existing-save', { automatic: true });
    const prepared = f.prepare({ mode: 'selected-only', selectedNodeIds: ['generate'] });
    const [saveId] = prepared.includedAutoSaveNodeIds;
    const serializer = createNodeSerializer({ state: f.state, documentRef: f.documentRef });
    const saved = serializer.serializeNodes().find((node) => node.id === saveId);
    assert.equal(saved.autoAddedForGeneration, true);
    const nodesLayer = { appendChild: noop };
    const documentRef = {
        defaultView: { setTimeout: (callback) => { callback(); return 0; }, clearTimeout: noop, requestAnimationFrame: (callback) => callback() },
        createElement: element, getElementById: () => null, querySelectorAll: () => []
    };
    f.state.nodes.delete(saveId);
    const lifecycle = createNodeLifecycleApi({
        state: f.state, nodeConfigs: f.nodeConfigs, nodesLayer, documentRef,
        createNodeMarkup: () => '', generateId: () => 'unused', bindNodeInteractions: noop,
        pushHistory: noop, scheduleSave: noop, showToast: noop, updateAllConnections: noop, updatePortStyles: noop,
        getCacheSidebarActive: () => false, updateCacheUsage: noop, getImageAsset: async () => null,
        getImageAssetList: async () => []
    });
    lifecycle.addNode('ImageSave', saved.x, saved.y, saved, true);
    assert.equal(f.state.nodes.get(saveId).autoAddedForGeneration, true);
    assert.deepEqual(f.prepare({ mode: 'selected-only', selectedNodeIds: ['generate'] }).includedAutoSaveNodeIds, [saveId]);
    assert.equal(f.saved, 0);
});
