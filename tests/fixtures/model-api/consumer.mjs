import { previewCutover } from '../../../js/features/settings/model-cutover.js';
import { splitProviderModels } from '../../../js/features/settings/provider-import.js';
import { providerConnection } from '../../../js/features/execution/provider-access.js';
import { normalizeProviderType } from '../../../js/features/execution/provider-request-utils.js';

export function withFixtureGateway(call) {
    return options => {
        const providers = options.providers ?? [options.provider];
        const model = bindChat(options.model, providers, options.providerId);
        const models = options.models?.map(m => bindChat(m, providers, options.providerId));
        const fetchRef = fixtureGateway([model, ...models ?? []].filter(Boolean), options.fetchRef);
        return call({ ...options, model, models, fetchRef });
    };
}

function boundChatRows(model, providers) {
    if (!model || model.modelApi || (model.taskType && model.taskType !== 'chat')) return [model];
    const source = { id: 'chat', modelId: model.id || 'chat', protocol: 'openai', ...model, taskType: 'chat',
        providerIds: model.providerIds ?? (model.providerId ? [model.providerId] : providers.map(p => p.id)),
        capabilities: { imageInput: model.capabilities?.imageInput ?? model.modelId !== 'gpt-3.5-turbo' } };
    const { models } = splitProviderModels([source], providers);
    const { models: rows } = previewCutover({ models, providers: providers.map(({ apikey, ...p }) => p) }, () => '');
    return rows.map(bound => {
        const { catalog, bindings } = bound.modelApi ?? {};
        if (!catalog) return bound;
        for (const d of catalog.deployments) {
            const supported = { status: 'supported' };
            Object.assign(d.capabilities, { file: supported, audio: supported, video: supported, json: supported,
                temperature: supported, topP: supported, maxOutputTokens: supported, 'search.web': supported,
                'search.images': supported });
            if (model.capabilities?.imageInput === false) d.capabilities.image = { status: 'unsupported' };
            const targets = catalog.endpoints.filter(e => d.endpointIds.includes(e.id)).map(e => ({ ...e, version: 1 }));
            bindings[d.providerId].authorization = { deploymentId: d.id, providerId: d.providerId, targets };
        }
        return { ...bound, capabilities: model.capabilities };
    });
}

// Explicit test-only grants. Production migration and gateway tests supply their own configurations.
export function bindChat(model, providers, providerId = '') {
    const rows = boundChatRows(model, providers);
    if (!rows.length || !providerId) return rows[0];
    return rows.find(row => row?.providerId === providerId) || rows[0];
}

// Seed explicitly configured offline consumers through the same protocol projection as Settings.
export function bindFixtureModels(state) {
    const { models } = splitProviderModels(state.models, state.providers);
    const plan = previewCutover({ models, providers: state.providers }, () => '');
    state.models = plan.models;
    state.providers = state.providers.map((site) => {
        const normalized = { ...site, type: normalizeProviderType(site.type, site) };
        const batch = plan.batches.find(item => item.providerId === normalized.id);
        const targets = (batch?.targets || []).filter(t => t.operation !== 'chat').map(t => ({ ...t, version: 1 }));
        return { ...normalized, modelAccess: { targets, connection: providerConnection(normalized) } };
    });
    for (const model of state.models) {
        const binding = model.modelApi?.bindings?.[model.providerId];
        if (!binding) continue;
        const batch = plan.batches.find(item => item.providerId === model.providerId);
        binding.authorization = { deploymentId: binding.deploymentId, providerId: model.providerId,
            targets: (batch?.targets || []).filter(target => target.deploymentId === binding.deploymentId)
                .map(t => ({ id: t.endpointId, protocolId: t.protocolId, url: t.url, version: 1 })) };
    }
    return state;
}

// Translate isolated upstream fixtures into the same open/read/cancel frames as the local gateway.
// Self contained so that browser tests can exercise the real HTTP bridge.
export function fixtureGateway(models, upstream, providers = [], readConfiguration) {
    const pending = new Map();
    return async (url, options) => {
        if (url !== '/api/model/bridge') throw Error('Unexpected request ' + url);
        const { action, data } = JSON.parse(options.body);
        const reply = result => Response.json({ result });
        const id = data.attemptId;
        if (action === 'open') {
            const config = readConfiguration ? await readConfiguration() : { models, providers };
            const endpoints = config.models.flatMap(m => m.modelApi?.catalog.endpoints ?? []);
            const grants = config.providers.flatMap(p => (p.modelAccess?.targets || []).map(target => ({ ...target, providerId: p.id })));
            const grant = grants.find(t => t.providerId === data.providerId && t.deploymentId === data.deploymentId
                && t.endpointId === data.endpointId && t.protocolId === data.protocolId && t.version === data.authorizationVersion
                && t.operation === data.body?.operation);
            const media = Boolean(grant) || (!readConfiguration && !providers.length && data.body?.operation === 'create' && data.endpointId.startsWith('create/'));
            const target = grant || (media ? { url: decodeURIComponent(data.endpointId.slice(7)), protocolId: data.protocolId } :
                endpoints.find(e => e.id === data.endpointId && e.providerId === data.providerId));
            if (!target || target.protocolId !== data.protocolId) throw Error('Unexpected test endpoint');
            const url = target.url.replace('{taskId}', () => encodeURIComponent(data.body?.taskId || ''));
            const headers = { 'Content-Type': 'application/json', 'X-Target-URL-B64': btoa(url) };
            let payload = JSON.stringify(media ? data.body.json : data.body);
            if (media && data.body.multipart) {
                const bytes = Uint8Array.from(atob(data.body.multipart), c => c.charCodeAt(0));
                payload = await new Response(bytes, { headers: { 'content-type': data.body.contentType } }).formData();
                delete headers['Content-Type'];
            }
            const response = await upstream('/proxy', { method: data.method, body: payload, headers, signal: options.signal });
            const status = response.status ?? (response.ok ? 200 : 500);
            const type = response.headers?.get?.('content-type') ?? 'application/json';
            if (grant) {
                const bytes = response.arrayBuffer ? new Uint8Array(await response.arrayBuffer())
                    : new TextEncoder().encode(response.text ? await response.text() : JSON.stringify(await response.json()));
                if (!options.signal?.aborted) pending.set(id, bytes);
                return reply({ status, headers: { 'content-type': type } });
            }
            let raw;
            if (status >= 400) raw = '{}';
            else if (type.includes('event-stream')) raw = await response.text();
            else {
                const body = response.json ? await response.json() : JSON.parse(await response.text());
                for (const choice of body.choices ?? []) choice.finish_reason ??= 'stop';
                for (const item of body.candidates ?? []) item.finishReason ??= 'STOP';
                if (body.output) body.status ??= 'completed';
                raw = JSON.stringify(body);
            }
            if (!options.signal?.aborted) pending.set(id, new TextEncoder().encode(raw));
            return reply({ status, headers: { 'content-type': type.includes('event-stream') ? type : 'application/json' } });
        }
        const bytes = pending.get(id);
        if (action === 'cancel' || !bytes?.length) {
            pending.delete(id);
            return reply({ done: true });
        }
        pending.set(id, bytes.subarray(32768));
        return reply({ chunk: btoa(String.fromCharCode(...bytes.subarray(0, 32768))) });
    };
}
