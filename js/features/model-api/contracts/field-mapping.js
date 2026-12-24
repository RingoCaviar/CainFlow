import { check } from './values.js';

export function mapRequest(body, mapping) {
    const encoded = {};
    for (const [key, value] of Object.entries(body)) {
        const target = Object.hasOwn(mapping, key) ? mapping[key] : key;
        check(!Object.hasOwn(encoded, target) && !Object.hasOwn(Object.prototype, target), 'duplicate_target');
        encoded[target] = value;
    }
    return encoded;
}

// Partial stream frames and media status replies may omit a mapped path.
export function mapOutput(source, mapping) {
    if (!Object.keys(mapping).length) return source;
    const decoded = { ...source };
    for (const [name, path] of Object.entries(mapping)) {
        const value = path.split('.').reduce((item, field) => item?.[field], source);
        if (value !== undefined) decoded[name] = value;
    }
    return decoded;
}
