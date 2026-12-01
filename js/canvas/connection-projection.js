// Compare endpoint identities as well as IDs: rewiring can keep an edge ID.
export function connectionTopologyChange(before, after, affectedNodes = []) {
    const nodes = new Set(affectedNodes);
    const connections = new Set();
    const previous = new Map(before.map(edge => [edge.id, edge]));
    function mark(edge) {
        nodes.add(edge.from.nodeId);
        nodes.add(edge.to.nodeId);
        connections.add(edge.id);
    }
    const geometryNodes = new Set(affectedNodes);
    for (const edge of after) {
        // Moving an endpoint can change the lanes of stationary peers at the other end.
        if (geometryNodes.has(edge.from.nodeId) || geometryNodes.has(edge.to.nodeId)) mark(edge);
        const old = previous.get(edge.id);
        previous.delete(edge.id);
        if (old && old.from.nodeId === edge.from.nodeId && old.from.port === edge.from.port
            && old.to.nodeId === edge.to.nodeId && old.to.port === edge.to.port
            && old.type === edge.type && old.order === edge.order && old.maskConsumption === edge.maskConsumption) continue;
        if (old) mark(old);
        mark(edge);
    }
    for (const edge of previous.values()) mark(edge);
    return { nodeIds: [...nodes], connectionIds: [...connections] };
}

/**
 * Keeps the derived connection rendering projection aligned with the
 * authoritative workflow model. Callers report facts; this module owns when
 * and how affected paths are rendered.
 */
import { CANVAS_INTERACTION_KIND } from './canvas-interaction-kinds.js';

const VIEW_HANDOFF_SNAPSHOTS = new WeakMap();

export function createConnectionProjection({
    updateAllConnections,
    refreshNodeProjection = null,
    beginConnectionRestoration = null,
    updateDirtyConnections,
    invalidateNodePortCache,
    markNodeConnectionsDirty,
    markConnectionDirty,
    detectMisalignedConnections,
    projectionHandoffAdapter = null,
    updateBitmapViewport = null,
    requestBitmapCoverage = null,
    materializeBitmapCoverage = null,
    onAlignmentCorrected = () => {},
    onAlignmentRepairFailed = () => {},
    requestAnimationFrameRef = requestAnimationFrame,
    cancelAnimationFrameRef = cancelAnimationFrame,
    setTimeoutRef = setTimeout,
    clearTimeoutRef = clearTimeout
} = {}) {
    const CONNECTION_RESTORE_BATCH_SIZE = 100;
    const HANDOFF_SETTLEMENT_FRAME_LIMIT = 6;
    const HANDOFF_SETTLEMENT_TIMER_LIMIT = 20;
    let frameId = 0;
    let materializationSettlement = null;
    let pendingWholeProjection = false;
    const restorationTransaction = {
        inProgress: false,
        promise: null,
        abortController: null
    };
    let destroyed = false;
    const pendingNodeIds = new Set();
    const pendingConnectionIds = new Set();
    const pendingAlignmentFrames = new Map();
    const viewportInteractions = new Set();

    function normalizeIds(ids) {
        if (ids == null) return [];
        return (Array.isArray(ids) ? ids : [ids])
            .filter((id) => typeof id === 'string' && id);
    }

    function markGeometry(nodeIds, { translationOnly = false } = {}) {
        normalizeIds(nodeIds).forEach((nodeId) => {
            pendingNodeIds.add(nodeId);
            if (translationOnly) invalidateNodePortCache?.(nodeId, { translationOnly: true });
            else invalidateNodePortCache?.(nodeId);
        });
        wakeMaterializationSettlement();
    }

    function markAppearance(nodeIds) {
        normalizeIds(nodeIds).forEach((nodeId) => {
            pendingNodeIds.add(nodeId);
            markNodeConnectionsDirty?.(nodeId);
        });
    }

    function markTopology({ nodeIds = [], connectionIds = [] } = {}) {
        markGeometry(nodeIds);
        normalizeIds(connectionIds).forEach((connectionId) => {
            pendingConnectionIds.add(connectionId);
            markConnectionDirty?.(connectionId);
        });
    }

    function clearPending() {
        pendingWholeProjection = false;
        pendingNodeIds.clear();
        pendingConnectionIds.clear();
    }

    function commit({ rematerializeTargets = false, nodeDrag = false } = {}) {
        if (destroyed || restorationTransaction.inProgress) return false;
        if (frameId) {
            cancelAnimationFrameRef?.(frameId);
            frameId = 0;
        }
        const renderWholeProjection = pendingWholeProjection;
        const hasTargets = pendingNodeIds.size > 0 || pendingConnectionIds.size > 0;
        const nodeIds = [...pendingNodeIds];
        const connectionIds = [...pendingConnectionIds];
        clearPending();
        if (!renderWholeProjection && hasTargets && typeof updateDirtyConnections === 'function') {
            if (rematerializeTargets) {
                nodeIds.forEach((nodeId) => markNodeConnectionsDirty?.(nodeId));
                connectionIds.forEach((connectionId) => markConnectionDirty?.(connectionId));
            }
            return nodeDrag ? updateDirtyConnections({ nodeDrag }) : updateDirtyConnections();
        }
        if (renderWholeProjection) {
            updateAllConnections?.();
            return true;
        }
        return false;
    }

    function schedule() {
        if (destroyed || frameId || restorationTransaction.inProgress) return;
        if (!pendingWholeProjection && pendingNodeIds.size === 0 && pendingConnectionIds.size === 0) return;
        frameId = requestAnimationFrameRef(() => {
            frameId = 0;
            commit();
        });
    }

    function cancelMaterializationSettlement() {
        const settlement = materializationSettlement;
        if (!settlement) return;
        materializationSettlement = null;
        settlement.controller.abort();
        settlement.wake?.();
        settlement.resolve(false);
    }

    function wakeMaterializationSettlement() {
        materializationSettlement?.wake?.();
    }

    function settleConnectionMaterialization(externalSignal = null) {
        cancelMaterializationSettlement();
        if (destroyed) return Promise.resolve(false);
        if (projectionHandoffAdapter?.hasUnmaterializedConnections?.() !== true) return Promise.resolve(true);
        updateAllConnections?.();
        if (projectionHandoffAdapter?.hasUnmaterializedConnections?.() !== true) return Promise.resolve(true);

        const controller = new AbortController();
        if (externalSignal?.aborted) controller.abort();
        else externalSignal?.addEventListener?.('abort', () => controller.abort(), { once: true });
        let resolveSettlement;
        const promise = new Promise((resolve) => { resolveSettlement = resolve; });
        const settlement = { controller, resolve: resolveSettlement, wake: null };
        materializationSettlement = settlement;

        const run = async () => {
            let remainingFrames = HANDOFF_SETTLEMENT_FRAME_LIMIT;
            while (
                materializationSettlement === settlement &&
                !controller.signal.aborted &&
                projectionHandoffAdapter?.hasUnmaterializedConnections?.() === true
            ) {
                const turn = remainingFrames > 0
                    ? waitForRestorationTurn(controller.signal)
                    : new Promise((resolve) => {
                        let completed = false;
                        const finish = () => {
                            if (completed) return;
                            completed = true;
                            settlement.wake = null;
                            resolve();
                        };
                        settlement.wake = finish;
                        setTimeoutRef(finish, 50);
                    });
                await turn;
                if (controller.signal.aborted) break;
                updateAllConnections?.();
                remainingFrames -= 1;
                if (remainingFrames <= -HANDOFF_SETTLEMENT_TIMER_LIMIT) break;
            }
            if (materializationSettlement !== settlement) return;
            materializationSettlement = null;
            resolveSettlement(
                !controller.signal.aborted &&
                projectionHandoffAdapter?.hasUnmaterializedConnections?.() !== true
            );
        };
        void run();
        return promise;
    }

    function repairAlignmentNow(nodeIds, reason, viewportOnly) {
        if (!viewportOnly) {
            const invalidateMeasurement = (nodeId) => invalidateNodePortCache?.(nodeId, { markDirty: false, measurementOnly: true });
            if (nodeIds.length) nodeIds.forEach(invalidateMeasurement);
            else invalidateMeasurement();
        }
        const mismatches = detectMisalignedConnections?.({ nodeIds, viewportOnly }) || [];
        mismatches.forEach((item) => markConnectionDirty?.(item.connectionId || item));
        if (mismatches.length) {
            updateDirtyConnections?.();
            onAlignmentCorrected({ mismatches, reason });
        }
        return { inspected: nodeIds.length, corrected: mismatches.length };
    }

    function reportAlignmentRepairFailure(error, reason) {
        try {
            onAlignmentRepairFailed({ error, reason });
        } catch {
            // This reporter is the terminal boundary for detached repair work.
        }
    }

    function verifyAlignment(nodeIds = [], reason = 'interaction-settled', signal = null, { viewportOnly = false } = {}) {
        if (destroyed) return Promise.resolve({ inspected: 0, corrected: 0 });
        if (signal?.aborted) return Promise.resolve({ inspected: 0, corrected: 0 });
        if (restorationTransaction.promise) {
            return restorationTransaction.promise.then(() => verifyAlignment(nodeIds, reason, signal, { viewportOnly }));
        }
        const targets = normalizeIds(nodeIds);
        return new Promise((resolve, reject) => {
            let completed = false;
            let alignmentFrameId = 0;
            const finish = (result) => {
                if (completed) return;
                completed = true;
                pendingAlignmentFrames.delete(alignmentFrameId);
                signal?.removeEventListener?.('abort', abort);
                resolve(result);
            };
            const abort = () => {
                cancelAnimationFrameRef?.(alignmentFrameId);
                finish({ inspected: 0, corrected: 0 });
            };
            const verify = () => {
                if (destroyed || signal?.aborted) {
                    finish({ inspected: 0, corrected: 0 });
                    return;
                }
                try {
                    finish(repairAlignmentNow(targets, reason, viewportOnly));
                } catch (error) {
                    completed = true;
                    pendingAlignmentFrames.delete(alignmentFrameId);
                    signal?.removeEventListener?.('abort', abort);
                    reject(error);
                }
            };
            alignmentFrameId = requestAnimationFrameRef(verify);
            if (!completed) {
                pendingAlignmentFrames.set(alignmentFrameId, finish);
                signal?.addEventListener?.('abort', abort, { once: true });
            }
        });
    }

    function waitForRestorationTurn(signal) {
        if (signal?.aborted) return Promise.resolve('aborted');
        return new Promise((resolve) => {
            let settled = false;
            let restorationFrameId = null;
            let restorationTimeoutId = null;
            const handleAbort = () => finish('aborted');
            const finish = (winner) => {
                if (settled) return;
                settled = true;
                signal?.removeEventListener?.('abort', handleAbort);
                if (restorationFrameId != null) cancelAnimationFrameRef?.(restorationFrameId);
                if (restorationTimeoutId != null) clearTimeoutRef?.(restorationTimeoutId);
                resolve(winner);
            };
            signal?.addEventListener?.('abort', handleAbort, { once: true });
            if (typeof requestAnimationFrameRef === 'function') {
                restorationFrameId = requestAnimationFrameRef(() => finish('frame'));
            }
            if (!settled && typeof setTimeoutRef === 'function') {
                restorationTimeoutId = setTimeoutRef(() => finish('timeout'), 50);
            } else if (restorationFrameId == null) {
                finish('fallback');
            }
        });
    }

    const interactions = {
        viewportFrame() {
            if (destroyed || viewportInteractions.size === 0) return;
            if (!restorationTransaction.inProgress) {
                const coverage = requestBitmapCoverage?.();
                if (coverage) materializeBitmapCoverage?.(coverage);
            }
            updateBitmapViewport?.(true);
        },
        nodeGeometryChanged(nodeIds) {
            if (destroyed) return;
            markGeometry(nodeIds);
            schedule();
        },
        nodeResizeApplied(nodeId) {
            if (destroyed) return;
            markGeometry(nodeId);
            // The resize callback has already applied node geometry in this frame.
            commit();
        },
        nodeGeometrySettled(nodeId, { verticalPositionChanged = false } = {}) {
            const targets = normalizeIds(nodeId);
            if (destroyed || targets.length === 0) return Promise.resolve({ inspected: 0, corrected: 0 });
            markGeometry(targets);
            // Vertical ordering can change the lanes of edges that share a port or target.
            if (verticalPositionChanged) pendingWholeProjection = true;
            schedule();
            return verifyAlignment(targets);
        },
        nodeAppearanceChanged(nodeIds) {
            if (destroyed) return;
            markAppearance(nodeIds);
            schedule();
        },
        topologyChanged(change) {
            if (destroyed) return;
            markTopology(change);
            schedule();
        },
        beginInteraction(kind, nodeIds = []) {
            const targets = new Set(normalizeIds(nodeIds));
            const viewportOnly = kind === CANVAS_INTERACTION_KIND.PAN || kind === CANVAS_INTERACTION_KIND.ZOOM;
            const bitmapLease = viewportOnly && (updateBitmapViewport || requestBitmapCoverage) ? {} : null;
            if (bitmapLease) viewportInteractions.add(bitmapLease);
            let closed = false;
            return {
                changed(change = {}) {
                    if (destroyed) return;
                    if (closed) throw new Error('Canvas interaction is already closed');
                    normalizeIds(change.nodeIds).forEach((nodeId) => targets.add(nodeId));
                    if (kind === CANVAS_INTERACTION_KIND.NODE_DRAG) markGeometry([...targets], { translationOnly: true });
                    schedule();
                },
                nodePositionsApplied() {
                    if (destroyed || closed) return;
                    if (kind !== CANVAS_INTERACTION_KIND.NODE_DRAG) throw new Error('Canvas interaction does not move nodes');
                    markGeometry([...targets], { translationOnly: true });
                    commit({ nodeDrag: true });
                },
                finish() {
                    if (destroyed) return Promise.resolve({ inspected: 0, corrected: 0 });
                    if (closed) return Promise.resolve({ inspected: 0, corrected: 0 });
                    closed = true;
                    if (bitmapLease && viewportInteractions.delete(bitmapLease) && viewportInteractions.size === 0) {
                        updateBitmapViewport?.(false);
                    }
                    if (kind === CANVAS_INTERACTION_KIND.CONNECTION_DRAW) markGeometry([...targets]);
                    // Retain an aligned translated path; measure on the next frame
                    // rather than synchronously rebuilding every edge on pointer up.
                    if (kind === CANVAS_INTERACTION_KIND.NODE_DRAG) schedule();
                    else commit();
                    return verifyAlignment([...targets], 'interaction-settled', null, { viewportOnly });
                },
                abort() {
                    return this.finish();
                }
            };
        }
    };

    const maintenance = {
        captureViewHandoff() {
            if (destroyed || typeof projectionHandoffAdapter?.capture !== 'function') return null;
            const handoff = Object.freeze({ kind: 'connection-projection-view' });
            VIEW_HANDOFF_SNAPSHOTS.set(handoff, projectionHandoffAdapter.capture());
            return handoff;
        },
        adoptViewHandoff(handoff) {
            if (destroyed || typeof projectionHandoffAdapter?.adopt !== 'function') return false;
            if (!handoff || !VIEW_HANDOFF_SNAPSHOTS.has(handoff)) return false;
            cancelMaterializationSettlement();
            const result = projectionHandoffAdapter.adopt(VIEW_HANDOFF_SNAPSHOTS.get(handoff));
            if (result?.hasUnmaterializedConnections === true) {
                void settleConnectionMaterialization();
            }
            return true;
        },
        runPerformanceWorkload() {
            if (destroyed) {
                return { nodeProjectionCount: 0, connectionFullRefreshCount: 0 };
            }
            let nodeProjectionCount = 0;
            let connectionFullRefreshCount = 0;
            if (typeof refreshNodeProjection === 'function') {
                refreshNodeProjection();
                nodeProjectionCount = 1;
            }
            if (typeof updateAllConnections === 'function') {
                updateAllConnections();
                connectionFullRefreshCount = 1;
            }
            return { nodeProjectionCount, connectionFullRefreshCount };
        },
        workflowRestored({ signal = null } = {}) {
            if (destroyed) return Promise.resolve(false);
            cancelMaterializationSettlement();
            if (restorationTransaction.promise) return restorationTransaction.promise;
            if (frameId) {
                cancelAnimationFrameRef?.(frameId);
                frameId = 0;
            }
            clearPending();
            restorationTransaction.inProgress = true;
            const restorationAbortController = new AbortController();
            const abortFromExternalSignal = () => restorationAbortController.abort();
            restorationTransaction.abortController = restorationAbortController;
            if (signal?.aborted) restorationAbortController.abort();
            else signal?.addEventListener?.('abort', abortFromExternalSignal, { once: true });
            const runRestoration = async () => {
                    let materialized = true;
                    if (typeof beginConnectionRestoration === 'function') {
                        const restoration = beginConnectionRestoration();
                        let completed = false;
                        try {
                            if (typeof restoration.renderViewport === 'function') {
                                completed = restoration.renderViewport();
                            } else {
                                while (!completed && !restorationAbortController.signal.aborted) {
                                    completed = restoration.renderNextBatch(CONNECTION_RESTORE_BATCH_SIZE);
                                    if (!completed) {
                                        await waitForRestorationTurn(restorationAbortController.signal);
                                    }
                                }
                            }
                        } finally {
                            restoration.finish?.({
                                completed: completed && !restorationAbortController.signal.aborted
                            });
                        }
                    } else {
                        await updateAllConnections?.();
                    }
                    if (!restorationAbortController.signal.aborted) {
                        await waitForRestorationTurn(restorationAbortController.signal);
                    }
                    if (!restorationAbortController.signal.aborted) {
                        materialized = await settleConnectionMaterialization(
                            restorationAbortController.signal
                        );
                    }
                    if (!restorationAbortController.signal.aborted) {
                        void verifyAlignment([], 'workflow-restored-late-frame', signal).catch((error) => {
                            reportAlignmentRepairFailure(error, 'workflow-restored-late-frame');
                        });
                    }
                    return materialized && !restorationAbortController.signal.aborted;
            };
            let resolveRestoration;
            let rejectRestoration;
            restorationTransaction.promise = new Promise((resolve, reject) => {
                resolveRestoration = resolve;
                rejectRestoration = reject;
            });
            const finishRestoration = (result, error = null) => {
                restorationTransaction.inProgress = false;
                try {
                    if (!destroyed) commit({ rematerializeTargets: true });
                    if (error) rejectRestoration(error);
                    else resolveRestoration(result);
                } catch (cleanupError) {
                    rejectRestoration(cleanupError);
                } finally {
                    signal?.removeEventListener?.('abort', abortFromExternalSignal);
                    restorationTransaction.abortController = null;
                    restorationTransaction.promise = null;
                }
            };
            runRestoration().then(
                (result) => finishRestoration(result),
                (error) => finishRestoration(undefined, error)
            );
            return restorationTransaction.promise;
        },
        workflowReplaced() {
            if (destroyed) return;
            cancelMaterializationSettlement();
            pendingWholeProjection = true;
            schedule();
        },
        connectionGeometryStyleChanged() {
            if (destroyed) return;
            pendingWholeProjection = true;
            schedule();
        },
        repairAlignment(nodeIds = []) {
            return verifyAlignment(nodeIds);
        }
    };

    // Temporary migration bridge. Do not inject this into migrated callers.
    function scheduleLegacyRefresh(options = {}) {
        if (destroyed) return false;
        const nodeIds = normalizeIds(options.nodeIds);
        const connectionIds = normalizeIds(options.connectionIds);
        if (options.force === true) pendingWholeProjection = true;
        if (nodeIds.length === 0 && connectionIds.length === 0) pendingWholeProjection = true;
        markTopology({ nodeIds, connectionIds });
        if (options.immediate === true) {
            const result = commit();
            if (options.settle === true) void verifyAlignment(options.nodeIds);
            return result;
        }
        schedule();
        if (options.settle === true) {
            requestAnimationFrameRef(() => { void verifyAlignment(options.nodeIds); });
        }
        return false;
    }

    function destroy() {
        destroyed = true;
        if (viewportInteractions.size > 0) updateBitmapViewport?.(false);
        viewportInteractions.clear();
        cancelMaterializationSettlement();
        restorationTransaction.abortController?.abort();
        if (frameId) cancelAnimationFrameRef?.(frameId);
        pendingAlignmentFrames.forEach((resolve, alignmentFrameId) => {
            cancelAnimationFrameRef?.(alignmentFrameId);
            resolve({ inspected: 0, corrected: 0 });
        });
        pendingAlignmentFrames.clear();
        frameId = 0;
        clearPending();
    }

    return { interactions, maintenance, scheduleLegacyRefresh, commit, destroy };
}
