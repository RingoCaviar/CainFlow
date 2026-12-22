import { check, isRecord, nonBlank } from '../contracts/values.js';

export function supported(condition, field) {
    check(condition, field, 'unencodable');
}

export function parameters(input, names) {
    const result = {};
    for (const [key, value] of Object.entries(input)) {
        if (key === 'reasoning.enabled' || key === 'reasoning.effort') continue;
        supported(Object.hasOwn(names, key), key);
        const target = names[key];
        check(!Object.hasOwn(result, target), key, 'duplicate_target');
        result[target] = value;
    }
    return result;
}

export function effort(params) {
    const level = params['reasoning.effort'];
    const enabled = params['reasoning.enabled'];
    supported(enabled !== true || (level && level !== 'none'), 'reasoning.enabled');
    return enabled === false ? 'none' : level;
}

export function mediaUrl(source, type) {
    if (source.kind === 'url') return source.url;
    supported(source.kind === 'inline' && source.mimeType && (type === 'file' || source.mimeType.startsWith(type + '/')), type);
    return 'data:' + source.mimeType + ';base64,' + source.data;
}

export function fileRef(source, uploads, path) {
    if (source.kind === 'file') return source.fileId;
    supported(source.kind === 'asset', 'file');
    uploads.push({ path, assetId: source.assetId });
    return null;
}

export function stringify(value) {
    return typeof value === 'string' ? value : JSON.stringify(value);
}

export function valid(condition) {
    check(condition, 'response', 'invalid_response');
}

export async function* packets(response) {
    if (response.mode === 'json') {
        const item = await response.json();
        valid(isRecord(item));
        yield item;
        return;
    }
    for await (const frame of response.events()) {
        if (frame.data.trim() === '[DONE]') {
            yield null;
            return;
        }
        if (frame.event === 'error') {
            yield { error: true };
            return;
        }
        const item = JSON.parse(frame.data);
        valid(isRecord(item));
        yield frame.event === 'message' ? item : { type: frame.event, ...item };
    }
}

export function usage(values) {
    return { type: 'usage.updated', usage: Object.fromEntries(Object.entries(values).filter(([, v]) => v != null)) };
}

export function delta(type, value, blockId = 'body', index) {
    valid(typeof value === 'string');
    return { type: type + '.delta', blockId, delta: value, index };
}

export function* fullCall(callId, name, args) {
    valid(nonBlank(callId) && nonBlank(name) && typeof args === 'string');
    yield { type: 'tool.started', callId, name };
    yield { type: 'tool.arguments.delta', callId, delta: args };
    yield { type: 'tool.completed', callId };
}

export function failure(code = 'provider_error') {
    return { type: 'response.failed', error: { code } };
}
