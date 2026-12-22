export class ModelContractError extends Error {
    constructor(code, path) {
        super(`${code} (${path})`);
        this.name = 'ModelContractError';
        this.code = code;
        this.path = path;
    }
}

export function check(condition, path, code = 'invalid_request') {
    if (!condition) throw new ModelContractError(code, path);
}

export function nonBlank(value) {
    return typeof value === 'string' && value.trim().length > 0;
}

export function isRecord(value) {
    return value !== null && typeof value === 'object' &&
        [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

export function fields(value, path, allowed) {
    check(isRecord(value), path);
    for (const key of Object.keys(value)) check(allowed.includes(key), `${path}.${key}`, 'unknown_field');
}

// Copy JSON data without coercing NaN to null or freezing caller-owned objects.
export function snapshot(value, path = 'request', parents = new Set()) {
    if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) return value;
    check(!parents.has(value) && (Array.isArray(value) || isRecord(value)), path, 'invalid_value');
    parents.add(value);
    const copy = Array.isArray(value)
        ? Array.from(value, (item, i) => snapshot(item, `${path}[${i}]`, parents))
        : Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)
            .map(([key, item]) => [key, snapshot(item, `${path}.${key}`, parents)]));
    parents.delete(value);
    return Object.freeze(copy);
}
