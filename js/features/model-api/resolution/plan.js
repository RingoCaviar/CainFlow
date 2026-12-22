import { check, fields, isRecord, nonBlank, snapshot } from '../contracts/values.js';

export function grantVersion(auth, deployment, endpoint) {
    if (auth?.deploymentId !== deployment.id || auth.providerId !== deployment.providerId ||
        !Array.isArray(auth.targets)) return;
    const targets = auth.targets.filter(target => target?.id === endpoint.id);
    const [target] = targets;
    if (targets.length !== 1 || target.url !== endpoint.url || target.protocolId !== endpoint.protocolId) return;
    const version = Object.hasOwn(target, 'version') ? target.version : auth.version;
    if (Number.isSafeInteger(version) && version > 0) return version;
}

function location(body, path) {
    check(Array.isArray(path) && path.length, 'uploads.path');
    let parent = body;
    for (const key of path) {
        check((isRecord(parent) && nonBlank(key) || Array.isArray(parent) && Number.isSafeInteger(key)) &&
            Object.hasOwn(parent, key), 'uploads.path');
        parent = parent[key];
    }
    check(parent === null, 'uploads.path');
    return path.slice(0, -1).reduce((node, key) => node[key], body);
}

export function makePlan(encoded, input, context) {
    fields(encoded, 'encoding', ['body', 'uploads', 'method', 'responseMode']);
    const { body, uploads = [], method = 'POST', responseMode = input.stream ? 'events' : 'json' } = encoded;
    check(isRecord(body) && method === 'POST' && ['events', 'json'].includes(responseMode), 'encoding');
    check(!input.stream || responseMode === 'events', 'stream');
    check(Array.isArray(uploads), 'uploads');
    const assets = {};
    const ids = new Set(input.request.messages.flatMap(m => m.content)
        .filter(p => p.source?.kind === 'asset').map(p => p.source.assetId));
    for (const id of ids) {
        check(Object.hasOwn(context.assets ?? {}, id) && Number.isSafeInteger(context.assets[id]), 'asset', 'missing_version');
        Object.defineProperty(assets, id, { value: context.assets[id], enumerable: true });
    }
    const paths = new Set();
    for (const slot of uploads) {
        fields(slot, 'upload', ['path', 'assetId']);
        const key = JSON.stringify(slot.path);
        check(ids.has(slot.assetId) && !paths.has(key), 'upload');
        paths.add(key);
        location(body, slot.path);
    }
    const timeoutMs = context.timeoutMs ?? 60000;
    check(Number.isSafeInteger(timeoutMs) && timeoutMs > 0, 'timeoutMs');
    return snapshot({ ...input, method, body, uploads, responseMode, assets, timeoutMs,
        operation: 'chat' });
}

export function bindUploads(plan, context, files) {
    check(isRecord(files) && Object.keys(files).every(id => plan.uploads.some(slot => slot.assetId === id)), 'files');
    for (const [id, version] of Object.entries(plan.assets)) {
        check(context.assets?.[id] === version, 'asset', 'stale_asset');
    }
    const body = structuredClone(plan.body);
    for (const { assetId, path } of plan.uploads) {
        const file = files[assetId];
        fields(file, 'file', ['version', 'fileId']);
        check(file.version === plan.assets[assetId] && nonBlank(file.fileId), 'file', 'invalid_upload');
        location(body, path)[path.at(-1)] = file.fileId;
    }
    return snapshot({ ...plan, body });
}

// Hide media, tool payloads and extension values even when the adapter renames their fields.
export function previewBody(plan) {
    const hidden = new Set();
    function collect(value) {
        if (value && typeof value === 'object') Object.values(value).forEach(collect);
        else if (value !== undefined && value !== null) hidden.add(value);
    }
    for (const message of plan.request.messages) {
        for (const part of message.content) {
            collect(part.source?.data);
            collect(part.source?.url);
            collect(part.source?.fileId);
            collect(part.arguments);
            collect(part.result);
            if (part.arguments !== undefined) hidden.add(JSON.stringify(part.arguments));
            if (part.result !== undefined) hidden.add(JSON.stringify(part.result));
        }
    }
    for (const [key, value] of Object.entries(plan.parameters)) {
        if (key.includes('.') && !key.startsWith('reasoning.')) collect(value);
    }
    const strings = [...hidden].filter(item => typeof item === 'string' && item.length);
    return JSON.parse(JSON.stringify(plan.body, (_, value) => {
        if (hidden.has(value)) return '[redacted]';
        if (typeof value === 'string' && strings.some(secret => value.includes(secret))) return '[redacted]';
        return value;
    }));
}
