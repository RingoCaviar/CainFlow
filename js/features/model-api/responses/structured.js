import { check, isRecord, ModelContractError, snapshot } from '../contracts/values.js';

const types = {
    object: isRecord,
    array: Array.isArray,
    integer: Number.isInteger,
    number: Number.isFinite,
    boolean: value => typeof value === 'boolean',
    string: value => typeof value === 'string',
    null: value => value === null
};

// Compile the supported subset up front, including properties absent from the response.
export function compileSchema(schema) {
    const allowed = ['type', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'description', 'title'];
    const valid = condition => check(condition, 'schema', 'unsupported_schema');
    valid(isRecord(schema) && Object.keys(schema).every(key => allowed.includes(key)));
    const { type, properties = {}, required = [], additionalProperties = true, items } = schema;
    valid(type === undefined || (typeof type === 'string' && Object.hasOwn(types, type)));
    valid(isRecord(properties) && typeof additionalProperties === 'boolean');
    valid(Array.isArray(required) && required.every(key => typeof key === 'string'));
    valid(schema.enum === undefined || (Array.isArray(schema.enum) && schema.enum.length &&
        schema.enum.every(item => item === null || typeof item !== 'object')));
    const validators = new Map(Object.entries(properties).map(([key, child]) => [key, compileSchema(child)]));
    const validateItem = items === undefined ? undefined : compileSchema(items);
    return value => {
        if (type && !types[type](value)) return false;
        if (schema.enum && !schema.enum.includes(value)) return false;
        if (Array.isArray(value) && validateItem) return value.every(validateItem);
        if (!isRecord(value)) return true;
        return required.every(key => Object.hasOwn(value, key)) &&
            Object.entries(value).every(([key, item]) =>
                validators.has(key) ? validators.get(key)(item) : additionalProperties);
    };
}

export function parseModelJson(text) {
    return parseOutput(text);
}

function parse(text) {
    try {
        return JSON.parse(text);
    } catch {
        throw new ModelContractError('invalid_json', 'response');
    }
}

export function parseArguments(text, validate) {
    const value = snapshot(parse(text), 'arguments');
    check(isRecord(value) && validate(value), 'arguments', 'invalid_arguments');
    return value;
}

export function parseOutput(text, native, validate) {
    const fence = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(text.trim());
    const value = native === undefined ? snapshot(parse(fence?.[1] ?? text), 'output') : native;
    check(!validate || validate(value), 'output', 'schema_mismatch');
    return value;
}
