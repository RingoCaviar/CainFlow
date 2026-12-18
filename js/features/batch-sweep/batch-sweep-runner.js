import { buildBatchSweep, readBatchSweep } from './batch-sweep.js';
import { runReadyWorkflowNodes } from '../execution/workflow-node-scheduler.js';
import { createSeedreamRunResults } from '../execution/seedream-group-response.js';
import { generateSavedImages } from '../canvas-mcp/saved-canvas-provider-execution.js';

export async function runBatchSweepRound(config, { models, providers, prompts = [], references = [], referenceIdentities = [], signal, execute, onUpdate = () => {} }) {
    const preview = buildBatchSweep(config, { models, providers, prompts, references });
    if (preview.errors.length || !preview.count) throw new Error(preview.errors[0] || '没有可执行的实验组合');
    const round = {
        id: globalThis.crypto?.randomUUID?.() || `experiment-${Date.now()}`,
        config: readBatchSweep(config),
        referenceIdentities: structuredClone(referenceIdentities),
        combinations: preview.combinations.map(({ references: _references, ...combination }) => ({ ...combination, status: 'waiting', results: [] })),
        selectedResultIds: []
    };
    const combinations = new Map(round.combinations.map(combination => [combination.id, combination]));
    onUpdate(round);
    await runReadyWorkflowNodes({ order: [...combinations.keys()], plan: { imageBatch: true, incomingConnectionsByNode: {} },
        isActive: () => !signal?.aborted, canStart: () => true, dependencySettled: () => true,
        async runNode(id) {
            const combination = combinations.get(id);
            combination.status = 'running'; onUpdate(round);
            try {
                await execute({ ...combination, references }, async result => {
                    const requestIndex = result.requestIndex ?? combination.results.length;
                    const imageIndex = result.imageIndex ?? 0;
                    const identity = JSON.stringify([combination.id, requestIndex, imageIndex]);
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
                combination.status = combination.results.length ? 'completed' : 'failed';
                if (!combination.results.length) combination.error = '模型未返回图片';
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
        for (const combination of round.combinations) if (combination.status === 'waiting') combination.status = 'cancelled';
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
    const groupRun = createSeedreamRunResults((image, requestIndex, metadata) => publishImage(image, { ...metadata, requestIndex }), () => {});
    await generateSavedImages(createBatchSweepGenerationNode(node, combination), { prompt: combination.prompt, referenceImages: combination.references },
        { ...providerContext, publishImage, groupRun, includeRequestIdentity: true });
}

export function createBatchSweepGenerationNode(node, combination) {
    const { count = 1, aspectRatio, protocolParams, ...parameters } = combination.parameters;
    return { id: node.id, type: 'ImageGenerate', data: { ...parameters, apiConfigId: combination.modelId, providerId: combination.providerId,
        prompt: combination.prompt, aspect: aspectRatio ?? parameters.aspect, generationCount: count, protocolParams: protocolParams || {} } };
}
