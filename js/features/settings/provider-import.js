import { getModelProviderIds, normalizeProviderType } from '../execution/provider-request-utils.js';
import { providerConnection } from '../execution/provider-access.js';
import { commitCutover, migrationCatalogVersion, previewCutover } from './model-cutover.js';
import { createHttpBridge, preflightModelMigration, protocolCatalog } from '../model-api/index.js';

const chat = new Map([['openai', 'openai-chat'], ['responses', 'openai-responses'], ['google', 'google-generate-content']]);
const localFailures = new Set(['reauthorization_required', 'credential_required', 'protection_failed', 'invalid_target']);

function validEndpoint(site) {
    if (!URL.canParse(site.endpoint) || /[?#\\\s]/.test(site.endpoint)) return false;
    const url = new URL(site.endpoint);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
}

// A Web session never inherits a gateway credential or another page's grants.
export function webProviderConfiguration(provider, index) {
    const id = String(provider?.id || `prov_import_${index + 1}`);
    const endpoint = typeof provider?.endpoint === 'string' && validEndpoint(provider) ? provider.endpoint : '';
    const name = typeof provider?.name === 'string' && provider.name.trim() ? provider.name.trim() : `导入供应商 ${index + 1}`;
    return { id, endpoint, name, type: normalizeProviderType(provider?.type, provider),
        autoComplete: provider?.autoComplete !== false, modelAccess: { targets: [] },
        connectionVersion: Number.isSafeInteger(provider?.connectionVersion) ? provider.connectionVersion : 0 };
}

export function clearWebModelGrants(models, providerId) {
    for (const model of models) {
        for (const [id, binding] of Object.entries(model.modelApi?.bindings ?? {})) {
            if (!providerId || providerId === id) delete binding.authorization;
        }
    }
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

// Import is the only place that accepts multiple historical supplier bindings.
// For a provider-owned model the owner is authoritative, even if an old list survives.
export function boundProviderModels(models, providers) {
    const available = new Set(providers.map(site => site?.id).filter(id => typeof id === 'string' && id.trim()));
    return models.filter(row => {
        if (!row) return false;
        const sites = getModelProviderIds(row);
        if (!row.providerModelId) return sites.some(id => available.has(id));
        return available.has(row.providerId) && sites.length === 1 && sites[0] === row.providerId;
    });
}

export function splitProviderModels(models, providers) {
    const result = [], groups = new Map(), mapping = [], repairs = [];
    const byId = new Map(providers.map(p => [p.id, p]));
    for (const row of boundProviderModels(models, providers)) {
        const sites = getModelProviderIds(row);
        if (row.providerModelId) {
            result.push(row);
            continue;
        }
        for (const providerId of sites) {
            const provider = byId.get(providerId);
            if (!provider) continue;
            const key = JSON.stringify([providerId, row.modelId]);
            const group = groups.get(key) || { id: 'import-' + encodeURIComponent(key), rows: new Map() };
            groups.set(key, group);
            const id = sites.length === 1 ? row.id : 'site-' + encodeURIComponent(JSON.stringify([row.id, providerId]));
            const binding = row.modelApi?.bindings?.[providerId];
            const protocolId = row.modelId ? equivalentProtocol(row, provider, binding) : '';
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
    const providers = (data.providers || []).map(p => ({ ...p, type: normalizeProviderType(p.type, p) }));
    const rows = data.models || [];
    const owned = boundProviderModels(rows, providers);
    const removed = owned.length !== rows.length;
    const suspended = new Set((data.modelMigration?.repairs || [])
        .filter(r => r.code === 'pending_authorization').map(r => r.providerId));
    const refresh = new Set(owned.filter(row => {
        const definition = protocolCatalog.get(row.protocolId);
        return row.providerModelId && definition && definition.version !== row.protocolVersion &&
            !data.modelMigration?.repairs?.some(r => r.providerId === row.providerId && localFailures.has(r.code));
    }).map(row => row.providerId));
    const retry = new Set(providers.filter(site => (site.apikey || migrationCatalogVersion(site)) &&
        data.modelMigration?.repairs?.some(r => r.providerId === site.id && r.code === 'credential_required'))
        .map(site => site.id));
    // A supplier can fetch its first model before it owns any rows.
    if (!rows.length && !imported) {
        for (const site of providers) {
            if (site.id && site.apikey && !site.modelAccess) refresh.add(site.id);
        }
    }
    if (!retry.size && !refresh.size && !suspended.size &&
        (!rows.length || (!removed && owned.every(row => row.providerModelId) && (imported || owned.length)))) return;
    const original = { models: owned, providers };
    // A submitted job owns its existing grant. Defer only that site's authorization.
    const protectedSites = new Set();
    const openNodes = (data.workflowTabs || []).flatMap(tab => tab?.data?.nodes || []);
    for (const node of [...(data.nodes || []), ...openNodes]) {
        const binding = node.mediaTaskBinding || node.data?.mediaTaskBinding;
        if (!binding) continue;
        for (const task of [binding, ...(binding.earlier || [])]) {
            if (task.publication === 'completed' || task.generation === 'failed') continue;
            if (task.providerId) protectedSites.add(task.providerId);
            else providers.forEach(site => protectedSites.add(site.id));
        }
    }
    for (const id of suspended) if (!protectedSites.has(id)) refresh.add(id);
    const preflight = preflightModelMigration(original, { previous: data.modelMigration?.backup });
    if (preflight.status === 'paused') throw new Error('无法读取旧配置，已停止导入');
    const split = splitProviderModels(owned, providers);
    for (const entry of split.mapping) refresh.add(entry.providerId);
    let changed = !imported || removed || refresh.size > 0;
    for (const id of retry) if (!protectedSites.has(id)) refresh.add(id);
    if (imported && !refresh.size && !removed) return;
    const { models, repairs } = split;
    const owners = new Map(models.map(row => [row.id, row.providerId]));
    const mapping = [...(imported?.mapping || []), ...split.mapping].filter(entry =>
        entry.providerId && owners.get(entry.to) === entry.providerId);
    for (const issue of data.modelMigration?.repairs || []) {
        if (['missing_provider', 'retained_legacy'].includes(issue.code)) continue;
        if (!refresh.has(issue.providerId) || issue.code === 'conflicting_protocol') repairs.push(issue);
    }
    const next = { providers, models, modelMigration: data.modelMigration };
    for (const site of providers) {
        if (!refresh.has(site.id)) continue;
        if (protectedSites.has(site.id)) {
            repairs.push({ providerId: site.id, code: 'pending_authorization' });
            continue;
        }
        const version = migrationCatalogVersion(site);
        try {
            if (!validEndpoint(site)) throw new Error('invalid_target');
            if (!site.apikey && (!Number.isSafeInteger(version) || version <= 0)) {
                throw new Error('credential_required');
            }
            const plan = previewCutover(next, listUrl, site.id);
            const targets = plan.batches[0].targets;
            if (!targets.some(t => t.operation === 'models') ||
                targets.some(t => new URL(t.url).origin !== new URL(site.endpoint).origin)) {
                throw new Error('invalid_target');
            }
            await commitCutover(next, plan, bridge, () => true, '', { guided: true, atomic: true });
            changed = true;
        } catch (error) {
            // A broken bridge or database is not evidence that a particular user's key is bad.
            if (!localFailures.has(error.message)) throw error;
            repairs.push({ providerId: site.id, code: error.message === 'invalid_target' ? 'invalid_target' : 'credential_required' });
            const provider = next.providers.find(p => p.id === site.id);
            if (error.message === 'invalid_target') changed = true;
            if (provider.modelAccess) {
                // Keep only the version for a later local read. No target is usable until
                // the backend verifies the current grant, provider, URL and protocol again.
                const previous = provider.modelAccess;
                provider.modelAccess = { targets: [] };
                if (error.message === 'protection_failed' && version) {
                    provider.modelAccess.retryCatalogVersion = version;
                    provider.modelAccess.connection = providerConnection(site);
                }
                if (previous.targets?.length || previous.retryCatalogVersion !== provider.modelAccess.retryCatalogVersion) changed = true;
            }
        }
    }
    if (!changed) return;
    next.modelMigration = { ...next.modelMigration, schemaVersion: 1, backup: data.modelMigration?.backup || preflight.snapshot,
        providerImport: { version: 1, mapping }, repairs: [...new Map(repairs.map(item => [JSON.stringify(item), item])).values()] };
    if (storage.getItem(key) !== raw) throw new Error('导入期间配置已变化');
    storage.setItem(key, JSON.stringify({ ...data, ...next }));
    await storage.waitForKey(key, { rollbackTo: raw });
}
