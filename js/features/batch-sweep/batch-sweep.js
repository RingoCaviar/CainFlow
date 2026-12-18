import { getModelsForTask, getModelProviders } from '../execution/provider-request-utils.js';
import { imageParameterCapabilities } from '../prompt-agent/prompt-agent-model.js';
import { normalizePromptAgentParameters } from '../prompt-agent/prompt-agent-parameters.js';

export const MAX_BATCH_SWEEP_COMBINATIONS = 100;

export function emptyBatchSweep() {
    return { models: [], prompts: [], axes: {}, excluded: [] };
}

function record(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readAxes(value = {}) {
    if (!record(value)) throw new Error('实验参数轴必须为对象');
    const entries = Object.entries(value).sort(([left], [right]) => left.localeCompare(right));
    for (const [name, options] of entries) {
        if (name.split('.').some(part => ['__proto__', 'constructor', 'prototype'].includes(part)) || !Array.isArray(options) || !options.length ||
            options.some(option => !['string', 'number', 'boolean'].includes(typeof option) ||
                (typeof option === 'number' && !Number.isFinite(option)))) {
            throw new Error(`实验参数轴 ${name} 无效`);
        }
    }
    return Object.fromEntries(entries.map(([name, options]) => [name, [...new Set(options)]]));
}

export function readBatchSweep(value) {
    if (value === undefined) return emptyBatchSweep();
    if (!record(value) || Object.keys(value).some(key => !['models', 'prompts', 'axes', 'excluded'].includes(key))) {
        throw new Error('批量实验配置无效');
    }
    const { models = [], prompts = [], axes = {}, excluded = [] } = value;
    if (!Array.isArray(models) || !Array.isArray(prompts) || !Array.isArray(excluded) ||
        prompts.some(prompt => typeof prompt !== 'string') || excluded.some(id => typeof id !== 'string')) {
        throw new Error('批量实验模型、提示词或排除项无效');
    }
    const seen = new Set();
    const modelRows = models.map(model => {
        if (!record(model) || Object.keys(model).some(key => !['modelId', 'providerId', 'axes'].includes(key)) ||
            typeof model.modelId !== 'string' || !model.modelId || typeof model.providerId !== 'string' || !model.providerId) {
            throw new Error('批量实验模型或供应商无效');
        }
        const identity = JSON.stringify([model.modelId, model.providerId]);
        if (seen.has(identity)) throw new Error('批量实验模型与供应商重复');
        seen.add(identity);
        return { modelId: model.modelId, providerId: model.providerId, axes: readAxes(model.axes) };
    });
    return { models: modelRows, prompts: prompts.filter(prompt => prompt.trim()), axes: readAxes(axes), excluded: [...new Set(excluded)] };
}

export function listBatchSweepModels(models, providers) {
    return getModelsForTask(models, 'image').flatMap(model => getModelProviders(model, providers).map(provider => ({
        modelId: model.id,
        providerId: provider.id,
        name: model.name || model.modelId,
        providerName: provider.name || provider.id,
        capabilities: imageParameterCapabilities(model, provider)
    })));
}

export function batchSweepParameterAxes(parameters = {}) {
    const { protocolParams, ...scalar } = parameters;
    return { ...scalar, ...Object.fromEntries(Object.entries(protocolParams?.properties || {}).map(([key, rule]) => [`protocolParams.${key}`, rule])) };
}

function normalizeCombinationParameters(parameters, schema) {
    const scalar = {}, protocol = {};
    for (const [key, value] of Object.entries(parameters)) {
        if (key.startsWith('protocolParams.')) protocol[key.slice('protocolParams.'.length)] = value;
        else scalar[key] = value;
    }
    if (Object.keys(protocol).length) scalar.protocolParams = protocol;
    return normalizePromptAgentParameters(scalar, schema);
}

function combinationIdentity(modelId, providerId, prompt, parameters) {
    return JSON.stringify([modelId, providerId, prompt, parameters]);
}

function axisEntries(config, row, candidate) {
    return Object.entries({ ...config.axes, ...row.axes }).sort(([left], [right]) => left.localeCompare(right)).map(([key, options]) => {
        const values = options.map(value => {
            if (!candidate) return value;
            try {
                const normalized = normalizeCombinationParameters({ [key]: value }, candidate.capabilities.parameters);
                return key.startsWith('protocolParams.') ? normalized.protocolParams[key.slice('protocolParams.'.length)] : normalized[key] ?? value;
            } catch {
                return value;
            }
        });
        return [key, [...new Set(values)]];
    });
}

function* expandAxes(entries, index = 0, parameters = {}) {
    if (index === entries.length) {
        yield parameters;
        return;
    }
    const [name, options] = entries[index];
    for (const option of options) yield* expandAxes(entries, index + 1, { ...parameters, [name]: option });
}

export function buildBatchSweep(value, { models = [], providers = [], prompts = [], references = [], candidates = listBatchSweepModels(models, providers) } = {}) {
    const config = readBatchSweep(value);
    const promptAxis = [...new Set([...config.prompts, ...prompts.filter(prompt => typeof prompt === 'string' && prompt.trim())])];
    const excluded = new Set(config.excluded);
    const errors = [];
    const combinations = [];
    const rows = config.models.map(row => {
        const candidate = candidates.find(item => item.modelId === row.modelId && item.providerId === row.providerId);
        return { ...row, entries: axisEntries(config, row, candidate), candidate };
    });
    if (!rows.length) errors.push('请选择实验模型与供应商');
    if (!promptAxis.length) errors.push('请输入或连接提示词');
    const rawCount = rows.reduce((total, row) => total + promptAxis.length * row.entries.reduce((count, [, options]) => count * options.length, 1), 0);
    const matchingExclusions = [...excluded].filter(id => {
        try {
            const [modelId, providerId, prompt, parameters] = JSON.parse(id);
            const row = rows.find(item => item.modelId === modelId && item.providerId === providerId);
            return row && promptAxis.includes(prompt) && record(parameters) && Object.keys(parameters).length === row.entries.length &&
                row.entries.every(([key, values]) => Object.hasOwn(parameters, key) && values.includes(parameters[key])) &&
                id === combinationIdentity(modelId, providerId, prompt, Object.fromEntries(row.entries.map(([key]) => [key, parameters[key]])));
        } catch {
            return false;
        }
    });
    const count = rawCount - matchingExclusions.length;
    if (count > MAX_BATCH_SWEEP_COMBINATIONS) errors.push(`实验组合超过 ${MAX_BATCH_SWEEP_COMBINATIONS} 个，请缩减矩阵`);
    const previewLimit = MAX_BATCH_SWEEP_COMBINATIONS + 1;
    matrix: for (const row of rows) {
        for (const prompt of promptAxis) {
            for (const parameters of expandAxes(row.entries)) {
                const id = combinationIdentity(row.modelId, row.providerId, prompt, parameters);
                if (excluded.has(id)) continue;
                let error = '';
                let normalized = parameters;
                try {
                    if (!row.candidate) throw new Error('模型或供应商未配置');
                    if (Number.isFinite(row.candidate.capabilities.maxReferences) && references.length > row.candidate.capabilities.maxReferences) {
                        throw new Error('参考图数量超出模型支持范围');
                    }
                    normalized = normalizeCombinationParameters(parameters, row.candidate.capabilities.parameters);
                } catch (cause) {
                    error = cause.message;
                    errors.push(`${row.modelId} / ${row.providerId}：${error}`);
                }
                combinations.push({ id, modelId: row.modelId, providerId: row.providerId, prompt, parameters: normalized, references: [...references], ...(error ? { error } : {}) });
                if (combinations.length >= previewLimit) break matrix;
            }
        }
    }
    return { count, combinations, errors: [...new Set(errors)] };
}

export function validateBatchSweepConfig(value, candidates, inputs = {}) {
    const config = readBatchSweep(value);
    // A draft can connect prompts whose values become available only at run time.
    const prompts = inputs.prompts?.length ? inputs.prompts : config.prompts.length ? [] : ['预览提示词'];
    if (config.models.length) {
        const result = buildBatchSweep(config, { candidates, prompts, references: inputs.references || [] });
        if (result.errors.length) throw new Error(result.errors[0]);
    }
    return config;
}

export function batchSweepCombinationUsage(parameters = {}) {
    const calls = Math.max(1, Number(parameters.count || 1));
    const protocol = parameters.protocolParams || {};
    const groupImages = protocol.sequential_image_generation === 'auto' ? Number(protocol.max_images || 15) : 1;
    return { request: calls, image: calls * Math.max(1, groupImages) };
}
