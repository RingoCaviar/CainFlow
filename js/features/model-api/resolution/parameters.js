import { isRecord } from '../contracts/values.js';
import { typed, inRange } from '../profiles/capabilities.js';

export function diagnostic(code, parameter, source, severity = 'error', conflictWith = []) {
    return { code, severity, parameter, source, conflictWith, reason: code,
        suggestions: severity === 'error' ? ['review_parameter', 'review_binding'] : [] };
}

function convert(value, type) {
    if (typeof value !== 'string') return value;
    if (type === 'boolean' && ['true', 'false'].includes(value)) return value === 'true';
    if (['number', 'integer'].includes(type) && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value)) {
        return Number(value);
    }
    return value;
}

function marker(value, key) {
    return isRecord(value) && value[key] === true && Object.keys(value).length === 1;
}

function features(request) {
    const required = new Set(['chat']);
    if (request.instructions) required.add('instructions');
    if (request.delivery === 'stream') required.add('stream');
    if (request.tools?.length) required.add('tools');
    if (request.search && request.search.mode !== 'off') required.add('search.' + (request.search.kind ?? 'web'));
    if (request.output && request.output.type !== 'text') required.add(request.output.type);
    for (const { content } of request.messages) {
        for (const part of content) {
            if (part.type !== 'text') required.add(part.type.startsWith('tool') ? 'tools' : part.type);
        }
    }
    return required;
}

export function parametersFor(request, context, types, capabilities, rules) {
    const parameters = {};
    const sources = {};
    const diagnostics = [];
    const required = features(request);
    const explicit = { ...request.generation };
    for (const [key, value] of Object.entries(request.extensions ?? {})) {
        if (key.startsWith('reasoning.') || key.startsWith('search.')) {
            diagnostics.push(diagnostic('reserved_parameter', key, 'explicit'));
        } else explicit[key] = value;
    }
    for (const [key, value] of Object.entries(request.reasoning ?? {})) explicit['reasoning.' + key] = value;
    const drafts = context.drafts?.[request.deploymentId] ?? {};
    const defaults = Object.fromEntries(Object.entries(capabilities)
        .filter(([, rule]) => rule.default !== undefined).map(([name, rule]) => [name, rule.default]));
    const layers = [['profileDefault', defaults], ['userDefault', context.defaults ?? {}],
        ['draft', drafts], ['explicit', explicit], ['connected', context.connected ?? {}]];
    const chosen = new Map();
    for (const [source, values] of layers) {
        for (const [name, raw] of Object.entries(values)) {
            if (marker(raw, 'reset')) continue;
            const rule = Object.hasOwn(capabilities, name) && capabilities[name];
            const value = convert(raw, types[name]);
            if (source === 'draft' && (!rule || rule.status === 'unsupported' ||
                !typed(value, types[name]) || !inRange(value, rule))) {
                diagnostics.push(diagnostic('suspended_draft', name, source, 'warning'));
                continue;
            }
            chosen.set(name, { value, source, converted: raw !== value });
        }
    }
    for (const [name, { value, source, converted }] of chosen) {
        const optional = ['profileDefault', 'userDefault'].includes(source);
        const report = (code, severity = 'error') => diagnostics.push(diagnostic(code, name, source, severity));
        if (!Object.hasOwn(types, name) || types[name] === 'feature') {
            report('unknown_parameter');
            continue;
        }
        if (marker(value, 'omit')) {
            sources[name] = source;
            report('omitted', 'info');
            continue;
        }
        const rule = capabilities[name];
        if (optional && rule.status !== 'supported') {
            report('omitted_default', 'warning');
            continue;
        }
        if (!typed(value, types[name])) {
            report('invalid_value');
            continue;
        }
        if (!inRange(value, rule)) {
            if (source !== 'userDefault' || rule.enum) {
                report('out_of_range', source === 'userDefault' ? 'warning' : 'error');
                continue;
            }
            parameters[name] = Math.max(rule.min ?? -Infinity, Math.min(rule.max ?? Infinity, value));
            report('clamped', 'warning');
        } else parameters[name] = value;
        if (converted) report('converted', 'info');
        sources[name] = source;
        if (!optional) required.add(name);
    }

    const effort = 'reasoning.effort';
    const enabled = 'reasoning.enabled';
    if (parameters[effort] !== undefined && parameters[enabled] !== true) {
        if (!required.has(effort)) {
            delete parameters[effort];
            diagnostics.push(diagnostic('omitted_default', effort, sources[effort], 'warning'));
        } else if (sources[enabled] && !['profileDefault', 'userDefault'].includes(sources[enabled])) {
            diagnostics.push(diagnostic('conflict', effort, sources[effort], 'error', [enabled]));
        } else {
            parameters[enabled] = true;
            sources[enabled] = 'derived';
            required.add(enabled);
        }
    }
    for (const rule of rules) {
        if (!Object.entries(rule.when).every(([key, value]) => parameters[key] === value)) continue;
        const triggers = Object.keys(rule.when);
        for (const name of rule.forbid ?? []) {
            if (!Object.hasOwn(parameters, name)) continue;
            if (required.has(name)) diagnostics.push(diagnostic('conflict', name, sources[name], 'error', triggers));
            else {
                delete parameters[name];
                diagnostics.push(diagnostic('omitted_default', name, sources[name], 'warning', triggers));
            }
        }
    }
    for (const rule of rules) {
        if (!Object.entries(rule.when).every(([key, value]) => parameters[key] === value)) continue;
        for (const name of rule.require ?? []) {
            if (!Object.hasOwn(parameters, name)) diagnostics.push(diagnostic('required', name, 'profile', 'error', Object.keys(rule.when)));
        }
        if (rule.oneOf && rule.oneOf.filter(k => Object.hasOwn(parameters, k)).length !== 1) {
            diagnostics.push(diagnostic('one_of', rule.oneOf[0], 'profile', 'error', rule.oneOf));
        }
    }
    let confidence = 'supported';
    for (const name of required) {
        const status = capabilities[name].status;
        const source = sources[name] ?? 'explicit';
        if (source === 'derived' && !inRange(parameters[name], capabilities[name])) {
            diagnostics.push(diagnostic('out_of_range', name, source));
        }
        if (status === 'unsupported') diagnostics.push(diagnostic('unsupported', name, source));
        if (status === 'unknown') {
            confidence = 'unknown';
            diagnostics.push(diagnostic('unknown_support', name, source, 'warning'));
        }
    }
    return { parameters, sources, diagnostics, required: [...required], confidence };
}
