import { buildInputBatches, shouldRunNodeForEachInput } from './workflow-runner.js';
import { getResolvedProviderForModel } from './provider-request-utils.js';
import { isNodeBypassed, isNodeDisabled, isNodeFrozen, resolveBypassUpstreamEdge } from '../../nodes/execution-mode.js';
import { projectBatchSweepSource, readBatchSweepInputs } from '../batch-sweep/batch-sweep-inputs.js';
import { estimateReferenceCost, roundReferenceCost } from './reference-pricing.js';
import { getCommerceRunPreflight } from './commerce-run-preflight.js';
import { resolveWorkflowExecutionPlan } from './workflow-execution-plan.js';
import { readImageGenerationSettings } from '../../nodes/image-generation-settings.js';

const paidTypes = new Set(['ImageGenerate', 'VideoGenerate', 'TextChat', 'ArkInference', 'ECommerceImageSet', 'ProductRetouch']);
const unknown = Symbol('unknown-input');

function settingsFor(node, documentRef) {
    const data = { ...node.data, ...node };
    const field = suffix => documentRef?.getElementById?.(`${node.id}-${suffix}`)?.value;
    const image = node.type === 'ImageGenerate' ? readImageGenerationSettings(node, documentRef) : {};
    const generationCount = Math.max(1, parseInt(field('generation-count') ?? data.generationCount ?? '1', 10) || 1);
    return {
        modelId: image.apiConfigId || field('apiconfig') || data.apiConfigId || data.modelId,
        providerId: image.providerId || field('provider') || data.providerId,
        generationCount,
        resolution: image.resolution ?? field('resolution') ?? data.resolution,
        quality: image.quality ?? field('quality') ?? data.quality,
        aspectRatio: image.aspect ?? field('aspect') ?? data.aspectRatio ?? data.aspect,
        duration: Number(field('doubao-duration') ?? data.doubaoDuration ?? data.protocolParams?.duration ?? data.duration) || null
    };
}

export function estimateWorkflowCost(state, plan, { documentRef, isFixedTextChatWithCachedResult = () => false } = {}) {
    if (!plan) return null;
    const rows = [], totals = {};
    const planned = new Set(plan.executionOrder);
    const sources = new Map([...state.nodes.values()].map(node => [node.id, projectBatchSweepSource(node)]));
    const outputCounts = new Map();
    const commerce = new Map(getCommerceRunPreflight({ state, plan }).map(item => [item.nodeId, item]));
    const willRun = node => node && planned.has(node.id) && !isNodeDisabled(node) && !isNodeFrozen(node) && !isNodeBypassed(node) &&
        (plan.forceRunNodeId === node.id || !isFixedTextChatWithCachedResult(node));

    function sourceValue(edge) {
        let source = state.nodes.get(edge.from.nodeId);
        if (!source || isNodeDisabled(source)) return undefined;
        if (isNodeBypassed(source)) {
            const upstream = resolveBypassUpstreamEdge(state, source, edge.from.port);
            if (upstream.status !== 'resolved') return undefined;
            return sourceValue(upstream.edge);
        }
        if (willRun(source) && paidTypes.has(source.type)) {
            const count = outputCounts.get(source.id);
            return Number.isSafeInteger(count) && count > 0 && edge.from.port !== 'text' ? Array.from({ length: count }, () => 'result') : unknown;
        }
        if (edge.type === 'text' || edge.from.port === 'text' || edge.from.port.startsWith('part_')) {
            if (source.type === 'TextSplit' && willRun(source) && state.connections.some(link => link.to.nodeId === source.id && willRun(state.nodes.get(link.from.nodeId)) && paidTypes.has(state.nodes.get(link.from.nodeId)?.type))) return unknown;
            const projected = readBatchSweepInputs(sources, [{ from: edge.from, to: { nodeId: 'estimate', port: 'prompt' } }, ...state.connections], 'estimate');
            return projected.prompts.length ? projected.prompts : unknown;
        }
        if (edge.type === 'image' || edge.from.port === 'image') {
            const count = sources.get(source.id)?.imageCount;
            return count ? Array.from({ length: count }, () => 'image') : unknown;
        }
        return undefined;
    }

    function batchCount(node) {
        const inputs = {};
        for (const edge of plan.inputConnectionsByNode[node.id] || []) {
            const value = sourceValue(edge);
            const port = edge.to.port;
            if (value === unknown) {
                if (shouldRunNodeForEachInput(node, { [port]: ['first', 'second'] })) return null;
                continue;
            }
            if (value === undefined) continue;
            if (Object.hasOwn(inputs, port)) inputs[port] = [...[inputs[port]].flat(), ...[value].flat()];
            else inputs[port] = value;
        }
        return shouldRunNodeForEachInput(node, inputs) ? buildInputBatches(node, inputs).length : 1;
    }

    function addRow(node, settings, calls, usage) {
        const model = state.models?.find(item => item.id === settings.modelId);
        const provider = model && getResolvedProviderForModel(model, state.providers, settings.providerId);
        const result = estimateReferenceCost(model?.referencePrices, provider?.id, settings, usage);
        for (const [currency, amount] of Object.entries(result.totals)) totals[currency] = roundReferenceCost((totals[currency] || 0) + amount);
        rows.push({ nodeId: node.id, modelId: model?.id || settings.modelId || null, modelName: model?.name || model?.modelId || '未知模型',
            providerId: provider?.id || null, providerName: provider?.name || provider?.id || '未知供应商', calls, usage, ...result });
    }

    for (const nodeId of plan.executionOrder) {
        const node = state.nodes.get(nodeId);
        if (!willRun(node) || !paidTypes.has(node.type)) continue;
        const data = { ...node.data, ...node };
        const settings = settingsFor(node, documentRef);
        if (node.type === 'ECommerceImageSet') {
            const info = commerce.get(node.id), config = data.commerceImageSet || {};
            const calls = info?.issue ? null : info?.generateCount ?? null;
            if (calls !== 0) addRow(node, { ...settings, modelId: config.imageModelId, providerId: config.imageProviderId }, calls, { request: calls, image: calls });
            outputCounts.set(nodeId, calls);
            continue;
        }
        if (node.type === 'ProductRetouch') {
            const config = data.productRetouch || {};
            const batches = batchCount(node);
            addRow(node, { ...settings, modelId: config.analysisModelId, providerId: config.analysisProviderId }, batches, { request: batches });
            addRow(node, { ...settings, modelId: config.modelId, providerId: config.providerId }, batches, { request: batches, image: batches });
            outputCounts.set(nodeId, batches);
            continue;
        }
        const batches = batchCount(node);
        const generation = ['ImageGenerate', 'VideoGenerate'].includes(node.type);
        const calls = batches === null ? null : batches * (generation ? settings.generationCount : 1);
        const usage = { request: calls };
        if (node.type === 'ImageGenerate') usage.image = calls;
        if (node.type === 'VideoGenerate') usage.videoSecond = calls !== null && settings.duration !== null ? calls * settings.duration : null;
        addRow(node, settings, calls, usage);
        outputCounts.set(nodeId, generation ? calls : null);
    }
    return { calls: rows.reduce((sum, row) => sum + (row.calls || 0), 0), unknownCalls: rows.filter(row => row.calls === null).length,
        totals, unknownCosts: rows.filter(row => row.unknown.length > 0).length, rows };
}

export function estimateSavedWorkflowCost(document, models, providers, runOptions) {
    const nodes = new Map(document.nodes.map(node => [node.id, { ...node, data: { ...node.data, ...node } }]));
    const state = { nodes, connections: document.connections, groups: document.groups, models, providers };
    return estimateWorkflowCost(state, resolveWorkflowExecutionPlan(state, runOptions));
}

export function formatWorkflowCost(estimate) {
    if (!estimate) return '调用次数未知';
    const calls = `${estimate.calls} 次模型调用${estimate.unknownCalls ? ' + 未知' : ''}`;
    const costs = Object.entries(estimate.totals).map(([currency, amount]) => `${currency} ${amount}`);
    if (estimate.unknownCosts) costs.push('部分费用未知');
    return [calls, ...costs].join(' · ');
}
