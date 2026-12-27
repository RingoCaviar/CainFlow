import assert from 'node:assert/strict';
import test from 'node:test';

import { createWorkflowDesk } from '../js/features/workflow/workflow-desk.js';
import { createWorkflowRuntimeManager, serializeRuntimeNode } from '../js/features/workflow/workflow-runtime-manager.js';

function element(value = '') {
    return {
        value,
        textContent: '',
        innerHTML: '',
        disabled: true,
        className: '',
        style: {},
        dataset: {},
        classList: { add() {}, remove() {}, toggle() {} },
        querySelector: () => null,
        querySelectorAll: () => []
    };
}

test('background serialization preserves manual chat layout and omits measured auto image height', () => {
    const doc = {
        querySelectorAll: () => [],
        getElementById: id => id === 'chat-response' ? { style: { height: '210px' } } : null
    };
    const chat = serializeRuntimeNode({ id: 'chat', type: 'TextChat', width: 430, height: 320, userResized: true, data: {} }, doc);
    assert.deepEqual([chat.width, chat.height, chat.userResized], [430, 320, true]);
    assert.equal(chat.chatLayoutVersion, 3);
    assert.deepEqual(chat.textareaHeights, { response: 210 });
    const auto = serializeRuntimeNode({ id: 'image', type: 'ImageGenerate', width: 410, height: 360, data: {} }, doc);
    assert.deepEqual([auto.width, auto.height, auto.userResized], [410, null, false]);
});

test('runtime content projections refit every generation card type', async () => {
    for (const [type, data, elements] of [
        ['VideoGenerate', { videoId: 'task-1', videoStatus: 'queued', videoStatusText: '轮询状态更新后的较长说明' }, [
            ['node-video-status', element()], ['node-response', element()], ['node-resume-video-id', element()], ['node-resume-video', element()]
        ]],
        ['ImageGenerate', { imageTaskId: 'task-2', imageTaskStatus: 'queued', imageTaskStatusText: '图片异步状态更新后的较长说明' }, [
            ['node-image-async-status', element()], ['node-image-async-response', element()], ['node-resume-image-id', element()], ['node-resume-image', element()]
        ]],
        ['TextChat', { text: 'ignored' }, [
            ['node-response', element()]
        ]]
    ]) {
        let finishRun;
        const pendingRun = new Promise((resolve) => { finishRun = resolve; });
        const visibleNode = { id: 'node', type, enabled: true, data: {}, el: element() };
        const runtimeNode = { id: 'node', type, enabled: true, data };
        const state = { nodes: new Map([[visibleNode.id, visibleNode]]), connections: [], selectedNodes: new Set(), runningNodeIds: new Set(), runningNodeCancelHandlers: new Map(), providers: [], models: [], nodeDefaults: {} };
        const fittedNodeIds = [];
        const workflowDesk = createWorkflowDesk({
            resolveSelection: async (selection) => selection,
            prepareEditorView: async () => ({ async commit() { return true; } }),
            mutateWorkflow: async () => ({ ok: true })
        });
        let manager;
        manager = createWorkflowRuntimeManager({
            state,
            nodeConfigs: { [type]: { title: type } },
            getWorkflowManagerApi: () => ({ getActiveWorkflow: () => workflowDesk.snapshot().active, updateWorkflowTabDataById() {}, projectWorkflowRunningStateById() {}, setWorkflowRunResultById() {} }),
            getWorkflowDesk: () => workflowDesk,
            scheduleSave() {}, showToast() {}, addLog() {},
            fitNodeToContent: (nodeId) => fittedNodeIds.push(nodeId),
            connectionProjection: { nodeAppearanceChanged() {}, nodeGeometryChanged() {} },
            documentRef: { getElementById: (id) => new Map(elements).get(id) || null, implementation: { createHTMLDocument: () => ({}) } },
            windowRef: { requestAnimationFrame: (callback) => { callback(); return 1; }, setInterval: () => 1, clearInterval() {}, setTimeout: (callback) => { callback(); return 1; } },
            confirmRef: () => true,
            createRunContext: ({ workflowId, workflowName }) => ({
                id: `${workflowId}:run`, workflowId, workflowName,
                state: { nodes: new Map([[runtimeNode.id, runtimeNode]]), runningNodeIds: new Set(), activeRunCount: 1 },
                activePlanNodeIds: new Set(), baseNodeIds: new Set([runtimeNode.id]), baseConnectionIds: new Set(),
                resolveExecutionPlan: () => ({ executionOrder: [runtimeNode.id], nodeIds: [runtimeNode.id] }),
                waitForImageRestores: async () => {},
                runner: { async runWorkflow() { manager.applyVisibleNodeRunState({ workflowId, workflowName }, { nodeId: runtimeNode.id, status: 'result-updated', running: true }); await pendingRun; }, cancelRunningNode: () => true },
                serialize: () => ({ nodes: [], connections: [] }), dispose() {}
            })
        });
        await workflowDesk.show({ workflowId: `workflow-${type}`, label: type });
        await manager.runWorkflowInContext({ workflowId: `workflow-${type}`, workflowName: type }, { nodes: [{ id: 'node' }], connections: [] });
        await new Promise((resolve) => setImmediate(resolve));
        assert.deepEqual(fittedNodeIds, ['node'], `${type} should refit after its visible result changes`);
        if (type === 'TextChat') {
            const project = status => manager.applyVisibleNodeRunState({ workflowId: 'workflow-TextChat', workflowName: type }, { nodeId: 'node', status });
            project('running');
            runtimeNode.apiGenerationProgress = { completed: 1, total: 3 };
            project('result-updated');
            await new Promise(resolve => setImmediate(resolve));
            assert.deepEqual(visibleNode.apiGenerationProgress, { completed: 1, total: 3 });
            project('completed');
            assert.equal(visibleNode.apiGenerationProgress, undefined);
            project('running');
            runtimeNode.apiGenerationProgress = { completed: 0, total: 1 };
            project('result-updated');
            await new Promise(resolve => setImmediate(resolve));
            assert.equal(visibleNode.apiGenerationProgress, undefined);
            project('completed');
        }
        finishRun();
    }
});

test('running a workflow projects a ColorReset result into the visible preview', async () => {
    const image = 'data:image/png;base64,color-reset-result';
    const visibleNode = { id: 'color', type: 'ColorReset', enabled: true, data: {}, el: element() };
    const runtimeNode = {
        id: 'color', type: 'ColorReset', enabled: true,
        data: { image }, imageData: image, imageDataList: [image],
        colorResetPreviewData: image, colorResetPreviewMeta: { outputWidth: 1, outputHeight: 1 }
    };
    const state = {
        nodes: new Map([[visibleNode.id, visibleNode]]), connections: [], selectedNodes: new Set(),
        runningNodeIds: new Set(), runningNodeCancelHandlers: new Map(), providers: [], models: [], nodeDefaults: {}
    };
    const workflowDesk = createWorkflowDesk({
        resolveSelection: async (selection) => selection,
        prepareEditorView: async () => ({ async commit() { return true; } }),
        mutateWorkflow: async () => ({ ok: true })
    });
    const previewUpdates = [];
    let finishRun;
    const pendingRun = new Promise((resolve) => { finishRun = resolve; });
    let signalResultProjection;
    const resultProjectionStarted = new Promise((resolve) => { signalResultProjection = resolve; });
    let manager;
    manager = createWorkflowRuntimeManager({
        state,
        nodeConfigs: { ColorReset: { title: '复位颜色' } },
        getWorkflowManagerApi: () => ({
            getActiveWorkflow: () => workflowDesk.snapshot().active,
            updateWorkflowTabDataById() {}, projectWorkflowRunningStateById() {}, setWorkflowRunResultById() {}
        }),
        getWorkflowDesk: () => workflowDesk,
        scheduleSave() {}, showToast() {}, addLog() {}, fitNodeToContent() {},
        connectionProjection: { nodeAppearanceChanged() {}, nodeGeometryChanged() {} },
        restoreColorResetPreview: (...args) => previewUpdates.push(args),
        documentRef: { getElementById: () => null },
        windowRef: { requestAnimationFrame: (callback) => { callback(); return 1; }, setInterval: () => 1, clearInterval() {}, setTimeout: (callback) => { callback(); return 1; } },
        confirmRef: () => true,
        createRunContext: ({ workflowId, workflowName }) => ({
            id: `${workflowId}:run`, workflowId, workflowName,
            state: { nodes: new Map([[runtimeNode.id, runtimeNode]]), runningNodeIds: new Set(), activeRunCount: 1 },
            activePlanNodeIds: new Set(), baseNodeIds: new Set([runtimeNode.id]), baseConnectionIds: new Set(),
            resolveExecutionPlan: () => ({ executionOrder: [runtimeNode.id], nodeIds: [runtimeNode.id] }),
            waitForImageRestores: async () => {},
            runner: {
                async runWorkflow() {
                    manager.applyVisibleNodeRunState({ workflowId, workflowName }, { nodeId: runtimeNode.id, status: 'result-updated', running: true });
                    signalResultProjection();
                    await pendingRun;
                },
                cancelRunningNode: () => true
            },
            serialize: () => ({ nodes: [], connections: [] }), dispose() {}
        })
    });

    await workflowDesk.show({ workflowId: 'workflow-color', label: 'Color' });
    assert.equal(await manager.runWorkflowInContext({ workflowId: 'workflow-color', workflowName: 'Color' }, { nodes: [{ id: 'color' }], connections: [] }), true);
    await resultProjectionStarted;
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(visibleNode.imageData, image);
    assert.deepEqual(previewUpdates, [[runtimeNode.id, image, runtimeNode.colorResetPreviewMeta]]);
    finishRun();
});
