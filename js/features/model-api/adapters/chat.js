import { fields, nonBlank } from '../contracts/values.js';
import { createEvidence } from './evidence.js';
import { arkPart, arkThinking } from './ark.js';
import { delta, effort, failure, fileRef, mediaUrl, packets, parameters, stringify, supported, usage, valid } from './shared.js';

function contentPart(part, path, uploads, ark) {
    const { type, source } = part;
    if (type === 'text') return { type, text: part.text };
    if (ark && type !== 'file') return arkPart(part, uploads, path, false);
    if (type === 'image') return { type: 'image_url', image_url: { url: mediaUrl(source, type) } };
    if (type === 'file') {
        if (source.kind === 'inline') return { type, file: {
            filename: part.id || 'attachment', file_data: mediaUrl(source, type)
        } };
        const file_id = fileRef(source, uploads, [...path, 'file', 'file_id']);
        return { type, file: { file_id } };
    }
    if (type === 'audio') {
        supported(source.kind === 'inline' && ['audio/wav', 'audio/mpeg'].includes(source.mimeType), type);
        return { type: 'input_audio', input_audio: { data: source.data, format: source.mimeType === 'audio/wav' ? 'wav' : 'mp3' } };
    }
    supported(false, type);
}

function encode({ request, parameters: values, model, stream, encoding }) {
    fields(encoding, 'encoding', ['variant', 'tokenField']);
    const ark = encoding.variant === 'ark';
    supported(ark || encoding.variant === undefined, 'variant');
    const tokenField = encoding.tokenField ?? 'max_completion_tokens';
    supported(['max_completion_tokens', 'max_tokens'].includes(tokenField), 'tokenField');
    const messages = [], uploads = [];
    if (request.instructions) messages.push({ role: 'system', content: request.instructions });
    for (const { role, content } of request.messages) {
        if (role === 'tool') {
            for (const item of content) messages.push({ role, tool_call_id: item.callId, content: stringify(item.result) });
            continue;
        }
        const parts = [], calls = [];
        for (const part of content) {
            if (part.type === 'toolCall') {
                calls.push({ id: part.callId, type: 'function',
                    function: { name: part.name, arguments: JSON.stringify(part.arguments) } });
            } else {
                supported(!calls.length && (role === 'user' || part.type === 'text'), part.type);
                parts.push(contentPart(part, ['messages', messages.length, 'content', parts.length], uploads, ark));
            }
        }
        const text = parts.length === 1 && parts[0].type === 'text';
        messages.push({ role, content: text ? parts[0].text : parts.length ? parts : null,
            tool_calls: calls.length ? calls : undefined });
    }
    const body = { model, messages, stream, ...parameters(values, {
        temperature: 'temperature', topP: 'top_p', maxOutputTokens: tokenField
    }) };
    if (stream) body.stream_options = { include_usage: true };
    if (ark) arkThinking(body, values, false);
    else {
        const level = effort(values);
        if (level) body.reasoning_effort = level;
    }
    if (request.tools?.length) body.tools = request.tools.map(tool => ({ type: 'function', function: tool }));
    if (request.search && request.search.mode !== 'off') {
        supported(request.search.kind !== 'images', 'search.images');
        body.web_search_options = {};
    }
    if (request.output?.type === 'json') body.response_format = { type: 'json_object' };
    if (request.output?.type === 'json_schema') body.response_format = {
        type: 'json_schema', json_schema: { name: 'result', schema: request.output.schema }
    };
    return { body, uploads };
}

async function* decode(response, plan, ids) {
    const evidence = createEvidence(ids.requestId);
    const streaming = response.mode === 'events';
    const calls = new Map();
    let reason, done = !streaming;
    for await (const item of packets(response)) {
        if (item === null) { done = true; break; }
        if (item.error) { yield failure(); return; }
        if (item.usage) {
            const u = item.usage;
            yield usage({ inputTokens: u.prompt_tokens, outputTokens: u.completion_tokens,
                totalTokens: u.total_tokens, reasoningTokens: u.completion_tokens_details?.reasoning_tokens,
                cacheReadTokens: u.prompt_tokens_details?.cached_tokens });
        }
        valid(Array.isArray(item.choices) || item.usage);
        for (const [i, choice] of (item.choices ?? []).entries()) {
            if ((choice.index ?? i) !== 0) {
                yield { type: 'response.warning', code: 'extra_candidate' };
                continue;
            }
            const msg = streaming ? choice.delta : choice.message;
            valid(msg || choice.finish_reason);
            if (msg?.reasoning_content != null) yield delta('reasoning', msg.reasoning_content, 'body', 0);
            if (msg?.content != null) yield delta('text', msg.content, 'body', 1);
            if (msg?.refusal != null) yield delta('refusal', msg.refusal, 'body', 2);
            yield* evidence.annotations(msg?.annotations, 'body', msg?.content);
            for (const [position, tool] of (msg?.tool_calls ?? []).entries()) {
                const key = tool.index ?? position;
                if (!calls.has(key)) {
                    valid(nonBlank(tool.id) && nonBlank(tool.function?.name));
                    calls.set(key, { id: tool.id, name: tool.function.name });
                    yield { type: 'tool.started', callId: tool.id, name: tool.function.name };
                }
                const { id, name } = calls.get(key);
                valid((!tool.id || tool.id === id) && (!tool.function?.name || tool.function.name === name));
                if (tool.function?.arguments != null) {
                    yield { type: 'tool.arguments.delta', callId: id, delta: tool.function.arguments };
                }
            }
            if (choice.finish_reason) reason = choice.finish_reason;
        }
    }
    if (!done || !reason) return;
    for (const { id } of calls.values()) yield { type: 'tool.completed', callId: id };
    const finishReason = reason === 'tool_calls' ? 'tool_call'
        : ['stop', 'length', 'content_filter', 'refusal'].includes(reason) ? reason : 'unknown';
    yield { type: 'response.completed', finishReason };
}

export const chat = Object.freeze({ encode, decode });
