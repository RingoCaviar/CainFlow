import { check, fields, isRecord, nonBlank, snapshot } from '../contracts/values.js';
import { createModelRegistry } from './registry.js';

const format = 'cainflow.model-library';
const generic = 'builtin/generic-chat';
const kinds = ['profiles', 'protocols', 'templates'];
const byId = (items, id) => items.find(item => item.id === id);
const resourceId = /^(user|community)\/[\w.-]+(?:\/[\w.-]+)*$/;
const canonical = value => JSON.stringify(value, (_, v) => isRecord(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);

export function emptyLibrary() {
    return { profiles: [], protocols: [], templates: [] };
}

export function flattenProfile(resources, id, copyId) {
    const chain = [];
    while (id) {
        const row = id === generic ? { capabilities: { chat: { status: 'supported' } } } : byId(resources.profiles, id);
        check(row && chain.length < 3 && !chain.includes(row), 'parent');
        chain.unshift(row);
        id = row.parent;
    }
    const capabilities = {};
    for (const layer of ['capabilities', 'overrides']) for (const profile of chain) {
        for (const [key, rule] of Object.entries(profile[layer] ?? {})) {
            if (rule.clear) { delete capabilities[key]; continue; }
            const target = capabilities[key] ??= {};
            for (const [field, value] of Object.entries(rule)) {
                if (value?.clear) delete target[field];
                else target[field] = value;
            }
        }
    }
    return libraryPackage({ ...emptyLibrary(), profiles: [{ id: copyId, revision: 1,
        capabilities, rules: chain.flatMap(p => p.rules ?? []) }] });
}

function safe(value) {
    if (typeof value === 'string') {
        check(!/^(?:[a-z]:[\\/]|\/|file:|data:|javascript:|bearer\s)|[<>\\]|[\r\n]|[?&][^\s=?&]+=/i.test(value), 'private_value');
    } else if (value && typeof value === 'object') {
        for (const [key, item] of Object.entries(value)) {
            check(!/(__proto__|constructor|prototype|api.?key|cookie|secret|password|token$|auth(?!Method)|headers?|script|history)/i.test(key), 'private_field');
            check(!/^(?:b64_json|base64|(?:image|video|audio|file)_?url|attachments|messages|prompt)$/i.test(key), 'private_field');
            safe(item);
        }
    }
}

function validateResource(kind, row) {
    check(nonBlank(row.id) && resourceId.test(row.id) && Number.isSafeInteger(row.revision) && row.revision > 0, 'resource');
    safe(row);
    if (kind === 'templates') {
        fields(row, 'template', ['id','revision','url','authMethod','profileId','protocolId','upstreamModelId','overrides']);
        const url = new URL(row.url);
        check(url.protocol === 'https:' && !url.username && !url.password && !/[?#\s"']/.test(row.url) &&
            url.hostname.includes('.') && !/^[\d.]+$|\.local$|\.internal$/i.test(url.hostname), 'public_url');
        check(nonBlank(row.upstreamModelId) && nonBlank(row.profileId) && nonBlank(row.protocolId) &&
            ['bearer','header','query','none'].includes(row.authMethod), 'template');
    }
    if (kind === 'profiles') {
        fields(row, 'profile', ['id','revision','parent','capabilities','overrides','rules']);
    }
    if (kind === 'protocols') {
        fields(row, 'protocol', ['id','revision','adapter','limits','encodes']);
        check(['openai-chat','openai-responses','google-generate-content'].includes(row.adapter), 'adapter');
    }
}

export function libraryPackage(resources, { includeOverrides = false } = {}) {
    const copy = structuredClone(resources);
    fields(copy, 'resources', kinds);
    const dependencies = new Set();
    for (const kind of kinds) {
        check(Array.isArray(copy[kind]), kind);
        for (const row of copy[kind]) {
            if (kind === 'templates' && !includeOverrides) delete row.overrides;
            validateResource(kind, row);
            for (const id of [row.parent, row.profileId, row.protocolId]) if (id) dependencies.add(id);
        }
    }
    return snapshot({ format, schemaVersion: 1, metadata: { revision: 1 }, resources: copy, dependencies: [...dependencies] });
}

// Compare each overridden field against the prior and incoming declarations.
export function mergeProfile(previous, incoming) {
    const result = structuredClone(incoming);
    const warnings = [];
    const overrides = { ...result.overrides };
    for (const [key, rule] of Object.entries(previous.overrides ?? {})) {
        if (rule.clear) { overrides[key] = rule; continue; }
        for (const [field, local] of Object.entries(rule)) {
            const old = previous.capabilities?.[key]?.[field];
            const next = incoming.capabilities?.[key]?.[field];
            if (canonical(local) === canonical(next)) continue;
            if (canonical(old) !== canonical(next)) warnings.push({ key, field, code: next === undefined ? 'removed' : 'override' });
            overrides[key] = { ...overrides[key], [field]: local };
        }
    }
    if (Object.keys(overrides).length) result.overrides = overrides;
    return { result, warnings };
}

export function templateCatalog(resources, template, providerId, modelId) {
    const protocol = byId(resources.protocols, template.protocolId);
    check(protocol, template.protocolId, 'missing_protocol');
    const { adapter, revision, ...declaration } = protocol;
    const endpoint = { id: modelId + '/endpoint', protocolId: adapter, url: template.url, providerId };
    const deployment = { id: modelId + '/deployment', providerId, upstreamModelId: template.upstreamModelId,
        profileId: template.profileId, endpointIds: [endpoint.id], defaultEndpointId: endpoint.id, overrides: template.overrides };
    return { schemaVersion: 1, profiles: resources.profiles, protocols: [{ ...declaration, id: adapter }],
        endpoints: [endpoint], deployments: [deployment], models: [{ id: modelId, deploymentIds: [deployment.id] }] };
}

function verify(resources, kind, item) {
    const probe = { id: 'user/probe', adapter: 'openai-chat', encodes: ['chat'] };
    const protocol = kind === 'protocols' ? item : probe;
    const template = kind === 'templates' ? item : { profileId: kind === 'profiles' ? item.id : generic,
        protocolId: protocol.id, upstreamModelId: 'test', url: 'https://test.invalid/chat' };
    const profiles = [];
    let parent = byId(resources.profiles, template.profileId);
    while (parent && !profiles.includes(parent)) {
        profiles.push(parent);
        parent = byId(resources.profiles, parent.parent);
    }
    const catalog = templateCatalog({ profiles, protocols: kind === 'templates' ?
        resources.protocols : [protocol] }, template, 'probe', 'probe');
    createModelRegistry(catalog).getCapabilities(catalog.deployments[0].id);
}

export function previewLibrary(local, input, { choices = {}, includeOverrides = false } = {}) {
    const data = typeof input === 'string' ? JSON.parse(input) : snapshot(input);
    check(data.format === format && Number.isSafeInteger(data.schemaVersion), 'format');
    if (data.schemaVersion > 1) return { readOnly: true, original: input };
    check(data.schemaVersion === 1 && isRecord(data.metadata) && Array.isArray(data.dependencies), 'version');
    const incoming = structuredClone(libraryPackage(data.resources, { includeOverrides }).resources);
    const resources = structuredClone(local);
    const conflicts = [], warnings = [], remap = new Map(), changes = [], errors = [];
    const ids = new Set(kinds.flatMap(k => [...local[k], ...incoming[k]].map(row => row.id)));
    const seen = new Set();
    for (const kind of kinds) for (const row of incoming[kind]) {
        check(!seen.has(row.id), row.id, 'duplicate_id');
        check(!kinds.some(k => k !== kind && byId(local[k], row.id)), row.id, 'kind_conflict');
        seen.add(row.id);
        const existing = byId(local[kind], row.id);
        if (existing && canonical(existing) !== canonical(row)) conflicts.push(row.id);
        if (existing && choices[row.id] === 'copy') {
            let i = 1, id;
            do { id = 'user/' + row.id.split('/').at(-1) + '-' + i++; } while (ids.has(id));
            ids.add(id);
            remap.set(row.id, id);
        }
    }
    for (const kind of kinds) for (let row of incoming[kind]) {
        const original = row.id;
        for (const key of ['id','parent','profileId','protocolId']) if (remap.has(row[key])) row[key] = remap.get(row[key]);
        const previous = byId(resources[kind], row.id);
        if (previous) {
            if (canonical(previous) === canonical(row)) continue;
            if (!conflicts.includes(original)) conflicts.push(original);
            const choice = choices[original];
            if (!['replace','merge'].includes(choice)) continue;
            if (choice === 'merge' && kind === 'profiles') {
                const merged = mergeProfile(previous, row);
                warnings.push(...merged.warnings.map(issue => ({ ...issue, id: row.id })));
                row = merged.result;
            }
            resources[kind].splice(resources[kind].indexOf(previous), 1, row);
        } else resources[kind].push(row);
        changes.push(row.id);
    }
    for (const id of data.dependencies) {
        check(nonBlank(id), 'dependency');
        if (id !== generic && !kinds.some(k => byId(resources[k], remap.get(id) ?? id))) errors.push({ id, code: 'missing_dependency' });
    }
    for (const kind of kinds) for (const row of resources[kind]) {
        try { verify(resources, kind, row); }
        catch (error) { errors.push({ id: row.id, code: error.message }); }
    }
    return snapshot({ resources, changes, conflicts, warnings, errors, remap: Object.fromEntries(remap),
        targets: incoming.templates.map(t => t.url), ready: !errors.length });
}

// A partial import must be re-previewed. Dropping a parent also drops its dependent children.
export function repairLibrarySubset(local, input, options) {
    const data = typeof input === 'string' ? JSON.parse(input) : input;
    const resources = structuredClone(data.resources);
    while (true) {
        const pkg = libraryPackage(resources, { includeOverrides: true });
        const plan = previewLibrary(local, pkg, options);
        if (plan.ready) return pkg;
        const invalid = new Set(plan.errors.map(e => e.id));
        let removed = 0;
        for (const kind of kinds) resources[kind] = resources[kind].filter(row => {
            if (!invalid.has(plan.remap[row.id] ?? row.id)) return true;
            removed++;
            return false;
        });
        check(removed > 0, 'dependencies');
    }
}
