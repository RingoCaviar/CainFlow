import { getOpenAiImageCapabilities } from '../execution/openai-image-capabilities.js';
import { getModelProviderIds, normalizeProviderType } from '../execution/provider-request-utils.js';
import { commitCutover, previewCutover } from './model-cutover.js';
import { createHttpBridge, preflightModelMigration, protocolCatalog } from '../model-api/index.js';

const chat = new Map([['openai', 'openai-chat'], ['responses', 'openai-responses'], ['google', 'google-generate-content']]);
const localFailures = new Set(['reauthorization_required', 'credential_required', 'protection_failed', 'invalid_target']);

function validEndpoint(site) {
    if (!URL.canParse(site.endpoint) || /[?#\\\s]/.test(site.endpoint)) return false;
    const url = new URL(site.endpoint);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
}

function equivalentProtocol(row, provider, binding) {
    if (row.protocolVariant || row.protocolOverrides || row.variant || row.profileId) return '';
    const protocolId = row.taskType === 'chat' ? chat.get(row.protocol) : row.protocol;
    if (!protocolId || protocolCatalog.get(protocolId)?.task !== row.taskType) return '';
    if (!row.modelApi) return protocolId;
    const deployment = row.modelApi.catalog?.deployments?.find(d => d.id === binding?.deploymentId);
    const endpoint = row.modelApi.catalog?.endpoints?.find(e => e.id === deployment?.defaultEndpointId);
    if (deployment?.upstreamModelId !== row.modelId || deployment.providerId !== provider.id ||
        endpoint?.protocolId !== protocolId || endpoint.encoding || deployment.endpointIds?.length !== 1) return '';
    if (row.taskType === 'chat') {
        if (!validEndpoint(provider)) return '';
        const config = protocolCatalog.chatConfig({ ...row, protocolId }, provider);
        if (config.catalog.endpoints[0].url !== endpoint.url) return '';
    }
    return protocolId;
}

function splitBindings(models, providers, protectedSites) {
    const result = [], groups = new Map(), mapping = [], repairs = [];
    const byId = new Map(providers.map(p => [p.id, p]));
    for (const row of models) {
        const sites = getModelProviderIds(row);
        if (row.providerModelId || sites.some(id => protectedSites.has(id))) {
            result.push(row);
            continue;
        }
        if (!sites.length || !row.modelId || !sites.some(id => byId.has(id))) {
            repairs.push({ modelId: row.id, code: !row.modelId ? 'missing_upstream_model' : 'missing_provider' });
            result.push(row);
            continue;
        }
        for (const providerId of sites) {
            const provider = byId.get(providerId);
            if (!provider) {
                repairs.push({ providerId, modelId: row.id, upstreamModelId: row.modelId, taskType: row.taskType,
                    protocol: row.protocol, code: 'missing_provider' });
                continue;
            }
            const key = JSON.stringify([providerId, row.modelId]);
            const group = groups.get(key) || { id: 'import-' + encodeURIComponent(key), rows: new Map() };
            groups.set(key, group);
            const id = sites.length === 1 ? row.id : 'site-' + encodeURIComponent(JSON.stringify([row.id, providerId]));
            const binding = row.modelApi?.bindings?.[providerId];
            const protocolId = equivalentProtocol(row, provider, binding);
            const previous = group.rows.get(row.taskType);
            const model = previous || { ...row, id, providerId, providerIds: [providerId], providerModelId: group.id,
                protocolId, protocolVersion: protocolCatalog.get(protocolId)?.version };
            if (!previous) {
                // Never expose another site's old grants, even when staging this site fails.
                delete model.modelApi;
                model.imports = [];
                group.rows.set(row.taskType, model);
                result.push(model);
            }
            if (!protocolId || model.protocolId !== protocolId) {
                model.protocolId = '';
                delete model.protocolVersion;
                repairs.push({ providerId, modelId: model.id, code: previous ? 'conflicting_protocol' : 'missing_protocol' });
            }
            mapping.push({ from: row.id, providerId, to: model.id, taskType: row.taskType,
                protocol: row.protocol, deploymentId: binding?.deploymentId });
            model.imports.push({ id: row.id, deploymentId: binding?.deploymentId, single: sites.length === 1 });
        }
    }
    return { models: result, mapping, repairs };
}

export async function importProviderSession(storage, key, listUrl, bridge = createHttpBridge()) {
    const raw = storage.getItem(key);
    if (!raw) return;
    const data = JSON.parse(raw);
    const imported = data.modelMigration?.providerImport;
    if ((data.providers != null && !Array.isArray(data.providers)) ||
        (data.models != null && !Array.isArray(data.models)) ||
        (data.modelMigration && data.modelMigration.schemaVersion !== 1) ||
        (imported && (imported.version !== 1 || !Array.isArray(imported.mapping)))) {
        throw new Error('无法读取旧配置，已停止导入');
    }
    if (!data.providers?.length || !data.models) return;
    const refresh = new Set(data.models.filter(row => {
        const definition = protocolCatalog.get(row.protocolId);
        return row.providerModelId && definition && definition.version !== row.protocolVersion &&
            !data.modelMigration?.repairs?.some(r => r.providerId === row.providerId && localFailures.has(r.code));
    }).map(row => row.providerId));
    if (!refresh.size && data.models.every(row => row.providerModelId) && (imported || data.models.length)) return;
    const original = { models: data.models, providers: data.providers };
    // Don't rotate a shared grant while an existing media job still depends on it.
    // Legacy profiles and model-specific media variants need an equivalent published definition.
    const pendingMedia = data.models.filter(m => !m.providerModelId && m.taskType !== 'chat' &&
        (m.mediaProfiles || m.protocolVariant || m.variant || protocolCatalog.get(m.protocol)?.task !== m.taskType ||
        (m.protocol === 'openai' && getOpenAiImageCapabilities(m.modelId)) || m.taskType === 'video'));
    const protectedSites = new Set(pendingMedia.flatMap(getModelProviderIds));
    const openNodes = (data.workflowTabs || []).flatMap(tab => tab?.data?.nodes || []);
    for (const node of [...(data.nodes || []), ...openNodes]) {
        const binding = node.mediaTaskBinding || node.data?.mediaTaskBinding;
        if (!binding) continue;
        for (const task of [binding, ...(binding.earlier || [])]) {
            if (task.publication === 'completed' || task.generation === 'failed') continue;
            if (!task.providerId) return;
            protectedSites.add(task.providerId);
        }
    }
    // Explicit deployments without desktop access records belong to a separate execution context.
    // They cannot safely be replaced with locally generated grants.
    for (const row of data.models) {
        if (row.modelApi && !row.providerModelId) {
            for (const id of getModelProviderIds(row)) {
                const site = data.providers.find(provider => provider.id === id);
                if (site && !site.modelAccess) protectedSites.add(id);
            }
        }
    }
    // Keep all bindings of a shared legacy row together until every one can be converted.
    let size;
    do {
        size = protectedSites.size;
        for (const row of data.models) {
            const sites = getModelProviderIds(row);
            if (sites.some(id => protectedSites.has(id))) sites.forEach(id => protectedSites.add(id));
        }
    } while (size !== protectedSites.size);
    if (data.providers.every(site => protectedSites.has(site.id))) return;
    const preflight = preflightModelMigration(original, { previous: data.modelMigration?.backup });
    if (preflight.status === 'paused') throw new Error('无法读取旧配置，已停止导入');
    const split = splitBindings(data.models, data.providers, protectedSites);
    for (const entry of split.mapping) refresh.add(entry.providerId);
    if (imported && !refresh.size) return;
    const { models, repairs } = split;
    const mapping = [...(imported?.mapping || []), ...split.mapping];
    for (const issue of data.modelMigration?.repairs || []) {
        if (!refresh.has(issue.providerId) || issue.code === 'conflicting_protocol') repairs.push(issue);
    }
    const providers = data.providers.map(p => ({ ...p, type: normalizeProviderType(p.type, p) }));
    const next = { providers, models, modelMigration: data.modelMigration };
    for (const site of data.providers) {
        if (imported && !refresh.has(site.id)) continue;
        if (protectedSites.has(site.id)) {
            repairs.push({ providerId: site.id, code: 'retained_legacy' });
            continue;
        }
        try {
            if (!validEndpoint(site)) throw new Error('invalid_target');
            const catalog = site.modelAccess?.targets?.find(target => target.operation === 'models');
            if (!site.apikey && (!Number.isSafeInteger(catalog?.version) || catalog.version <= 0)) {
                throw new Error('credential_required');
            }
            const plan = previewCutover(next, listUrl, site.id);
            const targets = plan.batches[0].targets;
            if (!targets.some(t => t.operation === 'models') ||
                targets.some(t => new URL(t.url).origin !== new URL(site.endpoint).origin)) {
                throw new Error('invalid_target');
            }
            await commitCutover(next, plan, bridge, () => true, '', { guided: true, atomic: true });
        } catch (error) {
            // A broken bridge or database is not evidence that a particular user's key is bad.
            if (!localFailures.has(error.message)) throw error;
            repairs.push({ providerId: site.id, code: error.message === 'invalid_target' ? 'invalid_target' : 'credential_required' });
            const provider = next.providers.find(p => p.id === site.id);
            if (provider.modelAccess) provider.modelAccess = { targets: [] };
        }
    }
    next.modelMigration = { ...next.modelMigration, schemaVersion: 1, backup: data.modelMigration?.backup || preflight.snapshot,
        providerImport: { version: 1, mapping }, repairs: [...new Map(repairs.map(item => [JSON.stringify(item), item])).values()] };
    if (storage.getItem(key) !== raw) throw new Error('导入期间配置已变化');
    storage.setItem(key, JSON.stringify({ ...data, ...next }));
    await storage.waitForKey(key, { rollbackTo: raw });
}
