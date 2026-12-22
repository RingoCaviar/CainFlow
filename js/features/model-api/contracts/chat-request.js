import { check, fields, isRecord, nonBlank, snapshot } from './values.js';

const requestFields = ['kind', 'deploymentId', 'instructions', 'messages', 'delivery',
    'generation', 'reasoning', 'tools', 'search', 'output', 'extensions'];
const sourceKeys = new Map([['asset', 'assetId'], ['file', 'fileId'], ['inline', 'data'], ['url', 'url']]);

function validateMedia(part, path) {
    fields(part, path, ['type', 'source', 'id', 'role', 'order']);
    check(['image', 'audio', 'video', 'file'].includes(part.type), path + '.type');
    if (part.id !== undefined) check(nonBlank(part.id), path + '.id');
    if (part.order !== undefined) check(Number.isSafeInteger(part.order) && part.order >= 0, path + '.order');
    if (part.role !== undefined) check(part.role === 'attachment', path + '.role');
    const { source } = part;
    const key = sourceKeys.get(source?.kind);
    check(key, path + '.source.kind');
    fields(source, path + '.source', ['kind', key, 'mimeType']);
    check(nonBlank(source[key]), path + '.source.' + key);
    if (source.kind === 'url') {
        const url = URL.canParse(source.url) && new URL(source.url);
        check(url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password, path + '.source.url');
    }
    if (source.mimeType !== undefined) check(nonBlank(source.mimeType), path + '.source.mimeType');
}

function messageOf(message, index) {
    const path = `messages[${index}]`;
    fields(message, path, ['role', 'content']);
    const { role } = message;
    check(['user', 'assistant', 'tool'].includes(role), path + '.role');
    const content = typeof message.content === 'string'
        ? [{ type: 'text', text: message.content }] : message.content;
    check(Array.isArray(content) && content.length, path + '.content', 'empty_messages');
    for (const [i, part] of content.entries()) {
        const at = `${path}.content[${i}]`;
        check(isRecord(part), at);
        if (part.type === 'toolResult') {
            fields(part, at, ['type', 'callId', 'result']);
            check(role === 'tool' && nonBlank(part.callId) && part.result !== undefined, at);
        } else if (part.type === 'toolCall') {
            fields(part, at, ['type', 'callId', 'name', 'arguments']);
            check(role === 'assistant' && nonBlank(part.callId) && nonBlank(part.name) && isRecord(part.arguments), at);
        } else {
            check(role !== 'tool', at);
            if (part.type === 'text') {
                fields(part, at, ['type', 'text']);
                check(typeof part.text === 'string', at + '.text');
            } else validateMedia(part, at);
        }
    }
    check(content.some(part => part.type !== 'text' || nonBlank(part.text)), path + '.content', 'empty_messages');
    return { role, content };
}

function validateOptions({ generation, reasoning, search, output, tools, extensions }) {
    if (generation !== undefined) {
        fields(generation, 'generation', ['temperature', 'topP', 'maxOutputTokens']);
        for (const [key, value] of Object.entries(generation)) {
            if (value === undefined) continue;
            check(Number.isFinite(value), 'generation.' + key);
            if (key === 'maxOutputTokens') check(Number.isSafeInteger(value) && value > 0, 'generation.' + key);
        }
    }
    if (reasoning !== undefined) {
        fields(reasoning, 'reasoning', ['enabled', 'effort']);
        if (reasoning.enabled !== undefined) check(typeof reasoning.enabled === 'boolean', 'reasoning.enabled');
        if (reasoning.effort !== undefined) check(nonBlank(reasoning.effort), 'reasoning.effort');
    }
    if (search !== undefined) {
        fields(search, 'search', ['mode', 'kind']);
        check(['off', 'auto', 'required'].includes(search.mode), 'search.mode');
        if (search.kind !== undefined) check(['web', 'images'].includes(search.kind), 'search.kind');
    }
    if (output !== undefined) {
        fields(output, 'output', ['type', 'schema']);
        check(['text', 'json', 'json_schema'].includes(output.type), 'output.type');
        check(output.type === 'json_schema' ? isRecord(output.schema) : output.schema === undefined, 'output.schema');
    }
    if (tools !== undefined) {
        check(Array.isArray(tools), 'tools');
        const names = new Set();
        for (const [i, tool] of tools.entries()) {
            fields(tool, `tools[${i}]`, ['name', 'description', 'parameters']);
            check(nonBlank(tool.name) && !names.has(tool.name) && isRecord(tool.parameters), `tools[${i}]`);
            if (tool.description !== undefined) check(typeof tool.description === 'string', `tools[${i}].description`);
            names.add(tool.name);
        }
    }
    if (extensions !== undefined) {
        check(isRecord(extensions), 'extensions');
        for (const key of Object.keys(extensions)) check(/^[\w-]+(?:\.[\w-]+)+$/.test(key), 'extensions.' + key);
    }
}

// Structural validation only. The deployment resolver owns capability checks and extension declarations.
export function createChatRequest(input) {
    fields(input, 'request', requestFields);
    const { kind = 'chat', delivery = 'auto', messages, deploymentId, instructions } = input;
    check(kind === 'chat', 'kind');
    check(nonBlank(deploymentId), 'deploymentId');
    check(['auto', 'stream', 'complete'].includes(delivery), 'delivery');
    if (instructions !== undefined) check(typeof instructions === 'string', 'instructions');
    check(Array.isArray(messages) && messages.length, 'messages', 'empty_messages');
    validateOptions(input);
    return snapshot({ ...input, kind, delivery, messages: Array.from(messages, messageOf) });
}

// Business preview only. Never dereference attachments or expose signed URLs and tool payloads.
export function previewChatRequest(input) {
    const { kind, deploymentId, delivery, instructions, messages, generation, reasoning, search, output, tools, extensions } =
        createChatRequest(input);
    return snapshot({
        kind, deploymentId, delivery, instructions, generation, reasoning, search,
        output: output?.type, tools: tools?.map(tool => tool.name),
        extensions: extensions && Object.keys(extensions),
        messages: messages.map(({ role, content }) => ({
            role, content: content.map(part => {
                if (part.type === 'text') return part;
                if (!part.source) return { type: part.type, callId: part.callId, name: part.name };
                const { kind, assetId } = part.source;
                return { type: part.type, source: { kind, assetId } };
            })
        }))
    });
}
