import { buildBatchSweep, readBatchSweep } from './batch-sweep.js';
import { runReadyWorkflowNodes } from '../execution/workflow-node-scheduler.js';

export async function runBatchSweepRound(config, { models, providers, prompts = [], references = [], signal, execute, onUpdate = () => {} }) {
    const preview = buildBatchSweep(config, { models, providers, prompts, references });
    if (preview.errors.length || !preview.count) throw new Error(preview.errors[0] || '没有可执行的实验组合');
    const round = {
        id: globalThis.crypto?.randomUUID?.() || `experiment-${Date.now()}`,
        config: readBatchSweep(config),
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
                    const identity = `${combination.id}:${combination.results.length}`;
                    combination.results.push({ id: identity, ...result });
                    onUpdate(round);
                    return result.assetKey;
                });
                combination.status = combination.results.length ? 'completed' : 'failed';
                if (!combination.results.length) combination.error = '模型未返回图片';
            } catch (error) {
                combination.status = signal?.aborted || error?.name === 'AbortError' ? 'cancelled' : 'failed';
                combination.error = error.message || '执行失败';
            }
            onUpdate(round);
        } });
    return round;
}

export function batchSweepResultKeys(round) {
    return (round?.combinations || []).flatMap(item => item.results.map(result => result.assetKey));
}

export function createBatchSweepGenerationNode(node, combination) {
    const { count = 1, aspectRatio, protocolParams, ...parameters } = combination.parameters;
    return { id: node.id, type: 'ImageGenerate', data: { ...parameters, apiConfigId: combination.modelId, providerId: combination.providerId,
        prompt: combination.prompt, aspect: aspectRatio ?? parameters.aspect, generationCount: count, protocolParams: protocolParams || {} } };
}
