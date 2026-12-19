import { buildBatchSweep, readBatchSweep } from './batch-sweep.js';
import { runReadyWorkflowNodes } from '../execution/workflow-node-scheduler.js';
import { createSeedreamRunResults } from '../execution/seedream-group-response.js';
import { generateSavedImages } from '../canvas-mcp/saved-canvas-provider-execution.js';

export function resolveBatchSweepRetry(round, retry) {
    if (!round || round.id !== retry?.roundId) throw new Error('实验轮次已变化，请重新选择继续或重试');
    const eligible = round.combinations.filter(item => ['waiting', 'running', 'failed', 'cancelled'].includes(item.status));
    const ids = retry.combinationIds ?? eligible.map(item => item.id);
    if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length || ids.some(id => !eligible.some(item => item.id === id))) {
        throw new Error('请选择尚未完成或失败的实验组合');
    }
    return ids;
}

export function batchSweepPendingRequests(combination) {
    return Array.from({ length: combination.parameters.count || 1 }, (_, index) => index).filter(index => {
        const results = combination.results.filter(result => result.requestIndex === index);
        return !results.length || results.some(result => !result.assetKey);
    });
}

export async function loadBatchSweepReferences(round, readAsset) {
    const references = await Promise.all((round.referenceIdentities || []).map(reference => reference.assetKey ? readAsset(reference.assetKey) : null));
    if (references.some(reference => !reference)) throw new Error('实验原始参考图缺失，无法继续原轮次');
    return references;
}

export async function captureBatchSweepReferences(references, identities, saveReference) {
    return Promise.all(references.map(async (reference, index) => {
        const identity = identities.length === references.length ? identities[index] : { index };
        if (identity.assetKey || typeof reference !== 'string' || !reference.startsWith('data:image/')) return identity;
        return { ...identity, assetKey: await saveReference(reference) };
    }));
}

export async function runBatchSweepRound(config, { models, providers, prompts = [], references = [], referenceIdentities = [], existingRound, retry, signal, execute, onUpdate = () => {} }) {
    const preview = retry ? null : buildBatchSweep(config, { models, providers, prompts, references });
    if (preview && (preview.errors.length || !preview.count)) throw new Error(preview.errors[0] || '没有可执行的实验组合');
    const round = retry ? structuredClone(existingRound) : {
        id: globalThis.crypto?.randomUUID?.() || `experiment-${Date.now()}`,
        config: readBatchSweep(config),
        referenceIdentities: structuredClone(referenceIdentities),
        combinations: preview.combinations.map(({ references: _references, ...combination }) => ({ ...combination, status: 'waiting', results: [] })),
        selectedResultIds: []
    };
    const retryIds = retry ? resolveBatchSweepRetry(round, retry) : round.combinations.map(item => item.id);
    const combinations = new Map(round.combinations.filter(item => retryIds.includes(item.id)).map(combination => [combination.id, combination]));
    for (const combination of combinations.values()) { combination.status = 'waiting'; delete combination.error; }
    onUpdate(round);
    await runReadyWorkflowNodes({ order: [...combinations.keys()], plan: { imageBatch: true, incomingConnectionsByNode: {} },
        isActive: () => !signal?.aborted, canStart: () => true, dependencySettled: () => true,
        async runNode(id) {
            const combination = combinations.get(id);
            combination.status = 'running'; onUpdate(round);
            try {
                const requestIndices = retry ? batchSweepPendingRequests(combination) : undefined;
                await execute({ ...combination, references, requestIndices, persistPrompt: prompt => { combination.resolvedPrompt = prompt; onUpdate(round); } }, async result => {
                    const requestIndex = result.requestIndex ?? combination.results.length;
                    const imageIndex = result.imageIndex ?? 0;
                    const identity = JSON.stringify([combination.id, requestIndex, imageIndex]);
                    const previous = combination.results.find(item => item.id === identity);
                    if (previous?.assetKey) return previous.assetKey;
                    combination.results = combination.results.filter(item => item.id !== identity);
                    combination.results.push({ id: identity, ...result, requestIndex, imageIndex });
                    for (const error of result.group?.errors || []) {
                        const missingId = JSON.stringify([combination.id, requestIndex, error.image_index]);
                        if (!combination.results.some(item => item.id === missingId)) combination.results.push({ id: missingId, requestIndex,
                            imageIndex: error.image_index, assetKey: null, status: 'missing', error: error.message || error.error });
                    }
                    combination.results.sort((left, right) => left.requestIndex - right.requestIndex || left.imageIndex - right.imageIndex);
                    onUpdate(round);
                    return result.assetKey;
                });
                combination.status = combination.results.some(result => result.assetKey) && !batchSweepPendingRequests(combination).length ? 'completed' : 'failed';
                if (combination.status === 'failed') combination.error = '实验组合存在未返回的图片';
            } catch (error) {
                combination.status = signal?.aborted || error?.name === 'AbortError' ? 'cancelled' : 'failed';
                combination.error = error.message || '执行失败';
            }
            const count = combination.parameters.count || 1;
            for (let index = 0; index < count; index++) if (!combination.results.some(result => result.requestIndex === index)) {
                combination.results.push({ id: JSON.stringify([combination.id, index, 0]), requestIndex: index, imageIndex: 0, assetKey: null, status: 'missing' });
            }
            combination.results.sort((left, right) => left.requestIndex - right.requestIndex || left.imageIndex - right.imageIndex);
            onUpdate(round);
        } });
    if (signal?.aborted) {
        for (const combination of round.combinations) if (combination.status === 'waiting') {
            combination.status = 'cancelled';
            for (const index of batchSweepPendingRequests(combination)) if (!combination.results.some(result => result.requestIndex === index)) {
                combination.results.push({ id: JSON.stringify([combination.id, index, 0]), requestIndex: index, imageIndex: 0, assetKey: null, status: 'missing' });
            }
        }
        onUpdate(round);
    }
    return round;
}

export function batchSweepResultKeys(round) {
    return (round?.combinations || []).flatMap(item => item.results.map(result => result.assetKey).filter(Boolean));
}

export function batchSweepRoundFields(round) {
    const keys = batchSweepResultKeys(round);
    return { batchSweepRound: structuredClone(round), mediaAssetKeys: keys, imageAssetKey: keys[0] || '', imageCount: keys.length, imageAssetReady: keys.length > 0 };
}

export async function executeBatchSweepImageCombination(node, combination, providerContext, publishImage) {
    const publish = (image, metadata) => {
        const previous = combination.results.find(result => result.requestIndex === metadata?.requestIndex && result.imageIndex === (metadata?.image_index ?? 0) && result.assetKey);
        return previous ? previous.assetKey : publishImage(image, metadata);
    };
    const groupRun = createSeedreamRunResults((image, requestIndex, metadata) => publish(image, { ...metadata, requestIndex: combination.requestIndices?.[requestIndex] ?? requestIndex }), () => {});
    await generateSavedImages(createBatchSweepGenerationNode(node, combination), { prompt: combination.prompt, referenceImages: combination.references },
        { ...providerContext, publishImage: publish, groupRun, includeRequestIdentity: true, requestIndices: combination.requestIndices,
            promptSnapshot: combination.resolvedPrompt, onPromptResolved: combination.persistPrompt });
}

export function createBatchSweepGenerationNode(node, combination) {
    const { count = 1, aspectRatio, protocolParams, ...parameters } = combination.parameters;
    return { id: node.id, type: 'ImageGenerate', data: { ...parameters, apiConfigId: combination.modelId, providerId: combination.providerId,
        prompt: combination.prompt, aspect: aspectRatio ?? parameters.aspect, generationCount: count, protocolParams: protocolParams || {} } };
}
