import { isRecord, nonBlank, snapshot } from '../contracts/values.js';
import { createModelRegistry } from '../profiles/registry.js';
import { bindingId, convertBindings, convertParameters } from './bindings.js';

const scopes = ['workflows', 'snapshots', 'blueprints'];
const paused = (code, recovery = 'repair_storage') => snapshot({ status: 'paused', code, recovery });

function validRecords(items) {
    return Array.isArray(items) && items.every(item => isRecord(item) && nonBlank(item.id)) &&
        new Set(items.map(item => item.id)).size === items.length;
}

function validSnapshot(value) {
    if (!isRecord(value) || value.schemaVersion !== 1 || !validRecords(value.bindings) ||
        !isRecord(value.catalog) || value.catalog.deployments?.length !== value.bindings.length) return false;
    const registry = createModelRegistry(value.catalog);
    const records = mappingRecords(value.catalog, registry);
    return records.length === value.bindings.length && value.bindings.every((d, i) =>
        nonBlank(d.modelId) && nonBlank(d.providerId) && d.id === bindingId(d.modelId, d.providerId) &&
        records[i].id === d.id && records[i].modelId === d.modelId && records[i].providerId === d.providerId);
}

function mappingRecords(catalog, registry) {
    return catalog.models.flatMap(model => registry.getDeployments(model.id).map(d => {
        registry.getCapabilities(d.id);
        return { id: d.id, modelId: model.id, providerId: d.providerId };
    }));
}

function credentialValues(providers) {
    const secrets = new Set();
    function collect(value) {
        if (nonBlank(value)) secrets.add(value.replace(/^Bearer\s+/i, ''));
        else if (value && typeof value === 'object') Object.values(value).forEach(collect);
    }
    for (const provider of providers) {
        for (const [key, value] of Object.entries(provider)) {
            if (/^(api_?key|token|authorization|cookie|credentials?|secret|password)$/i.test(key)) collect(value);
            if (/headers/i.test(key) && isRecord(value)) {
                for (const [header, field] of Object.entries(value)) {
                    if (/key|token|auth|cookie|secret/i.test(header)) collect(field);
                }
            }
        }
    }
    return secrets;
}

function documentsFor(items, scope, bindings, repairs) {
    return items.map((doc, index) => {
        const docId = nonBlank(doc?.id) ? doc.id : String(index);
        const nodes = doc?.nodes ?? doc?.data?.nodes;
        if (!Array.isArray(nodes)) {
            repairs.push({ code: 'invalid_document', scope, docId, action: 'repair_document' });
            return { id: docId, nodes: [] };
        }
        const converted = [];
        for (const [i, node] of nodes.entries()) {
            const id = nonBlank(node?.id) ? node.id : String(i);
            const issue = code => repairs.push({ code, scope, docId, nodeId: id, action: 'review_node' });
            if (!isRecord(node)) {
                issue('invalid_node');
                continue;
            }
            const data = { ...node.data, ...node };
            if (['ImageGenerate', 'VideoGenerate', 'ArkInference'].includes(node.type)) continue;
            if (!nonBlank(data.apiConfigId)) {
                if (node.type === 'TextChat') issue('missing_model');
                continue;
            }
            const start = repairs.length;
            const modelId = data.apiConfigId;
            const binding = bindings.get(modelId);
            const providerId = nonBlank(data.providerId) ? data.providerId : binding?.preferred;
            const deploymentId = binding?.byProvider.get(providerId);
            if (!deploymentId) issue(binding ? 'unresolved_binding' : 'missing_model');
            if (data.protocolVariantDrafts || data.protocolVariantKey) issue('unsupported_variant');
            const parameters = convertParameters(data.customParams ?? data.params, issue);
            for (const key of ['temperature', 'max_tokens', 'reasoning_effort']) {
                if (data[key] !== undefined) Object.assign(parameters, convertParameters({ [key]: data[key] }, issue));
            }
            converted.push({ id, modelId, providerId, parameters,
                searchEnabled: typeof data.searchEnabled === 'boolean' ? data.searchEnabled : undefined,
                deploymentId: repairs.length === start ? deploymentId : undefined });
        }
        return { id: docId, nodes: converted };
    });
}

function historicalSources(sources) {
    if (!Array.isArray(sources)) return;
    return sources.filter(isRecord).map(({ id, title, url }) => {
        const parsed = nonBlank(url) && URL.canParse(url) ? new URL(url) : null;
        const safe = parsed && ['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password;
        return { id: nonBlank(id) || Number.isSafeInteger(id) ? id : null,
            title: nonBlank(title) ? title : null, url: safe ? parsed.origin + parsed.pathname : null };
    });
}

function historyEntry(entry, secrets) {
    const text = value => nonBlank(value) ? value : null;
    let content = text(entry?.text ?? entry?.content);
    if (content) {
        for (const secret of secrets) content = content.replaceAll(secret, '[redacted]');
        content = content.replace(/Bearer\s+[^\s]+/gi, 'Bearer [redacted]')
            .replace(/([?&](?:key|api_key|token|signature)=)[^&\s]+/gi, '$1[redacted]');
    }
    const usage = {};
    for (const [name, oldName] of [['inputTokens', 'input_tokens'], ['outputTokens', 'output_tokens'],
        ['totalTokens', 'total_tokens'], ['reasoningTokens', 'reasoning_tokens']]) {
        const n = entry?.usage?.[name] ?? entry?.usage?.[oldName];
        if (Number.isSafeInteger(n) && n >= 0) usage[name] = n;
    }
    return { id: text(entry?.id), modelId: text(entry?.modelId), providerId: text(entry?.providerId),
        deploymentId: text(entry?.deploymentId), role: text(entry?.role), text: content,
        searchEnabled: typeof entry?.searchEnabled === 'boolean' ? entry.searchEnabled : undefined,
        reasoningEffort: text(entry?.reasoning_effort ?? entry?.reasoningEffort), usage,
        sources: historicalSources(entry?.search?.sources),
        messages: Array.isArray(entry?.messages) ? entry.messages.map(item => historyEntry(item, secrets)) : undefined };
}

// Never serialize the raw storage, errors, credentials, custom rules or unknown parameter values.
export function preflightModelMigration(raw, { previous } = {}) {
    try {
        if (previous !== undefined) {
            try {
                if (!validSnapshot(previous)) return paused('invalid_snapshot');
            } catch {
                return paused('invalid_snapshot');
            }
        }
        const recovery = previous ? 'restore_then_recheck' : 'repair_storage';
        let source;
        try {
            source = typeof raw === 'string' ? JSON.parse(raw) : raw;
        } catch {
            return paused('invalid_json', recovery);
        }
        if (!isRecord(source) || !validRecords(source.providers) || !validRecords(source.models) ||
            [...scopes, 'history', 'archives'].some(key => source[key] !== undefined && !Array.isArray(source[key]))) {
            return paused('invalid_storage', recovery);
        }
        if (source.schemaVersion !== undefined && source.schemaVersion !== 0) return paused('unsupported_version');
        const repairs = [];
        const secrets = credentialValues(source.providers);
        const { catalog, bindings } = convertBindings(source, repairs, secrets);
        const registry = createModelRegistry(catalog);
        const documents = Object.fromEntries(scopes.map(scope =>
            [scope, documentsFor(source[scope] ?? [], scope, bindings, repairs)]));
        const records = mappingRecords(catalog, registry);
        const credentialsRequired = source.providers.filter(p => credentialValues([p]).size || p.headers).map(p => p.id);
        const report = { schemaVersion: 1, sourceVersion: 0, status: repairs.length ? 'partial' : 'ready',
            catalog, credentialsRequired, repairs, documents,
            history: (source.history ?? []).map(item => historyEntry(item, secrets)),
            archives: (source.archives ?? []).map(item => historyEntry(item, secrets)),
            snapshot: { schemaVersion: 1, bindings: records, catalog } };
        // Fail closed if a credential was reused as a public identifier or model alias.
        const serialized = JSON.stringify(report);
        for (const secret of secrets) {
            if (serialized.includes(JSON.stringify(secret)) ||
                (secret.length >= 8 && serialized.includes(JSON.stringify(secret).slice(1, -1)))) {
                return paused('sensitive_reference');
            }
        }
        return snapshot(report);
    } catch {
        return paused('invalid_storage');
    }
}
