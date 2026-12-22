import { check, fields, isRecord, nonBlank, snapshot } from '../contracts/values.js';
import { effective, registerTypes, typed } from './capabilities.js';

const generic = { id: 'builtin/generic-chat', revision: 1, capabilities: { chat: { status: 'supported' } } };

function index(items, keys, path) {
    check(Array.isArray(items), path);
    const map = new Map();
    for (const item of items) {
        fields(item, path, ['id', ...keys]);
        check(nonBlank(item.id) && !map.has(item.id), path, 'invalid_id');
        map.set(item.id, item);
    }
    return map;
}

function ids(list, path) {
    check(Array.isArray(list) && list.length && list.every(nonBlank) && new Set(list).size === list.length, path);
    return list;
}

function build(input) {
    const c = snapshot(input, 'catalog');
    fields(c, 'catalog', ['schemaVersion', 'extensions', 'profiles', 'protocols', 'endpoints', 'deployments',
        'models', 'transport', 'security']);
    check(c.schemaVersion === 1, 'schemaVersion', 'unsupported_version');
    const types = registerTypes(c.extensions);
    const profiles = index(c.profiles ?? [], ['revision', 'parent', 'capabilities', 'overrides', 'rules'], 'profiles');
    for (const profile of profiles.values()) {
        check(/^(user|community)\/.+/.test(profile.id) && Number.isSafeInteger(profile.revision) &&
            profile.revision > 0 && (profile.parent === undefined || nonBlank(profile.parent)), 'profile');
        if (profile.rules === undefined) continue;
        check(Array.isArray(profile.rules), 'rules');
        for (const rule of profile.rules) {
            fields(rule, 'rule', ['when', 'require', 'forbid', 'oneOf']);
            check(isRecord(rule.when) && Object.entries(rule.when).every(([k, v]) => typed(v, types[k])), 'when');
            for (const key of ['require', 'forbid', 'oneOf']) {
                if (rule[key] !== undefined) check(ids(rule[key], key).every(k =>
                    Object.hasOwn(types, k) && types[k] !== 'feature'), key);
            }
        }
    }
    profiles.set(generic.id, generic);
    const protocols = index(c.protocols, ['encodes', 'limits'], 'protocols');
    for (const protocol of protocols.values()) {
        check(ids(protocol.encodes, 'encodes').every(k => Object.hasOwn(types, k)), 'encodes', 'unknown_capability');
    }
    const endpoints = index(c.endpoints, ['providerId', 'protocolId', 'url', 'limits', 'idempotency', 'encoding'], 'endpoints');
    for (const endpoint of endpoints.values()) {
        if (endpoint.encoding !== undefined) check(isRecord(endpoint.encoding), 'encoding');
        if (endpoint.idempotency === undefined) continue;
        fields(endpoint.idempotency, 'idempotency', ['operation', 'ttlMs']);
        check(endpoint.idempotency.operation === 'chat' && Number.isSafeInteger(endpoint.idempotency.ttlMs) &&
            endpoint.idempotency.ttlMs > 0, 'idempotency');
    }
    const deployments = index(c.deployments, ['providerId', 'profileId', 'upstreamModelId', 'endpointIds',
        'defaultEndpointId', 'capabilities', 'overrides'], 'deployments');
    const models = index(c.models, ['deploymentIds'], 'models');

    function getDeployments(id) {
        check(models.has(id), 'model', 'missing_model');
        return Object.freeze(ids(models.get(id).deploymentIds, 'deploymentIds').map(key => {
            check(deployments.has(key), 'deploymentId', 'missing_deployment');
            return deployments.get(key);
        }));
    }

    function expand(deployment) {
        const chain = [];
        let id = deployment.profileId;
        do {
            check(profiles.has(id), 'profileId', 'missing_profile');
            const profile = profiles.get(id);
            check(!chain.includes(profile), 'parent', 'profile_cycle');
            check(chain.length < 3, 'parent', 'profile_depth');
            chain.unshift(profile);
            id = profile.parent;
        } while (id !== undefined);
        return chain;
    }

    function resolve(id, lock) {
        const d = deployments.get(id);
        check(d && nonBlank(d.providerId) && nonBlank(d.upstreamModelId), 'deploymentId', 'missing_deployment');
        const allowed = ids(d.endpointIds, 'endpointIds');
        check(allowed.includes(d.defaultEndpointId), 'defaultEndpointId', 'invalid_endpoint');
        check(lock === undefined || allowed.includes(lock), 'endpointId', 'invalid_lock');
        const chain = expand(d);
        const layers = [
            ...chain.map(p => [p.id, p.capabilities]),
            ...chain.map(p => ['shared:' + p.id, p.overrides]),
            ['deployment:' + id, d.capabilities], ['override:' + id, d.overrides]
        ];
        const candidates = (lock === undefined ? allowed : [lock]).map(key => {
            const endpoint = endpoints.get(key);
            check(endpoint && endpoint.providerId === d.providerId && nonBlank(endpoint.url) &&
                URL.canParse(endpoint.url), 'endpoint', 'invalid_endpoint');
            const url = new URL(endpoint.url);
            check(['https:', 'http:'].includes(url.protocol) && !url.username && !url.password &&
                !url.hash && !url.search, 'url', 'invalid_endpoint');
            const protocol = protocols.get(endpoint.protocolId);
            check(protocol, 'protocolId', 'missing_protocol');
            const limits = [['protocol:' + protocol.id, protocol.limits], ['endpoint:' + key, endpoint.limits],
                ['transport', c.transport], ['security', c.security]];
            return { endpoint, ...effective(types, layers, limits, protocol) };
        });
        const support = {};
        for (const name of Object.keys(types)) {
            const states = candidates.map(item => item.capabilities[name].status);
            support[name] = states.includes('supported') ? 'supported' : states.includes('unknown') ? 'unknown' : 'unsupported';
        }
        return snapshot({ deployment: d, types, candidates, support, security: c.security ?? {},
            rules: chain.flatMap(p => p.rules ?? []),
            revisions: chain.map(p => [p.id, p.revision]) });
    }
    return { resolve, getDeployments };
}

// Replace the entire immutable generation atomically. Never cache requests or authorization.
export function createModelRegistry(input, { cacheSize = 128 } = {}) {
    check(Number.isSafeInteger(cacheSize) && cacheSize >= 0, 'cacheSize');
    let catalog = build(input);
    let generation = 1;
    const cache = new Map();
    return Object.freeze({
        get generation() { return generation; },
        replace(next) {
            catalog = build(next);
            generation++;
            cache.clear();
        },
        getDeployments: id => catalog.getDeployments(id),
        getCapabilities(id, lock) {
            check(nonBlank(id) && (lock === undefined || nonBlank(lock)), 'binding');
            const key = JSON.stringify([id, lock]);
            if (cache.has(key)) return cache.get(key);
            const item = catalog.resolve(id, lock);
            if (cacheSize) {
                if (cache.size >= cacheSize) cache.delete(cache.keys().next().value);
                cache.set(key, item);
            }
            return item;
        }
    });
}
