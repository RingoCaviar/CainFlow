import assert from 'node:assert/strict';
import test from 'node:test';

import { createWorkflowDesk } from '../js/features/workflow/workflow-desk.js';
import { createWorkflowRuntimeManager } from '../js/features/workflow/workflow-runtime-manager.js';
import { createMediaControllerApi } from '../js/features/media/media-controller.js';

function element(value = '') {
    return { value, textContent: '', innerHTML: '', disabled: true, className: '', style: {}, classList: { add() {}, remove() {}, toggle() {} }, querySelector: () => null, querySelectorAll: () => [] };
}

test('runWorkflowInContext projects the latest running video task over stale visible information', async () => {
    let finishRun;
    const pendingRun = new Promise((resolve) => { finishRun = resolve; });
    const visibleNode = { id: 'video', type: 'VideoGenerate', enabled: true, data: { videoId: 'old-task', videoStatusText: '旧任务' }, el: element() };
    const runtimeNode = { id: 'video', type: 'VideoGenerate', enabled: true, data: {} };
    const recovery = { open: false };
    const elements = new Map([
        ['video-video-status', element()],
        ['video-response', element()],
        ['video-resume-video-id', element('old-task')],
        ['video-resume-video', element()],
        ['video-video-recovery', recovery]
    ]);
    const state = { nodes: new Map([[visibleNode.id, visibleNode]]), connections: [], selectedNodes: new Set(), runningNodeIds: new Set(), runningNodeCancelHandlers: new Map(), providers: [], models: [], nodeDefaults: {} };
    let runtimeManager;
    const workflowDesk = createWorkflowDesk({
        resolveSelection: async (selection) => selection,
        prepareEditorView: async () => ({ async commit() { return true; } }),
        mutateWorkflow: async () => ({ ok: true })
    });
    runtimeManager = createWorkflowRuntimeManager({
        state,
        nodeConfigs: { VideoGenerate: { title: '视频生成' } },
        getWorkflowManagerApi: () => ({
            getActiveWorkflow: () => workflowDesk.snapshot().active,
            updateWorkflowTabDataById: () => true,
            projectWorkflowRunningStateById: () => true,
            setWorkflowRunResultById: () => true
        }),
        getWorkflowDesk: () => workflowDesk,
        confirmRef: () => true,
        scheduleSave: () => {}, showToast: () => {}, addLog: () => {},
        connectionProjection: { nodeAppearanceChanged() {}, nodeGeometryChanged() {} },
        documentRef: { getElementById: (id) => elements.get(id) || null, implementation: { createHTMLDocument: () => ({}) } },
        windowRef: { setInterval: () => 1, clearInterval() {} },
        createRunContext: ({ workflowId, workflowName }) => ({
            id: `${workflowId}:run`, workflowId, workflowName,
            state: { nodes: new Map([[runtimeNode.id, runtimeNode]]), runningNodeIds: new Set(), activeRunCount: 1 },
            activePlanNodeIds: new Set(), baseNodeIds: new Set([runtimeNode.id]), baseConnectionIds: new Set(),
            resolveExecutionPlan: () => ({ executionOrder: [runtimeNode.id], nodeIds: [runtimeNode.id] }),
            waitForImageRestores: async () => {},
            runner: {
                async runWorkflow() {
                    runtimeNode.data = { videoId: 'new-task', videoStatus: 'queued', videoStatusText: '轮询中：任务 new-task' };
                    runtimeManager.applyVisibleNodeRunState({ workflowId, workflowName }, { nodeId: runtimeNode.id, status: 'result-updated', running: true });
                    await pendingRun;
                },
                cancelRunningNode: () => true
            },
            serialize: () => ({ nodes: [], connections: [] }),
            dispose() {}
        })
    });
    await workflowDesk.show({ workflowId: 'workflow-video', label: 'Video' });

    assert.equal(await runtimeManager.runWorkflowInContext({ workflowId: 'workflow-video', workflowName: 'Video' }, { nodes: [{ id: 'video' }], connections: [] }), true);
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(visibleNode.data.videoId, 'new-task');
    assert.equal(elements.get('video-video-status').textContent, '轮询中：任务 new-task');
    assert.equal(elements.get('video-resume-video-id').value, 'new-task');
    assert.equal(elements.get('video-resume-video').disabled, false);
    assert.equal(recovery.open, true);
    recovery.open = false;
    runtimeNode.data.videoStatus = 'processing';
    runtimeManager.applyVisibleNodeRunState({ workflowId: 'workflow-video', workflowName: 'Video' }, { nodeId: runtimeNode.id, status: 'result-updated', running: true });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(visibleNode.data.videoStatus, 'processing');
    assert.equal(recovery.open, false);
    runtimeNode.data.mediaTaskBinding = {
        remoteTaskId: 'new-task', generation: 'completed', localStatus: 'interrupted',
        acquisition: 'failed', publication: 'pending'
    };
    runtimeManager.applyVisibleNodeRunState({ workflowId: 'workflow-video', workflowName: 'Video' }, { nodeId: runtimeNode.id, status: 'result-updated', running: true });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(recovery.open, true);
    assert.equal(elements.get('video-resume-video-id').value, 'new-task');
    assert.match(elements.get('video-video-status').textContent, /视频已生成.*恢复原任务.*无需再次生成/);
    finishRun();
});

test('background image-generation projection preserves the generated Media asset reference', async () => {
    let finishRun;
    const pendingRun = new Promise((resolve) => { finishRun = resolve; });
    let finishMediaWrite;
    const pendingMediaWrite = new Promise((resolve) => { finishMediaWrite = resolve; });
    let disposed = false;
    const visibleNode = { id: 'image', type: 'ImageGenerate', enabled: true, data: {}, el: element() };
    const runtimeNode = {
        id: 'image', type: 'ImageGenerate', enabled: true,
        data: { imageList: ['generated-image'], imageCount: 1, imageAssetKey: 'image', imageResultPersistence: 'transient' },
        imageData: 'generated-image', imageDataList: ['generated-image']
    };
    const state = { nodes: new Map([[visibleNode.id, visibleNode]]), connections: [], selectedNodes: new Set(), runningNodeIds: new Set(), runningNodeCancelHandlers: new Map(), providers: [], models: [], nodeDefaults: {} };
    const workflowDesk = createWorkflowDesk({
        resolveSelection: async (selection) => selection,
        prepareEditorView: async () => ({ async commit() { return true; } }),
        mutateWorkflow: async () => ({ ok: true })
    });
    let runtimeManager;
    runtimeManager = createWorkflowRuntimeManager({
        state,
        nodeConfigs: { ImageGenerate: { title: '图片生成' } },
        getWorkflowManagerApi: () => ({
            getActiveWorkflow: () => workflowDesk.snapshot().active,
            updateWorkflowTabDataById: () => true,
            projectWorkflowRunningStateById: () => true,
            setWorkflowRunResultById: () => true
        }),
        getWorkflowDesk: () => workflowDesk,
        confirmRef: () => true,
        scheduleSave: () => {}, showToast: () => {}, addLog: () => {},
        connectionProjection: { nodeAppearanceChanged() {}, nodeGeometryChanged() {} },
        documentRef: { getElementById: () => null, implementation: { createHTMLDocument: () => ({}) } },
        windowRef: { setInterval: () => 1, clearInterval() {} },
        createRunContext: ({ workflowId, workflowName }) => ({
            id: `${workflowId}:run`, workflowId, workflowName,
            state: { nodes: new Map([[runtimeNode.id, runtimeNode]]), runningNodeIds: new Set(), activeRunCount: 1 },
            activePlanNodeIds: new Set(), baseNodeIds: new Set([runtimeNode.id]), baseConnectionIds: new Set(),
            resolveExecutionPlan: () => ({ executionOrder: [runtimeNode.id], nodeIds: [runtimeNode.id] }),
            waitForImageRestores: async () => {},
            waitForPendingImageAssetSaves: () => pendingMediaWrite,
            runner: {
                async runWorkflow() {
                    runtimeManager.applyVisibleNodeRunState({ workflowId, workflowName }, { nodeId: runtimeNode.id, status: 'result-updated', running: true });
                    await pendingRun;
                },
                cancelRunningNode: () => true
            },
            serialize: () => ({ nodes: [], connections: [] }),
            dispose() { disposed = true; }
        })
    });
    await workflowDesk.show({ workflowId: 'workflow-image', label: 'Image' });

    assert.equal(await runtimeManager.runWorkflowInContext({ workflowId: 'workflow-image', workflowName: 'Image' }, { nodes: [{ id: 'image' }], connections: [] }), true);
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepEqual(visibleNode.data.imageList, ['generated-image']);
    assert.equal(visibleNode.data.mediaAssetKeys, undefined);
    finishRun();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(disposed, false);
    runtimeNode.data.imageAssetKey = 'media:image';
    runtimeNode.data.mediaAssetKeys = ['media:image'];
    runtimeNode.data.imageAssetReady = true;
    delete runtimeNode.data.imageResultPersistence;
    finishMediaWrite();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(visibleNode.data.imageAssetKey, 'media:image');
    assert.deepEqual(visibleNode.data.mediaAssetKeys, ['media:image']);
    assert.equal(disposed, true);
});

test('background save-node projection publishes its complete ordered video batch', async () => {
    let finishRun;
    const pendingRun = new Promise((resolve) => { finishRun = resolve; });
    const videos = [
        { id: 'first', url: 'first.mp4', assetKey: 'media:first' },
        { id: 'second', url: 'second.mp4', assetKey: 'media:second' }
    ];
    const visibleNode = { id: 'save', type: 'ImageSave', enabled: true, data: {}, el: element() };
    const runtimeNode = { id: 'save', type: 'ImageSave', enabled: true, data: { videos, video: videos[1] } };
    const state = { nodes: new Map([[visibleNode.id, visibleNode]]), connections: [], selectedNodes: new Set(), runningNodeIds: new Set(), runningNodeCancelHandlers: new Map(), providers: [], models: [], nodeDefaults: {} };
    const documentRef = { getElementById: () => null, querySelectorAll: () => [], addEventListener() {} };
    const windowRef = { setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {}, requestAnimationFrame: () => 1 };
    const media = createMediaControllerApi({ state, getNodeById: id => state.nodes.get(id), documentRef, windowRef,
        showToast() {}, scheduleSave() {}, estimateDataUrlSize: () => 0 });
    const workflowDesk = createWorkflowDesk({
        resolveSelection: async (selection) => selection,
        prepareEditorView: async () => ({ async commit() { return true; } }),
        mutateWorkflow: async () => ({ ok: true })
    });
    let runtimeManager;
    runtimeManager = createWorkflowRuntimeManager({
        state,
        nodeConfigs: { ImageSave: { title: '保存' } },
        getWorkflowManagerApi: () => ({
            getActiveWorkflow: () => workflowDesk.snapshot().active,
            updateWorkflowTabDataById: () => true,
            projectWorkflowRunningStateById: () => true,
            setWorkflowRunResultById: () => true
        }),
        getWorkflowDesk: () => workflowDesk,
        syncImageSaveNode: media.syncImageSaveNode,
        confirmRef: () => true,
        scheduleSave: () => {}, showToast: () => {}, addLog: () => {},
        connectionProjection: { nodeAppearanceChanged() {}, nodeGeometryChanged() {} },
        documentRef,
        windowRef,
        createRunContext: ({ workflowId, workflowName }) => ({
            id: `${workflowId}:run`, workflowId, workflowName,
            state: { nodes: new Map([[runtimeNode.id, runtimeNode]]), runningNodeIds: new Set(), activeRunCount: 1 },
            activePlanNodeIds: new Set(), baseNodeIds: new Set([runtimeNode.id]), baseConnectionIds: new Set(),
            resolveExecutionPlan: () => ({ executionOrder: [runtimeNode.id], nodeIds: [runtimeNode.id] }),
            waitForImageRestores: async () => {},
            runner: {
                async runWorkflow() {
                    runtimeManager.applyVisibleNodeRunState({ workflowId, workflowName }, { nodeId: runtimeNode.id, status: 'result-updated', running: true });
                    await pendingRun;
                },
                cancelRunningNode: () => true
            },
            serialize: () => ({ nodes: [], connections: [] }),
            dispose() {}
        })
    });
    await workflowDesk.show({ workflowId: 'workflow-save', label: 'Save' });

    assert.equal(await runtimeManager.runWorkflowInContext({ workflowId: 'workflow-save', workflowName: 'Save' }, { nodes: [{ id: 'save' }], connections: [] }), true);
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepEqual(visibleNode.data.videos, videos, 'the visible media consumer receives both videos in their original order');
    assert.deepEqual(visibleNode.data.video, videos[1]);
    finishRun();
});
