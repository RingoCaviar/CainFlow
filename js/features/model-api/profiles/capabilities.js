import { check, fields, isRecord, nonBlank } from '../contracts/values.js';

const standard = {
    chat: 'feature', instructions: 'feature', stream: 'feature', tools: 'feature',
    image: 'feature', audio: 'feature', video: 'feature', file: 'feature',
    'search.web': 'feature', 'search.images': 'feature', json: 'feature', json_schema: 'feature',
    temperature: 'number', topP: 'number', maxOutputTokens: 'integer',
    'reasoning.enabled': 'boolean', 'reasoning.effort': 'string'
};

export function registerTypes(extensions = {}) {
    check(isRecord(extensions), 'extensions');
    for (const [name, type] of Object.entries(extensions)) {
        check(/^[\w-]+(?:\.[\w-]+)+$/.test(name) && !Object.hasOwn(standard, name) &&
            !/^(reasoning|search|generation|model|messages|auth|stream|endpoint)\./.test(name), 'extensions');
        check(['string', 'boolean', 'integer', 'number'].includes(type), 'extensions.type');
    }
    return { ...standard, ...extensions };
}

export function typed(value, type) {
    if (type === 'integer') return Number.isSafeInteger(value);
    if (type === 'number') return Number.isFinite(value);
    if (type === 'string') return nonBlank(value);
    return type === 'boolean' && typeof value === 'boolean';
}

export function inRange(value, rule) {
    return (rule.min === undefined || value >= rule.min) && (rule.max === undefined || value <= rule.max) &&
        (!rule.enum || rule.enum.includes(value));
}

function cleared(value) {
    return isRecord(value) && value.clear === true && Object.keys(value).length === 1;
}

function validate(key, value, type, name) {
    if (key === 'status') check(['supported', 'unknown', 'unsupported'].includes(value), name);
    else if (key === 'enum') check(Array.isArray(value) && value.length && value.every(v => typed(v, type)), name);
    else if (key === 'default') check(typed(value, type), name, 'invalid_default');
    else check(['integer', 'number'].includes(type) && typed(value, type), name, 'invalid_range');
}

function intersect(key, current, limit) {
    if (current === undefined) return limit;
    if (key === 'min') return Math.max(current, limit);
    if (key === 'max') return Math.min(current, limit);
    if (key === 'enum') return current.filter(v => limit.includes(v));
    return [current, limit].includes('unsupported') ? 'unsupported' : limit;
}

export function effective(types, layers, limits, protocol) {
    const capabilities = {};
    const sources = {};
    for (const name of Object.keys(types)) {
        capabilities[name] = {};
        sources[name] = {};
    }
    function merge([source, rules], hard) {
        if (rules === undefined) return;
        check(isRecord(rules), source);
        for (const [name, rule] of Object.entries(rules)) {
            check(Object.hasOwn(types, name), name, 'unknown_capability');
            const target = capabilities[name];
            const remove = !hard && cleared(rule);
            if (!remove) fields(rule, name, hard ? ['status', 'min', 'max', 'enum'] : ['status', 'min', 'max', 'enum', 'default']);
            for (const key of Object.keys(remove ? target : rule)) {
                (sources[name][key] ??= []).push(source);
                if (remove || (!hard && cleared(rule[key]))) {
                    delete target[key];
                    continue;
                }
                validate(key, rule[key], types[name], name);
                target[key] = hard ? intersect(key, target[key], rule[key]) : rule[key];
            }
        }
    }
    for (const layer of layers) merge(layer, false);
    for (const [name, rule] of Object.entries(capabilities)) {
        check(!(rule.min > rule.max), name, 'invalid_range');
        if (rule.default !== undefined) check(inRange(rule.default, rule), name, 'invalid_default');
    }
    for (const limit of limits) merge(limit, true);
    for (const [name, rule] of Object.entries(capabilities)) {
        check(!(rule.min > rule.max) && (!rule.enum || rule.enum.some(v => inRange(v, rule))), name, 'invalid_range');
        if (!protocol.encodes.includes(name)) {
            rule.status = 'unsupported';
            (sources[name].status ??= []).push('encoding:' + protocol.id);
        }
        rule.status ??= 'unknown';
    }
    return { capabilities, sources };
}
