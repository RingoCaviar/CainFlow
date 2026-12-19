import { buildInputBatches, shouldRunNodeForEachInput } from './workflow-runner.js';
import { getResolvedProviderForModel } from './provider-request-utils.js';
import { isNodeBypassed, isNodeDisabled, isNodeFrozen, resolveBypassUpstreamEdge } from '../../nodes/execution-mode.js';
import { projectBatchSweepSource, readBatchSweepInputs } from '../batch-sweep/batch-sweep-inputs.js';
import { estimateReferenceCost, roundReferenceCost } from './reference-pricing.js';
import { getCommerceRunPreflight } from './commerce-run-preflight.js';
import { planSavedWorkflowExecution, fixedChat } from '../canvas-mcp/saved-canvas-planning.js';
import { readImageGenerationSettings } from '../../nodes/image-generation-settings.js';
import { batchSweepCombinationUsage, buildBatchSweep, readBatchSweep } from '../batch-sweep/batch-sweep.js';
import { batchSweepPendingRequests, resolveBatchSweepRetry } from '../batch-sweep/batch-sweep-runner.js';

const paidTypes = new Set(['ImageGenerate', 'BatchSweep', 'VideoGenerate', 'TextChat', 'ArkInference', 'ECommerceImageSet', 'ProductRetouch']);
let countPromptText;
let tokenCounterLoad;

export async function prepareCostEstimateTokenCounter(models = []) {
    if (!models.some(model => /^gpt-/.test(model.modelId || '') && model.referencePrices?.some(price => price.unit === 'inputToken' && price.amount > 0))) return;
    tokenCounterLoad ??= import('../prompt-agent/prompt-agent-token-budget.js').then(module => { countPromptText = module.countPromptText; }).catch(() => { tokenCounterLoad = undefined; });
    await tokenCounterLoad;
}
const unknown = Symbol('unknown-input');

function settingsFor(node, documentRef) {
    const data = { ...node.data, ...node };
    const field = suffix => documentRef?.getElementById?.(`${node.id}-${suffix}`)?.value;
    const image = node.type === 'ImageGenerate' ? readImageGenerationSettings(node, documentRef) : {};
    const videoParams = { ...data.protocolParams };
    if (node.type === 'VideoGenerate') documentRef?.querySelectorAll?.(`#${node.id} [data-param-id]`).forEach(control => {
        const key = control.dataset.paramId;
        if (key && !key.endsWith('-custom')) videoParams[key] = control.type === 'checkbox' ? control.checked : control.value;
    });
    const generationCount = Math.max(1, parseInt(field('generation-count') ?? data.generationCount ?? '1', 10) || 1);
    return {
        modelId: image.apiConfigId || field('apiconfig') || data.apiConfigId || data.modelId,
        providerId: image.providerId || field('provider') || data.providerId,
        generationCount,
        resolution: image.resolution ?? videoParams.resolution ?? field('resolution') ?? data.resolution,
        quality: image.quality ?? field('quality') ?? data.quality,
        aspectRatio: image.aspect ?? videoParams.size ?? videoParams.aspect_ratio ?? videoParams.aspect ?? field('aspect') ?? data.aspectRatio ?? data.aspect,
        duration: Number(videoParams.duration ?? field('doubao-duration') ?? data.doubaoDuration ?? data.duration) || null,
        prompt: image.prompt ?? field('prompt') ?? data.prompt,
        systemPrompt: data.sysprompt ?? data.protocolParams?.systemPrompt
    };
}

export function estimateWorkflowCost(state, plan, { documentRef, isFixedTextChatWithCachedResult = () => false } = {}) {
    if (!plan) return null;
    const rows = [], totals = {};
    const planned = new Set(plan.executionOrder);
    const sources = new Map([...state.nodes.values()].map(node => [node.id, projectBatchSweepSource(node)]));
    const commerce = new Map(getCommerceRunPreflight({ state, plan }).map(item => [item.nodeId, item]));
    const willRun = node => node && planned.has(node.id) && !isNodeDisabled(node) && !isNodeFrozen(node) && !isNodeBypassed(node) &&
        (plan.forceRunNodeId === node.id || !isFixedTextChatWithCachedResult(node));

    function hasDynamicAncestor(node, visited = new Set()) {
        if (!node || visited.has(node.id)) return false;
        if (isNodeBypassed(node)) {
            const upstream = resolveBypassUpstreamEdge(state, node);
            return upstream.status === 'resolved' && hasDynamicAncestor(upstream.node, visited);
        }
        if (!willRun(node)) return false;
        if (paidTypes.has(node.type)) return true;
        visited.add(node.id);
        return (plan.inputConnectionsByNode?.[node.id] || []).some(edge => hasDynamicAncestor(state.nodes.get(edge.from.nodeId), visited));
    }

    function sourceValue(edge) {
        let source = state.nodes.get(edge.from.nodeId);
        if (!source || isNodeDisabled(source)) return undefined;
        if (isNodeBypassed(source)) {
            const upstream = resolveBypassUpstreamEdge(state, source, edge.from.port);
            if (upstream.status !== 'resolved') return undefined;
            return sourceValue(upstream.edge);
        }
        if (hasDynamicAncestor(source)) return unknown;
        if (edge.type === 'text' || edge.from.port === 'text' || edge.from.port.startsWith('part_')) {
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
        for (const edge of plan.inputConnectionsByNode?.[node.id] || []) {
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
        if (node.type === 'BatchSweep') {
            if (plan.batchSweepRetry && plan.targetNodeId === nodeId) {
                const ids = resolveBatchSweepRetry(data.batchSweepRound, plan.batchSweepRetry);
                for (const combination of data.batchSweepRound.combinations.filter(item => ids.includes(item.id))) {
                    const count = batchSweepPendingRequests(combination).length;
                    if (!count) continue;
                    const parameters = { ...combination.parameters, count };
                    const usage = batchSweepCombinationUsage(parameters);
                    addRow(node, { ...parameters, modelId: combination.modelId, providerId: combination.providerId }, usage.request, usage);
                }
                continue;
            }
            const config = readBatchSweep(data.batchSweep);
            const incoming = plan.inputConnectionsByNode?.[nodeId] || [];
            const known = incoming.filter(edge => !hasDynamicAncestor(state.nodes.get(edge.from.nodeId)));
            const projected = readBatchSweepInputs(sources, known, nodeId);
            const hasUnknownPrompts = projected.pendingPrompts || incoming.some(edge => edge.to.port === 'prompt' && !known.includes(edge));
            const preview = buildBatchSweep(config, { models: state.models, providers: state.providers, ...projected });
            for (const combination of preview.combinations.filter(item => !item.error)) {
                const usage = batchSweepCombinationUsage(combination.parameters);
                addRow(node, { ...combination.parameters, modelId: combination.modelId, providerId: combination.providerId }, usage.request, usage);
            }
            if (hasUnknownPrompts) for (const row of config.models) addRow(node, row, null, { request: null, image: null });
            continue;
        }
        if (node.type === 'ECommerceImageSet') {
            const info = commerce.get(node.id), config = data.commerceImageSet || {};
            const calls = info?.issue ? null : info?.generateCount ?? null;
            if (calls !== 0) addRow(node, { ...settings, modelId: config.imageModelId, providerId: config.imageProviderId }, calls, { request: calls, image: calls });
            continue;
        }
        if (node.type === 'ProductRetouch') {
            const config = data.productRetouch || {};
            const batches = batchCount(node);
            addRow(node, { ...settings, modelId: config.analysisModelId, providerId: config.analysisProviderId }, batches, { request: batches });
            addRow(node, { ...settings, modelId: config.modelId, providerId: config.providerId }, batches, { request: batches, image: batches });
            continue;
        }
        const batches = batchCount(node);
        const generation = ['ImageGenerate', 'VideoGenerate'].includes(node.type);
        const calls = batches === null ? null : batches * (generation ? settings.generationCount : 1);
        const usage = { request: calls };
        if (node.type === 'TextChat' && calls !== null && !(plan.inputConnectionsByNode?.[nodeId] || []).length && typeof settings.prompt === 'string') {
            const model = state.models?.find(item => item.id === settings.modelId);
            if (countPromptText && /^gpt-/.test(model?.modelId || '')) usage.inputToken = calls * countPromptText([settings.systemPrompt, settings.prompt].filter(Boolean).join('\n'), /^gpt-(?:3\.5|4(?:-|$))/.test(model.modelId) ? 'cl100k_base' : 'o200k_base');
        }
        if (node.type === 'ImageGenerate') usage.image = calls;
        if (node.type === 'VideoGenerate') usage.videoSecond = calls !== null && settings.duration !== null ? calls * settings.duration : null;
        addRow(node, settings, calls, usage);
    }
    return { calls: rows.reduce((sum, row) => sum + (row.calls || 0), 0), unknownCalls: rows.filter(row => row.calls === null).length,
        totals, unknownCosts: rows.filter(row => row.unknown.length > 0).length, rows };
}

export function estimateSavedWorkflowCost(document, models, providers, runOptions) {
    const { document: saved, nodes, plan } = planSavedWorkflowExecution({ document,
        nodeIds: runOptions?.groupId ? undefined : runOptions?.selectedNodeIds, targetNodeId: runOptions?.targetNodeId, groupId: runOptions?.groupId, batchSweepRetry: runOptions?.batchSweepRetry });
    const state = { nodes, connections: saved.connections, groups: saved.groups, models, providers };
    if (!plan && !saved.nodes.length) return { calls: 0, unknownCalls: 0, totals: {}, unknownCosts: 0, rows: [] };
    return estimateWorkflowCost(state, plan, { isFixedTextChatWithCachedResult: fixedChat });
}

export function formatWorkflowCost(estimate) {
    if (!estimate) return '调用次数未知';
    const calls = `${estimate.calls} 次模型调用${estimate.unknownCalls ? ' + 未知' : ''}`;
    const costs = Object.entries(estimate.totals).map(([currency, amount]) => `${currency} ${amount}`);
    if (estimate.unknownCosts) costs.push('部分费用未知');
    return [calls, ...costs].join(' · ');
}

export function groupWorkflowCostRows(rows) {
    const groups = new Map();
    for (const row of rows) {
        const key = JSON.stringify([row.modelId, row.providerId]);
        if (!groups.has(key)) groups.set(key, { modelName: row.modelName, providerName: row.providerName, calls: 0, unknownCalls: 0, totals: {}, unknownCosts: 0 });
        const group = groups.get(key);
        group.calls += row.calls ?? 0;
        if (row.calls === null) group.unknownCalls++;
        if (row.unknown.length) group.unknownCosts++;
        for (const [currency, amount] of Object.entries(row.totals)) group.totals[currency] = roundReferenceCost((group.totals[currency] || 0) + amount);
    }
    return [...groups.values()];
}
