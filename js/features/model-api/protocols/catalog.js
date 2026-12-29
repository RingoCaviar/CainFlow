const chatFamilies = new Set(['openai-chat', 'openai-responses', 'google-generate-content']);
import { check, fields, isRecord, nonBlank, snapshot } from '../contracts/values.js';
import { mapRequest, mapOutput } from '../contracts/field-mapping.js';
import { createModelRegistry } from '../profiles/registry.js';
import { published } from './published.js';
import { encodeUrlImage } from './url-image.js';
import { klingAdapters, decodeKling } from './kling-video.js';
import recommendations from './recommendations.json' with { type: 'json' };

const identifier = value => typeof value === 'string' && /^[a-zA-Z][\w-]*$/.test(value) &&
    !Object.hasOwn(Object.prototype, value);
const relative = path => typeof path === 'string' && /^\/[a-zA-Z0-9_:-]+(?:\/[a-zA-Z0-9_:-]+)*$/.test(
    path.replace('{model}', 'model').replace('{taskId}', 'task'));
const media = { image: ['openai', 'google'], video: ['veo-openai', 'muse-video', 'ark-video', ...klingAdapters] };

function validate(def) {
    fields(def, 'protocol', ['id', 'name', 'version', 'task', 'adapter', 'auth', 'method', 'path', 'request',
        'output', 'encodes', 'completion', 'edit', 'poll', 'download', 'parameters', 'imageEncoding']);
    if (def.imageEncoding !== undefined) check(def.task === 'image' && def.adapter === 'openai' &&
        def.imageEncoding === 'url-json' && !def.edit, 'imageEncoding');
    if (def.edit !== undefined) check(def.task === 'image' && relative(def.edit) && !def.edit.includes('{taskId}'), 'edit');
    check(identifier(def.id) && nonBlank(def.name) && Number.isSafeInteger(def.version) && def.version > 0, 'version');
    check(relative(def.path) && !def.path.includes('{taskId}') && def.method === 'POST' &&
        ['google', 'bearer', 'ttapi', 'header'].includes(def.auth), 'operation');
    check(Array.isArray(def.encodes) && isRecord(def.request) && isRecord(def.output), 'mapping');
    check(!chatFamilies.has(def.id) || def.adapter === def.id, 'adapter');
    if (def.task !== 'video') check(!def.poll && !def.download, 'operation');
    if (def.task === 'chat' && def.parameters) {
        fields(def.parameters, 'parameters', ['reasoning.effort']);
        const levels = def.parameters['reasoning.effort'];
        check(def.encodes.includes('reasoning.effort') && Array.isArray(levels) && levels.length > 0 &&
            levels.every(nonBlank) && new Set(levels).size === levels.length, 'reasoning.effort');
    }
    if (def.task === 'image' && def.parameters) {
        const allowed = { quality: ['auto', 'low', 'medium', 'high', 'xhigh', 'max', 'standard', 'hd'],
            moderation: ['auto', 'low'], background: ['auto', 'transparent', 'opaque'] };
        fields(def.parameters, 'parameters', Object.keys(allowed));
        for (const [field, values] of Object.entries(def.parameters)) {
            check(Array.isArray(values) && values.every(value => allowed[field].includes(value)) &&
                new Set(values).size === values.length, field);
        }
    }
    for (const [key, value] of Object.entries(def.request)) check(identifier(key) && identifier(value), 'request');
    for (const [key, value] of Object.entries(def.output)) {
        check(identifier(key) && typeof value === 'string' && value.split('.').every(identifier), 'output');
    }
    if (def.task === 'chat') {
        check(chatFamilies.has(def.adapter) && def.completion === 'terminal' &&
            def.encodes.includes('chat'), 'adapter');
        createModelRegistry({ schemaVersion: 1, models: [], deployments: [], endpoints: [],
            protocols: [{ id: def.id, encodes: def.encodes }] });
    } else {
        check(Object.hasOwn(media, def.task) && media[def.task].includes(def.adapter) &&
            def.completion === (def.task === 'video' ? 'poll' : 'asset'), 'adapter');
        if (def.task === 'video') {
            check(relative(def.poll) && def.poll.includes('{taskId}'), 'poll');
            if (def.adapter === 'ark-video' || klingAdapters.includes(def.adapter)) check(!def.download, 'download');
            else check(relative(def.download) && def.download.includes('{taskId}'), 'download');
            if (def.adapter === 'veo-openai') {
                fields(def.parameters, 'parameters', ['seconds']);
                const seconds = def.parameters.seconds;
                check(Array.isArray(seconds) && seconds.length && seconds.every(n => Number.isSafeInteger(n) && n > 0)
                    && new Set(seconds).size === seconds.length, 'poll');
            } else fields(def.parameters, 'parameters', []);
        }
    }
}

function address(provider, modelId, def) {
    const base = new URL(provider.endpoint);
    check(['http:', 'https:'].includes(base.protocol) && !base.username && !base.password && !base.search && !base.hash, 'endpoint');
    if (provider.autoComplete !== false) {
        const prefix = base.pathname.replace(/\/+$/, '').replace(/\/(chat\/completions|responses|images\/(generations|edits)|models(?:\/.*)?|videos)$/i, '');
        base.pathname = prefix.replace(/\/v\d+(beta)?$/i, '') + def.path.replace('{model}', () => encodeURIComponent(modelId));
    }
    return base.href;
}

export function createProtocolCatalog(definitions) {
    const entries = new Map();
    for (const def of snapshot(definitions)) {
        validate(def);
        check(!entries.has(def.id), 'duplicate_protocol');
        entries.set(def.id, def);
    }
    return Object.freeze({
        get: id => entries.get(id),
        list: task => [...entries.values()].filter(def => def.task === task),
        requiresReferenceUrl(model) {
            return Boolean(model?.providerModelId && model.taskType === 'image' &&
                entries.get(model.protocolId)?.imageEncoding === 'url-json');
        },
        imageBody(model, provider, request) {
            const def = this.media(model, provider, 'image');
            if (def.imageEncoding === 'url-json') return this.encodeMedia(model, encodeUrlImage(model.modelId, request));
        },
        encodeMedia(model, body) {
            if (!model?.providerModelId) return body;
            const def = entries.get(model.protocolId);
            check(def?.task === model.taskType && def.adapter === model.protocol, 'protocol');
            return mapRequest(Object.hasOwn(body, 'model') ? { ...body, model: model.modelId } : body, def.request);
        },
        decodeMedia(model, result) {
            const def = entries.get(model.protocolId);
            check(def?.task === model.taskType && def.adapter === model.protocol, 'protocol');
            const decoded = mapOutput(result, def.output);
            return klingAdapters.includes(def.adapter) ? decodeKling(decoded) : decoded;
        },
        media(model, provider, task) {
            const def = entries.get(model.protocolId);
            if (!model?.providerModelId || !provider?.id || provider.id !== model.providerId || model.taskType !== task ||
                def?.task !== task || def.adapter !== model.protocol || task === 'chat' ||
                (model.protocolVersion !== undefined && model.protocolVersion !== def.version)) {
                throw Error('请在设置中检查供应商、模型用途和协议。');
            }
            return def;
        },
        mediaUrl(model, provider, task, operation, taskId) {
            const def = this.media(model, provider, task);
            const path = ({ create: def.path, edit: def.edit || def.path, query: def.poll, download: def.download })[operation];
            check(typeof path === 'string', 'operation');
            if (task === 'image' && provider.autoComplete === false) {
                const endpoint = new URL(address(provider, model.modelId, def));
                endpoint.pathname = endpoint.pathname.replace(/\/+$/, '') || '/';
                if (operation === 'edit' && def.edit && def.edit !== def.path) {
                    // A full generation URL may have a custom prefix. Only replace the declared route.
                    const generation = def.path.replace(/^\/v\d+(?:beta)?\//, '/');
                    const edit = def.edit.replace(/^\/v\d+(?:beta)?\//, '/');
                    if (!endpoint.pathname.endsWith(edit)) {
                        check(endpoint.pathname.endsWith(generation), 'edit');
                        endpoint.pathname = endpoint.pathname.slice(0, -generation.length) + edit;
                    }
                }
                return endpoint.href;
            }
            if (path.includes('{taskId}')) check(nonBlank(taskId) && !['.', '..'].includes(taskId), 'taskId');
            return address({ endpoint: provider.endpoint, autoComplete: true }, model.modelId, {
                path: path.replace('{taskId}', () => encodeURIComponent(taskId))
            });
        },
        chatConfig(model, provider) {
            const def = entries.get(model.protocolId);
            check(def?.task === 'chat', 'protocolId');
            const { id, modelId } = model;
            const deploymentId = 'provider/' + encodeURIComponent(provider.id) + '/' + encodeURIComponent(id);
            const endpoint = { id: deploymentId + '/' + def.id + '/' + def.version, protocolId: def.id,
                providerId: provider.id, url: address(provider, modelId, def) };
            const capabilities = Object.fromEntries(def.encodes.map(key => [key, { status: 'supported' }]));
            if (def.parameters?.['reasoning.effort']) {
                capabilities['reasoning.effort'].enum = [...def.parameters['reasoning.effort']];
            }
            const deployment = { id: deploymentId, upstreamModelId: modelId, providerId: provider.id,
                profileId: 'builtin/generic-chat', endpointIds: [endpoint.id], defaultEndpointId: endpoint.id, capabilities };
            return { bindings: { [provider.id]: { deploymentId } }, catalog: {
                schemaVersion: 1, protocols: [{ id: def.id, encodes: def.encodes }], endpoints: [endpoint],
                deployments: [deployment], models: [{ id, deploymentIds: [deploymentId] }]
            } };
        }
    });
}

export const protocolCatalog = createProtocolCatalog(published);
for (const [prefix, id] of recommendations) check(nonBlank(prefix) && protocolCatalog.get(id), 'recommendation');

export function recommendProtocol(modelId) {
    const matches = recommendations.filter(([prefix]) => modelId.startsWith(prefix));
    return matches.length === 1 ? protocolCatalog.get(matches[0][1]) : undefined;
}
