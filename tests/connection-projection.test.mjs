import test from 'node:test';
import assert from 'node:assert/strict';
import { createConnectionProjection, connectionTopologyChange } from '../js/canvas/connection-projection.js';

function createHarness({
    mismatches = [],
    beginConnectionRestoration,
    updateDirtyConnections,
    refreshNodeProjection,
    updateBitmapViewport
} = {}) {
    const frames = [];
    const calls = [];
    const api = createConnectionProjection({
        updateAllConnections() { calls.push(['all']); },
        refreshNodeProjection: refreshNodeProjection || (() => { calls.push(['node-projection']); }),
        beginConnectionRestoration,
        updateBitmapViewport,
        updateDirtyConnections: updateDirtyConnections || (() => { calls.push(['dirty']); return true; }),
        invalidateNodePortCache(id) { calls.push(['geometry', id]); },
        markNodeConnectionsDirty(id) { calls.push(['appearance', id]); },
        markConnectionDirty(id) { calls.push(['connection', id]); },
        detectMisalignedConnections() { calls.push(['detect']); return mismatches; },
        requestAnimationFrameRef(callback) { frames.push(callback); return frames.length; },
        cancelAnimationFrameRef() {}
    });
    return {
        api,
        calls,
        get pendingFrames() { return frames.length; },
        flushFrame() { frames.shift()?.(0); }
    };
}

test('performance workload runs through ConnectionProjection maintenance ownership', () => {
    const { api, calls } = createHarness();

    const result = api.maintenance.runPerformanceWorkload();

    assert.deepEqual(calls, [
        ['node-projection'],
        ['all']
    ]);
    assert.deepEqual(result, {
        nodeProjectionCount: 1,
        connectionFullRefreshCount: 1
    });
});

test('viewport projection clears the bitmap when the final viewport gesture ends', async () => {
    const bitmapActivity = [];
    const { api, flushFrame } = createHarness({ updateBitmapViewport: active => bitmapActivity.push(active) });
    api.interactions.viewportFrame();
    const pan = api.interactions.beginInteraction('pan');
    api.interactions.viewportFrame();
    const zoom = api.interactions.beginInteraction('zoom');
    const panFinished = pan.finish();
    api.interactions.viewportFrame();
    const zoomAborted = zoom.abort();
    api.interactions.viewportFrame();
    assert.deepEqual(bitmapActivity, [true, true, false]);
    flushFrame();
    flushFrame();
    await Promise.all([panFinished, zoomAborted]);
});

test('camera-only motion leaves connection projection idle until viewport settlement', async () => {
    for (const kind of ['pan', 'zoom']) {
        const harness = createHarness();
        const interaction = harness.api.interactions.beginInteraction(kind);
        interaction.changed();
        interaction.changed();
        assert.equal(harness.pendingFrames, 0, kind);

        const settled = interaction.finish();
        assert.equal(harness.pendingFrames, 1, kind);
        harness.flushFrame();
        await settled;
        assert.deepEqual(harness.calls, [['detect']], kind);
    }
});

test('ConnectionProjection owns the cadence of restored connection batches', async () => {
    const renderedBatchSizes = [];
    let restorationFinished = false;
    const { api, flushFrame } = createHarness({
        beginConnectionRestoration: () => ({
            renderNextBatch(batchSize) {
                renderedBatchSizes.push(batchSize);
                return renderedBatchSizes.length === 3;
            },
            finish() {
                restorationFinished = true;
            }
        })
    });

    let settled = false;
    const restoring = api.maintenance.workflowRestored().then(() => { settled = true; });
    await Promise.resolve();

    assert.deepEqual(renderedBatchSizes, [100]);
    assert.equal(settled, false);

    flushFrame();
    await Promise.resolve();
    assert.deepEqual(renderedBatchSizes, [100, 100]);

    flushFrame();
    await restoring;
    assert.deepEqual(renderedBatchSizes, [100, 100, 100]);
    assert.equal(restorationFinished, true);
});

test('workflow restoration remains pending until the restored projection is complete', async () => {
    let renderedBatches = 0;
    const { api, flushFrame } = createHarness({
        beginConnectionRestoration: () => ({
            renderNextBatch() { return ++renderedBatches === 2; },
            finish() {}
        })
    });

    let settled = false;
    const restoring = api.maintenance.workflowRestored().then(() => { settled = true; });
    await Promise.resolve();

    assert.equal(renderedBatches, 1);
    assert.equal(settled, false);

    flushFrame();
    await restoring;
    assert.equal(settled, true);
});

test('workflow activation completes before whole-workflow alignment verification', async () => {
    let alignmentChecks = 0;
    const frames = [];

    const projection = createConnectionProjection({
        beginConnectionRestoration: () => ({
            renderNextBatch() { return true; },
            finish() {}
        }),
        updateAllConnections() {},
        updateDirtyConnections() {},
        invalidateNodePortCache() {},
        markConnectionDirty() {},
        detectMisalignedConnections() {
            alignmentChecks += 1;
            return [];
        },
        requestAnimationFrameRef(callback) {
            frames.push(callback);
            return frames.length;
        },
        cancelAnimationFrameRef() {}
    });

    const restoring = projection.maintenance.workflowRestored();
    frames.shift()(0);
    await restoring;
    await Promise.resolve();

    assert.equal(alignmentChecks, 0);
    assert.equal(frames.length, 1, 'alignment verification should continue after activation');
});

test('workflow activation restores only the viewport connection projection', async () => {
    let viewportRenders = 0;
    let backgroundBatchRenders = 0;
    const frames = [];
    const projection = createConnectionProjection({
        beginConnectionRestoration: () => ({
            renderViewport() {
                viewportRenders += 1;
                return true;
            },
            renderNextBatch() {
                backgroundBatchRenders += 1;
                return true;
            },
            finish() {}
        }),
        updateAllConnections() {},
        updateDirtyConnections() {},
        invalidateNodePortCache() {},
        markConnectionDirty() {},
        detectMisalignedConnections: () => [],
        requestAnimationFrameRef(callback) {
            frames.push(callback);
            return frames.length;
        },
        cancelAnimationFrameRef() {}
    });

    const restoring = projection.maintenance.workflowRestored();
    frames.shift()(0);
    await restoring;

    assert.equal(viewportRenders, 1);
    assert.equal(backgroundBatchRenders, 0);
});

test('superseded workflow activation cancels its deferred alignment verification', async () => {
    const pendingFrames = new Map();
    let nextFrameId = 0;
    let alignmentChecks = 0;
    const controller = new AbortController();
    const projection = createConnectionProjection({
        beginConnectionRestoration: () => ({
            renderNextBatch() { return true; },
            finish() {}
        }),
        updateAllConnections() {},
        updateDirtyConnections() {},
        invalidateNodePortCache() {},
        markConnectionDirty() {},
        detectMisalignedConnections() {
            alignmentChecks += 1;
            return [];
        },
        requestAnimationFrameRef(callback) {
            const id = ++nextFrameId;
            pendingFrames.set(id, callback);
            return id;
        },
        cancelAnimationFrameRef(id) { pendingFrames.delete(id); }
    });

    const restoring = projection.maintenance.workflowRestored({ signal: controller.signal });
    pendingFrames.values().next().value(0);
    pendingFrames.clear();
    await restoring;
    await Promise.resolve();
    assert.equal(pendingFrames.size, 1);

    controller.abort();

    assert.equal(pendingFrames.size, 0);
    assert.equal(alignmentChecks, 0);
});

test('workflow restoration commits intents received during restoration after it completes', async () => {
    let renderedBatches = 0;
    const { api, calls, flushFrame } = createHarness({
        beginConnectionRestoration: () => ({
            renderNextBatch() { return ++renderedBatches === 2; },
            finish() {}
        })
    });

    const restoring = api.maintenance.workflowRestored();
    api.interactions.nodeGeometryChanged('node-1');
    flushFrame();

    assert.equal(calls.some(([kind]) => kind === 'dirty'), false);

    flushFrame();
    await restoring;
    assert.equal(calls.filter(([kind]) => kind === 'dirty').length, 1);
});

test('overlapping workflow restoration calls share one projection transaction', async () => {
    let restorationStarts = 0;
    let renderedBatches = 0;
    const { api, flushFrame } = createHarness({
        beginConnectionRestoration: () => {
            restorationStarts += 1;
            return {
                renderNextBatch() { return ++renderedBatches === 2; },
                finish() {}
            };
        }
    });

    const first = api.maintenance.workflowRestored();
    const second = api.maintenance.workflowRestored();

    assert.equal(restorationStarts, 1);

    flushFrame();
    await Promise.all([first, second]);
});

test('workflow restoration can retry after its deferred projection commit fails', async () => {
    let restorationStarts = 0;
    let failCommit = true;
    const { api, flushFrame } = createHarness({
        beginConnectionRestoration: () => {
            restorationStarts += 1;
            let renderedBatches = 0;
            return {
                renderNextBatch() {
                    renderedBatches += 1;
                    return restorationStarts > 1 || renderedBatches === 2;
                },
                finish() {}
            };
        },
        updateDirtyConnections: () => {
            if (failCommit) throw new Error('projection commit failed');
            return true;
        }
    });

    const first = api.maintenance.workflowRestored();
    api.interactions.nodeAppearanceChanged('node-1');
    flushFrame();
    await assert.rejects(first, /projection commit failed/);

    failCommit = false;
    await api.maintenance.workflowRestored();

    assert.equal(restorationStarts, 2);
});

test('coalesces node geometry changes into one dirty projection commit', () => {
    const { api, calls, flushFrame } = createHarness();
    api.interactions.nodeGeometryChanged('node-1');
    api.interactions.nodeGeometryChanged('node-2');
    flushFrame();
    assert.equal(calls.filter(([kind]) => kind === 'dirty').length, 1);
    assert.equal(calls.filter(([kind]) => kind === 'all').length, 0);
});

test('appearance changes do not invalidate port geometry', () => {
    const { api, calls, flushFrame } = createHarness();
    api.interactions.nodeAppearanceChanged(['node-1']);
    flushFrame();
    assert.deepEqual(calls.filter(([kind]) => kind === 'appearance'), [['appearance', 'node-1']]);
    assert.equal(calls.some(([kind]) => kind === 'geometry'), false);
});

test('empty dedicated intents never escalate to a whole projection refresh', () => {
    const { api, calls, flushFrame } = createHarness();

    api.interactions.nodeAppearanceChanged([]);
    api.interactions.nodeGeometryChanged('');
    flushFrame();

    assert.equal(calls.some(([kind]) => kind === 'all' || kind === 'dirty'), false);
});

test('workflow replacement is the maintenance path to a whole projection', () => {
    const { api, calls, flushFrame } = createHarness();
    api.maintenance.workflowReplaced();
    flushFrame();
    assert.deepEqual(calls.filter(([kind]) => kind === 'all'), [['all']]);
});

test('workflow replacement supersedes an older pending projection frame', () => {
    const { api, calls, flushFrame } = createHarness();
    api.interactions.nodeGeometryChanged('node-1');
    api.maintenance.workflowReplaced();

    flushFrame();

    assert.deepEqual(calls.filter(([kind]) => kind === 'all'), [['all']]);
    assert.equal(calls.filter(([kind]) => kind === 'dirty').length, 0);
});

test('finishing an interaction corrects only detected mismatches', async () => {
    const { api, calls, flushFrame } = createHarness({ mismatches: [{ connectionId: 'c-1' }] });
    const interaction = api.interactions.beginInteraction('node-drag', ['node-1']);
    interaction.changed();
    const resultPromise = interaction.finish();
    flushFrame();
    flushFrame();
    const result = await resultPromise;
    assert.equal(result.corrected, 1);
    assert.ok(calls.some(([kind, id]) => kind === 'connection' && id === 'c-1'));
    assert.equal(calls.filter(([kind]) => kind === 'all').length, 0);
});

test('drag translation settles through fresh measurement after finish or abort without synchronous redraw', async () => {
    for (const ending of ['finish','abort']) {
        const calls = [], frames = [];
        const projection = createConnectionProjection({
            invalidateNodePortCache: (id, options) => calls.push([id, options?.translationOnly === true]),
            updateDirtyConnections() {}, detectMisalignedConnections: () => [],
            requestAnimationFrameRef: fn => {frames.push(fn);return frames.length;}, cancelAnimationFrameRef() {}
        });
        const drag = projection.interactions.beginInteraction('node-drag',['a','b']);
        drag.changed();
        assert.deepEqual(calls,[['a',true],['b',true]]);
        const settled = drag[ending]();
        assert.deepEqual(calls.slice(2),[], 'pointer release does not synchronously measure the graph');
        while(frames.length)frames.shift()();
        await settled;
        assert.deepEqual(calls.slice(2),[['a',false],['b',false]]);
    }
});

test('connection drawing settles only the endpoint geometry reported by the lease', async () => {
    const { api, calls, flushFrame } = createHarness();
    const interaction = api.interactions.beginInteraction('connection-draw', ['node-1']);
    interaction.changed({ nodeIds: ['node-2'] });
    const resultPromise = interaction.finish();
    flushFrame();
    flushFrame();
    const result = await resultPromise;

    assert.equal(result.inspected, 2);
    assert.deepEqual(calls.filter(([kind]) => kind === 'geometry'), [
        ['geometry', 'node-1'],
        ['geometry', 'node-2'],
        ['geometry', 'node-1'],
        ['geometry', 'node-2']
    ]);
    assert.equal(calls.some(([kind, nodeId]) => kind === 'geometry' && nodeId === undefined), false);
    assert.equal(calls.filter(([kind]) => kind === 'all').length, 0);
});

test('untargeted legacy refresh preserves the previous whole-projection behavior', () => {
    const { api, calls, flushFrame } = createHarness();

    api.scheduleLegacyRefresh({ reason: 'canvas-ui-frame' });
    flushFrame();

    assert.deepEqual(calls.filter(([kind]) => kind === 'all'), [['all']]);
});

test('global alignment repair invalidates every port cache before detection', async () => {
    const { api, calls, flushFrame } = createHarness();

    const repair = api.maintenance.repairAlignment();
    flushFrame();
    await repair;

    const relevantCalls = calls.filter(([kind]) => kind === 'geometry' || kind === 'detect');
    assert.deepEqual(relevantCalls, [['geometry', undefined], ['detect']]);
});

test('destroying connection projection cancels queued alignment verification', async () => {
    const { api, calls, flushFrame } = createHarness();

    const repair = api.maintenance.repairAlignment();
    api.destroy();
    flushFrame();
    const result = await repair;

    assert.deepEqual(result, { inspected: 0, corrected: 0 });
    assert.equal(calls.some(([kind]) => kind === 'detect' || kind === 'dirty'), false);
});

test('destroyed connection projection ignores subsequent projection intents', () => {
    const { api, calls, flushFrame } = createHarness();

    api.destroy();
    api.interactions.nodeGeometryChanged('node-1');
    api.interactions.topologyChanged({ connectionIds: ['connection-1'] });
    api.maintenance.workflowReplaced();
    flushFrame();

    assert.equal(calls.some(([kind]) => kind === 'all' || kind === 'dirty'), false);
});

test('late workflow restoration alignment failures stay contained when reporting fails', async () => {
    const timers = [];
    const pendingFrames = new Map();
    const failure = new Error('late alignment failed');
    const reportingFailure = new Error('alignment failure reporter failed');
    let nextFrameId = 0;
    let reportedFailure = null;
    const api = createConnectionProjection({
        beginConnectionRestoration: () => ({
            renderNextBatch: () => true,
            finish() {}
        }),
        invalidateNodePortCache() {},
        detectMisalignedConnections() {
            throw failure;
        },
        onAlignmentRepairFailed(payload) {
            reportedFailure = payload;
            throw reportingFailure;
        },
        requestAnimationFrameRef(callback) {
            const frameId = ++nextFrameId;
            pendingFrames.set(frameId, callback);
            return frameId;
        },
        cancelAnimationFrameRef(frameId) { pendingFrames.delete(frameId); },
        setTimeoutRef(callback) {
            timers.push(callback);
            return timers.length;
        },
        clearTimeoutRef() {}
    });

    const restoring = api.maintenance.workflowRestored();
    timers.shift()();
    await restoring;
    await Promise.resolve();

    assert.equal(pendingFrames.size, 1);
    assert.doesNotThrow(() => pendingFrames.values().next().value(0));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(reportedFailure, {
        error: failure,
        reason: 'workflow-restored-late-frame'
    });
});

test('topology invalidation includes both endpoints of rewritten and removed edges', () => {
    const wire = (id, from, to) => ({ id, from: { nodeId: from, port: 'image' }, to: { nodeId: to, port: 'referenceImages' } });
    const kept = wire('kept', 'untouched', 'other');
    const before = [kept, wire('rewire', 'old', 'target'), wire('removed', 'removed-source', 'target')];
    const after = [{ ...kept }, wire('rewire', 'new', 'target')];
    const change = connectionTopologyChange(before, after, ['moved']);
    assert.deepEqual(new Set(change.nodeIds), new Set(['old', 'new', 'target', 'removed-source', 'moved']));
    assert.deepEqual(new Set(change.connectionIds), new Set(['rewire', 'removed']));
});
