import { bindFixtureModels } from './fixtures/model-api/consumer.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

import { clearNodeExecutionFailure, createWorkflowRunnerApi, showNodeExecutionFailure } from '../js/features/execution/workflow-runner.js';

function createNodeElement() {
    return {
        classList: { add() {}, remove() {}, toggle() {} },
        querySelector: () => null,
        querySelectorAll: () => [],
        getBoundingClientRect: () => ({ width: 240 })
    };
}

test('a workflow cancellation during the start frame prevents execution without poisoning later runs', async () => {
    const node = { id: 'save', type: 'ImageSave', enabled: true, data: {}, el: createNodeElement() };
    const state = { nodes: new Map([[node.id,node]]), connections: [], selectedNodes: new Set(), requestTimeoutEnabled: false };
    let frame, calls = 0;
    const phases = [];
    const api = createWorkflowRunnerApi({ state, nodeConfigs: { ImageSave: { outputs: [] } }, confirmRef: () => true,
        documentRef: { defaultView: { requestAnimationFrame(callback) { frame = callback; } }, getElementById: () => null },
        normalizeRunOptions: () => ({ mode: 'all' }),
        resolveExecutionPlan: () => ({ mode: 'all', nodeIds: [node.id], executionOrder: [node.id], scopeNodeSet: new Set([node.id]), inputConnectionsByNode: {}, incomingConnectionsByNode: {} }),
        executeNode: async () => { calls++; }, getCachedOutputValue() {}, showToast() {}, addLog() {}, scheduleSave() {}, updatePortStyles() {}, getAbortMessage: () => '已停止', playNotificationSound() {},
        onRunStateChanged: () => phases.push({ starting: state.isRunStarting, count: state.activeRunCount || 0 }) });
    const controller = new AbortController();
    const stopped = api.runWorkflow(null, { signal: controller.signal });
    assert.deepEqual(phases.at(-1), { starting: true, count: 0 }, 'the start frame remains a preparation phase');
    controller.abort('manual'); frame();
    assert.equal((await stopped).outcome, 'stopped');
    assert.equal(calls, 0);
    assert.equal(phases.some(phase=>phase.count>0), false);
    const next = api.runWorkflow(); frame();
    assert.equal((await next).outcome, 'completed');
    assert.equal(calls, 1);
    assert.ok(phases.some(phase=>!phase.starting&&phase.count===1), 'running is reported only once a real session starts');
});

test('runner aborts an individual node at its own timeout and reports a node timeout', async () => {
    const node = { id: 'image-1', type: 'ImageSave', enabled: true, data: {}, el: createNodeElement() };
    const state = {
        nodes: new Map([[node.id, node]]),
        connections: [],
        providers: [],
        models: [],
        selectedNodes: new Set(),
        requestTimeoutEnabled: true,
        requestTimeoutSeconds: 1
    };
    const logs = [];
    let receivedSignal = null;
    const api = createWorkflowRunnerApi({
        state,
        nodeConfigs: { ImageSave: { title: '保存图片', outputs: [] } },
        documentRef: {
            defaultView: { requestAnimationFrame: (callback) => callback() },
            getElementById: () => null
        },
        confirmRef: () => true,
        resolveExecutionPlan: () => ({
            mode: 'all',
            nodeIds: [node.id],
            executionOrder: [node.id],
            scopeNodeSet: new Set([node.id]),
            inputConnectionsByNode: { [node.id]: [] },
            incomingConnectionsByNode: { [node.id]: [] },
            externalInputsByNode: {}
        }),
        normalizeRunOptions: () => ({ mode: 'all' }),
        getCachedOutputValue: () => undefined,
        executeNode: (_node, _inputs, signal) => new Promise((_resolve, reject) => {
            receivedSignal = signal;
            signal.addEventListener('abort', () => {
                const error = new Error('Node run aborted');
                error.name = 'AbortError';
                reject(error);
            }, { once: true });
        }),
        addNode: () => null,
        generateId: () => 'unused',
        showToast: () => {},
        addLog: (...entry) => logs.push(entry),
        scheduleSave: () => {},
        updateAllConnections: () => {},
        updatePortStyles: () => {},
        getAbortMessage: () => '已停止',
        playNotificationSound: () => {}
    });

    const result = await api.runWorkflow();

    assert.equal(receivedSignal.aborted, true);
    assert.equal(result.reason, 'error');
    assert.ok(logs.some((entry) => entry[0] === 'error' && entry[2] === '节点运行超时（1 秒）'));
});

test('cancelling a running node durably fences its active Media operation before a late completion', async () => {
    const node = { id: 'image-1', type: 'ImageGenerate', apiConfigId: 'model', enabled: true, data: {}, el: createNodeElement() };
    const state = {
        nodes: new Map([[node.id, node]]), connections: [],
        providers: [{ id: 'provider', endpoint: 'https://controlled.test/v1', apikey: 'fixture' }],
        models: [{ id: 'model', modelId: 'controlled', protocol: 'openai', taskType: 'image', providerIds: ['provider'] }],
        selectedNodes: new Set(), requestTimeoutEnabled: false
    };
    let finishExecution;
    bindFixtureModels(state);
    const cancellations = [];
    const api = createWorkflowRunnerApi({
        state,
        nodeConfigs: { ImageGenerate: { title: '图片生成', outputs: [] } },
        documentRef: { defaultView: { requestAnimationFrame: (callback) => callback() }, getElementById: () => null },
        confirmRef: () => true,
        resolveExecutionPlan: () => ({
            mode: 'selected-only', nodeIds: [node.id], executionOrder: [node.id], scopeNodeSet: new Set([node.id]),
            inputConnectionsByNode: { [node.id]: [] }, incomingConnectionsByNode: { [node.id]: [] }, externalInputsByNode: {}
        }),
        normalizeRunOptions: () => ({ mode: 'selected-only', selectedNodeIds: [node.id] }),
        getCachedOutputValue: () => undefined,
        executeNode: () => new Promise((resolve) => { finishExecution = resolve; }),
        cancelWorkflowNodeMediaOperation: async (...args) => { cancellations.push(args); return true; },
        addNode: () => null, generateId: () => 'unused', showToast: () => {}, addLog: () => {}, scheduleSave: () => {},
        updateAllConnections: () => {}, updatePortStyles: () => {}, getActiveWorkflowId: () => 'workflow-a',
        getAbortMessage: () => '已停止', playNotificationSound: () => {}
    });

    const run = api.runWorkflow({ mode: 'selected-only', selectedNodeIds: [node.id] });
    const deadline = Date.now() + 5000;
    while (!node.activeMediaOperationId || typeof finishExecution !== 'function') {
        assert.ok(Date.now() < deadline, 'node execution must start before testing cancellation');
        await new Promise((resolve) => setTimeout(resolve, 0));
    }
    const operationId = node.activeMediaOperationId;
    node.activeMediaOperationIds.add('partial-image-operation');
    assert.equal(api.cancelRunningNode(node.id), true);
    finishExecution();
    await run;

    assert.deepEqual(cancellations, [
        ['workflow-a', node.id, operationId],
        ['workflow-a', node.id, 'partial-image-operation']
    ]);
});

test('node execution failure marks the node and its named input port until cleared', () => {
    const classes = new Set();
    const portClasses = new Set();
    const indicatorClasses = new Set(['hidden']);
    const port = { classList: { add: (name) => portClasses.add(name), remove: (name) => portClasses.delete(name) } };
    const indicator = { classList: { add: (name) => indicatorClasses.add(name), remove: (name) => indicatorClasses.delete(name) }, title: '' };
    const node = {
        id: 'compare-1', type: 'ImageCompare', enabled: true, data: {},
        el: {
            classList: { add: (name) => classes.add(name), remove: (name) => classes.delete(name) },
            querySelector: (selector) => selector.includes('imageB') ? port : (selector === '.node-failure-indicator' ? indicator : null),
            querySelectorAll: (selector) => selector === '.node-port.execution-error' ? [port] : [],
            getBoundingClientRect: () => ({ width: 240 })
        }
    };
    const error = new Error('B 输入未连接图片');
    error.inputPort = 'imageB';
    showNodeExecutionFailure(node, error);

    assert.equal(node.isFailed, true);
    assert.equal(node.executionFailure.message, 'B 输入未连接图片');
    assert.ok(classes.has('error'));
    assert.ok(portClasses.has('execution-error'));
    assert.equal(indicatorClasses.has('hidden'), false);
    clearNodeExecutionFailure(node);
    assert.equal(node.isFailed, false);
    assert.equal(classes.has('error'), false);
    assert.equal(portClasses.has('execution-error'), false);
    assert.equal(indicatorClasses.has('hidden'), true);
});
