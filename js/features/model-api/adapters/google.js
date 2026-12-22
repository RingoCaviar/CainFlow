import { fields, isRecord, nonBlank } from '../contracts/values.js';
import { createEvidence } from './evidence.js';
import { delta, failure, fullCall, packets, parameters, supported, usage, valid } from './shared.js';

function encode({ request, parameters: values, encoding }) {
    fields(encoding, 'encoding', []);
    const names = new Map();
    const contents = request.messages.map(({ role, content }) => ({
        role: role === 'assistant' ? 'model' : 'user',
        parts: content.map(part => {
            if (part.type === 'text') return { text: part.text };
            if (part.type === 'toolCall') {
                names.set(part.callId, part.name);
                return { functionCall: { id: part.callId, name: part.name, args: part.arguments } };
            }
            if (part.type === 'toolResult') {
                supported(names.has(part.callId), 'toolResult');
                const response = isRecord(part.result) ? part.result : { result: part.result };
                return { functionResponse: { id: part.callId, name: names.get(part.callId), response } };
            }
            const { source } = part;
            supported(nonBlank(source.mimeType), 'mimeType');
            if (source.kind === 'inline') return { inlineData: { mimeType: source.mimeType, data: source.data } };
            supported(source.kind === 'url' || source.kind === 'file', part.type);
            return { fileData: { mimeType: source.mimeType, fileUri: source.url ?? source.fileId } };
        })
    }));
    const body = { contents };
    if (request.instructions) body.systemInstruction = { parts: [{ text: request.instructions }] };
    const config = parameters(values, { temperature: 'temperature', topP: 'topP', maxOutputTokens: 'maxOutputTokens' });
    const level = values['reasoning.effort'];
    if (level) config.thinkingConfig = { thinkingLevel: level };
    else if (values['reasoning.enabled'] !== undefined) config.thinkingConfig = { thinkingBudget: values['reasoning.enabled'] ? -1 : 0 };
    if (request.output && request.output.type !== 'text') {
        config.responseMimeType = 'application/json';
        if (request.output.schema) config.responseJsonSchema = request.output.schema;
    }
    if (Object.keys(config).length) body.generationConfig = config;
    const tools = [];
    if (request.tools?.length) tools.push({ functionDeclarations: request.tools });
    if (request.search && request.search.mode !== 'off') {
        supported(request.search.kind !== 'images', 'search.images');
        tools.push({ googleSearch: {} });
    }
    if (tools.length) body.tools = tools;
    return { body };
}

function* grounding(meta, evidence, text) {
    const queries = (meta.webSearchQueries ?? []).filter(nonBlank);
    const chunks = meta.groundingChunks ?? [];
    for (const query of queries) yield { type: 'search.query', data: query };
    for (const { web } of chunks) if (web) yield* evidence.source(web.uri, web.title);
    for (const support of meta.groundingSupports ?? []) {
        const segment = support.segment;
        const start = segment?.startIndex ?? 0, end = segment?.endIndex;
        const exact = Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end > start &&
            end <= text.length && text.slice(start, end) === segment?.text;
        for (const index of support.groundingChunkIndices ?? []) {
            const web = chunks[index]?.web;
            if (web) yield* evidence.cite(web.uri, web.title, 'body', exact ? { start, end } : undefined);
        }
    }
    if (queries.length) yield { type: 'search.completed', data: { executed: true } };
}

async function* decode(response, plan, ids) {
    const evidence = createEvidence(ids.requestId);
    let reason, text = '', calls = 0;
    for await (const item of packets(response)) {
        if (!item) break;
        if (item.error) { yield failure(); return; }
        if (item.promptFeedback?.blockReason) { yield failure('content_filter'); return; }
        const u = item.usageMetadata;
        if (u) yield usage({ inputTokens: u.promptTokenCount, outputTokens: u.candidatesTokenCount,
            totalTokens: u.totalTokenCount, reasoningTokens: u.thoughtsTokenCount, cacheReadTokens: u.cachedContentTokenCount });
        valid(Array.isArray(item.candidates) || u);
        for (const [i, candidate] of (item.candidates ?? []).entries()) {
            if ((candidate.index ?? i) !== 0) { yield { type: 'response.warning', code: 'extra_candidate' }; continue; }
            for (const part of candidate.content?.parts ?? []) {
                if (part.text != null) {
                    if (!part.thought) text += part.text;
                    yield delta(part.thought ? 'reasoning' : 'text', part.text);
                }
                if (part.functionCall) {
                    const call = part.functionCall;
                    valid(isRecord(call.args));
                    calls++;
                    yield* fullCall(call.id ?? ids.requestId + '/call/' + calls, call.name, JSON.stringify(call.args));
                }
            }
            if (candidate.groundingMetadata) yield* grounding(candidate.groundingMetadata, evidence, text);
            if (candidate.finishReason) reason = candidate.finishReason;
        }
    }
    if (!reason) return;
    const finishReason = reason === 'STOP' ? calls ? 'tool_call' : 'stop'
        : reason === 'MAX_TOKENS' ? 'length' : ['SAFETY', 'RECITATION', 'BLOCKLIST'].includes(reason) ? 'content_filter' : 'unknown';
    yield { type: 'response.completed', finishReason };
}

export const google = Object.freeze({ encode, decode });
