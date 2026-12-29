import { fields, nonBlank } from '../contracts/values.js';
import { arkPart, arkThinking } from './ark.js';
import { createEvidence } from './evidence.js';
import { delta, effort, failure, fileRef, mediaUrl, packets, parameters, stringify, supported, usage, valid } from './shared.js';

function encode({ request, model, stream, parameters: values, encoding }) {
    fields(encoding, 'encoding', ['variant']);
    const ark = encoding.variant === 'ark';
    supported(ark || encoding.variant === undefined, 'variant');
    const input = [], uploads = [];
    for (const { role, content } of request.messages) {
        let message;
        for (const part of content) {
            if (part.type === 'toolCall' || part.type === 'toolResult') {
                input.push(part.type === 'toolCall'
                    ? { type: 'function_call', call_id: part.callId, name: part.name, arguments: JSON.stringify(part.arguments) }
                    : { type: 'function_call_output', call_id: part.callId, output: stringify(part.result) });
                message = undefined;
                continue;
            }
            if (!message) {
                message = { role, content: [] };
                input.push(message);
            }
            const path = ['input', input.length - 1, 'content', message.content.length];
            if (part.type === 'text') message.content.push({ type: role === 'assistant' ? 'output_text' : 'input_text', text: part.text });
            else {
                supported(role === 'user', part.type);
                const { type, source } = part;
                if (ark && type !== 'file') message.content.push(arkPart(part, uploads, path, true));
                else if (!ark && type === 'file' && source.kind === 'url') {
                    message.content.push({ type: 'input_file', file_url: source.url });
                } else if (type === 'file' && source.kind === 'inline') {
                    message.content.push({ type: 'input_file', filename: part.id || 'attachment', file_data: mediaUrl(source, type) });
                } else if (type === 'file' || (type === 'image' && ['file', 'asset'].includes(source.kind))) {
                    message.content.push({ type: 'input_' + type, file_id: fileRef(source, uploads, [...path, 'file_id']) });
                } else {
                    supported(type === 'image', type);
                    message.content.push({ type: 'input_image', image_url: mediaUrl(source, type), detail: 'auto' });
                }
            }
        }
    }
    const body = { model, input, stream, store: false, instructions: request.instructions,
        ...parameters(values, { temperature: 'temperature', topP: 'top_p', maxOutputTokens: 'max_output_tokens' }) };
    if (ark) arkThinking(body, values, true);
    else {
        const level = effort(values);
        if (level) body.reasoning = { effort: level };
    }
    const tools = (request.tools ?? []).map(t => ({ type: 'function', ...t }));
    if (request.search && request.search.mode !== 'off') {
        const search = { type: 'web_search' };
        if (request.search.kind === 'images') {
            search.search_content_types = ['image', 'text'];
            search.image_settings = { max_results: 12, caption: true };
        }
        tools.push(search);
        body.include = ['web_search_call.action.sources'];
        if (request.search.mode === 'required') body.tool_choice = { type: 'web_search' };
    }
    if (tools.length) body.tools = tools;
    if (request.output?.type === 'json') body.text = { format: { type: 'json_object' } };
    if (request.output?.type === 'json_schema') body.text = { format: {
        type: 'json_schema', name: 'result', schema: request.output.schema
    } };
    return { body, uploads };
}

async function* decode(response, plan, ids) {
    const evidence = createEvidence(ids.requestId);
    const calls = new Map(), searches = new Set(), blocks = new Map();
    const block = (index, part) => 'output-' + index + '-' + part;
    function* output(item, index, complete) {
        if (item.type === 'function_call') {
            let call = calls.get(index);
            if (!call) {
                valid(nonBlank(item.call_id) && nonBlank(item.name));
                call = { id: item.call_id, name: item.name, args: '' };
                calls.set(index, call);
                yield { type: 'tool.started', callId: call.id, name: call.name };
            }
            valid(call.id === item.call_id && call.name === item.name);
            if (item.arguments != null) {
                valid(typeof item.arguments === 'string' && item.arguments.startsWith(call.args));
                if (item.arguments !== call.args) {
                    valid(!call.done);
                    yield { type: 'tool.arguments.delta', callId: call.id, delta: item.arguments.slice(call.args.length) };
                    call.args = item.arguments;
                }
            }
            if (complete && !call.done) {
                call.done = true;
                yield { type: 'tool.completed', callId: call.id };
            }
        } else if (item.type === 'web_search_call') {
            if (!complete || searches.has(index)) return;
            searches.add(index);
            if (item.status === 'failed') { yield { type: 'search.failed' }; return; }
            if (item.status !== 'completed') return;
            const action = item.action;
            if (nonBlank(action?.query)) yield { type: 'search.query', data: action.query };
            for (const source of action?.sources ?? []) yield* evidence.source(source.url, source.title);
            for (const image of item.results ?? []) if (image.type === 'image_result') yield* evidence.image(image);
            yield { type: 'search.completed', data: { executed: true } };
        } else if (complete) {
            const parts = item.type === 'reasoning' ? item.summary : item.content;
            for (const [i, part] of (parts ?? []).entries()) {
                const kind = { output_text: 'text', refusal: 'refusal', summary_text: 'reasoning' }[part.type];
                if (!kind) continue;
                const value = part.text ?? part.refusal;
                const key = kind + ':' + block(index, i);
                const previous = blocks.get(key) ?? '';
                valid(typeof value === 'string' && value.startsWith(previous));
                if (value !== previous) yield delta(kind, value.slice(previous.length), block(index, i), index);
                blocks.set(key, value);
                yield* evidence.annotations(part.annotations, block(index, i), value);
            }
        }
    }

    for await (const frame of packets(response)) {
        if (!frame) return;
        if (frame.error || ['error', 'response.failed'].includes(frame.type)) { yield failure(); return; }
        const index = frame.output_index ?? 0;
        const kind = { 'response.output_text.delta': 'text', 'response.refusal.delta': 'refusal',
            'response.reasoning_summary_text.delta': 'reasoning' }[frame.type];
        if (kind) {
            const id = block(index, frame.content_index ?? frame.summary_index ?? 0);
            const key = kind + ':' + id;
            blocks.set(key, (blocks.get(key) ?? '') + frame.delta);
            yield delta(kind, frame.delta, id, index);
        } else if (frame.type === 'response.output_item.added' || frame.type === 'response.output_item.done') {
            yield* output(frame.item, index, frame.type.endsWith('.done'));
        } else if (frame.type === 'response.function_call_arguments.delta') {
            const call = calls.get(index);
            valid(call && !call.done && typeof frame.delta === 'string');
            call.args += frame.delta;
            yield { type: 'tool.arguments.delta', callId: call.id, delta: frame.delta };
        } else if (frame.type === 'response.function_call_arguments.done') {
            const call = calls.get(index);
            valid(call && typeof frame.arguments === 'string' && frame.arguments.startsWith(call.args));
            if (frame.arguments !== call.args) {
                yield { type: 'tool.arguments.delta', callId: call.id, delta: frame.arguments.slice(call.args.length) };
                call.args = frame.arguments;
            }
        } else if (frame.type === 'response.output_text.annotation.added') {
            yield* evidence.annotations([frame.annotation], block(index, frame.content_index ?? 0));
        } else if (response.mode === 'json' || ['response.completed', 'response.incomplete'].includes(frame.type)) {
            const final = response.mode === 'json' ? frame : frame.response;
            if (final.error || final.status === 'failed') { yield failure(); return; }
            if (final.status === 'cancelled') { yield { type: 'response.cancelled' }; return; }
            if (!['completed', 'incomplete'].includes(final.status)) return;
            for (const [i, item] of (final.output ?? []).entries()) yield* output(item, i, true);
            const u = final.usage;
            if (u) yield usage({ inputTokens: u.input_tokens, outputTokens: u.output_tokens, totalTokens: u.total_tokens,
                reasoningTokens: u.output_tokens_details?.reasoning_tokens, cacheReadTokens: u.input_tokens_details?.cached_tokens });
            const reason = final.incomplete_details?.reason;
            if (final.status === 'incomplete' && !['max_output_tokens', 'content_filter'].includes(reason)) return;
            yield { type: 'response.completed', finishReason: reason === 'max_output_tokens' ? 'length'
                : reason === 'content_filter' ? reason : calls.size ? 'tool_call' : 'stop' };
            return;
        }
    }
}

export const responses = Object.freeze({ encode, decode });
