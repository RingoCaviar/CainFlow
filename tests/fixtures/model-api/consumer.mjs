import { previewCutover } from '../../../js/features/settings/model-cutover.js';

export function withFixtureGateway(call) {
    return options => {
        const providers = options.providers ?? [options.provider];
        const model = bindChat(options.model, providers);
        const models = options.models?.map(m => bindChat(m, providers));
        const fetchRef = fixtureGateway([model, ...models ?? []].filter(Boolean), options.fetchRef);
        return call({ ...options, model, models, fetchRef });
    };
}

// Explicit test-only grants. Production migration and gateway tests supply their own configurations.
export function bindChat(model, providers) {
    if (!model || model.modelApi || (model.taskType && model.taskType !== 'chat')) return model;
    const source = { id: 'chat', modelId: model.id || 'chat', protocol: 'openai', ...model, taskType: 'chat',
        providerIds: model.providerIds ?? (model.providerId ? [model.providerId] : providers.map(p => p.id)),
        capabilities: { imageInput: model.capabilities?.imageInput ?? model.modelId !== 'gpt-3.5-turbo' } };
    const { models: [bound] } = previewCutover({ models: [source], providers: providers.map(({ apikey, ...p }) => p) }, () => '');
    const { catalog, bindings } = bound.modelApi;
    for (const d of catalog.deployments) {
        const supported = { status: 'supported' };
        Object.assign(d.capabilities, { file: supported, audio: supported, video: supported, json: supported,
            temperature: supported, topP: supported, maxOutputTokens: supported, 'search.web': supported,
            'search.images': supported });
        const targets = catalog.endpoints.filter(e => d.endpointIds.includes(e.id)).map(e => ({ ...e, version: 1 }));
        bindings[d.providerId].authorization = { deploymentId: d.id, providerId: d.providerId, targets };
    }
    return { ...bound, capabilities: model.capabilities };
}

// Translate isolated upstream fixtures into the same open/read/cancel frames as the local gateway.
// Self contained so that browser tests can exercise the real HTTP bridge.
export function fixtureGateway(models, upstream, providers = []) {
    const endpoints = models.flatMap(m => m.modelApi?.catalog.endpoints ?? []);
    const grants = providers.flatMap(p => (p.modelAccess?.targets || []).map(target => ({ ...target, providerId: p.id })));
    const pending = new Map();
    return async (url, options) => {
        if (url !== '/api/model/bridge') throw Error('Unexpected request ' + url);
        const { action, data } = JSON.parse(options.body);
        const reply = result => Response.json({ result });
        const id = data.attemptId;
        if (action === 'open') {
            const grant = grants.find(t => t.providerId === data.providerId && t.deploymentId === data.deploymentId
                && t.endpointId === data.endpointId && t.protocolId === data.protocolId && t.version === data.authorizationVersion
                && t.operation === data.body?.operation);
            const media = Boolean(grant) || (!providers.length && data.body?.operation === 'create' && data.endpointId.startsWith('create/'));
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
                if (!options.signal?.aborted) pending.set(id, new Uint8Array(await response.arrayBuffer()));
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
