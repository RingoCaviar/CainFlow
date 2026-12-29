import assert from 'node:assert/strict';
import test from 'node:test';
import { configuration, harness, ids, prompt, tools, event } from './fixtures/model-api/harness.mjs';
import { link, message, search, responses, responsesStream, google } from './fixtures/model-api/families.mjs';
import { json } from './fixtures/model-api/chat.mjs';

const required = { ...prompt, search: { mode: 'required', kind: 'web' } };
const responseId = 'openai-responses', googleId = 'google-generate-content';
const setup = (id, reply) => harness(reply, { catalog: configuration(id), split: 1 });

test('Responses maps instructions, structured output, tools, effort and native search', async () => {
    const { client, context, captured } = setup(responseId, responses);
    const input = { ...required, instructions: 'short', tools, output: { type: 'json_schema', schema: { type: 'object' } },
        reasoning: { effort: 'high' }, generation: { maxOutputTokens: 200 } };
    const body = client.preview(input, context).body;
    assert.equal(body.instructions, 'short');
    assert.deepEqual(body.input[0], { role: 'user', content: [{ type: 'input_text', text: '你好' }] });
    assert.equal(body.text.format.type, 'json_schema');
    assert.equal(body.max_output_tokens, 200);
    assert.equal(body.reasoning.effort, 'high');
    assert.deepEqual(body.tools.map(t => t.type), ['function', 'web_search']);
    const result = await client.complete(required, context, ids);
    assert.equal(result.searchEvidence.status, 'verified');
    assert.equal(result.searchEvidence.sources.length, 1);
    assert.equal(result.searchEvidence.sources[0].url, link);
    assert.equal(result.citations[0].sourceId, result.searchEvidence.sources[0].id);
    assert.equal(result.citations[0].precision, 'exact');
    assert.equal(result.usage.reported.outputTokens, 8);
    assert.equal(result.usage.reported.totalTokens, 17);
    assert.equal(captured.length, 1);
});

test('Responses final snapshots cannot duplicate streamed text or silently rewrite earlier deltas', async () => {
    const run = async stream => {
        const { client, context } = setup(responseId, stream);
        const events = [];
        for await (const e of client.stream({ ...required, delivery: 'stream' }, context, ids)) events.push(e);
        return events;
    };
    const events = await run(responsesStream);
    const whole = setup(responseId, responses);
    assert.equal(events.filter(e => e.type === 'text.delta').map(e => e.delta).join(''), 'answer');
    assert.deepEqual(events.at(-1).result, await whole.client.complete(required, whole.context, ids));
    assert.equal((await run(responsesStream.replace('"ans"', '"oops"'))).at(-1).result.status, 'failed');
    assert.equal((await run(event({ type: 'response.output_text.delta', delta: 'x' }))).at(-1).result.status, 'interrupted');
});

test('Responses tool deltas and final item produce one validated call with original identity', async () => {
    const call = { type: 'function_call', name: 'read', call_id: 'call7', arguments: '{"id":1}' };
    const stream = [{ type: 'response.output_item.added', item: { ...call, arguments: '' } },
        { type: 'response.function_call_arguments.delta', delta: '{"id":' },
        { type: 'response.function_call_arguments.done', arguments: call.arguments },
        { type: 'response.output_item.done', item: call },
        { type: 'response.completed', response: { status: 'completed', output: [call] } }].map(event).join('');
    const { client, context } = setup(responseId, stream);
    const result = await client.complete({ ...prompt, tools, delivery: 'stream' }, context, ids);
    assert.deepEqual(result.toolCalls, [{ callId: 'call7', name: 'read', arguments: { id: 1 } }]);
});

test('citation alone is unverified, refused search fails, verified search without sources warns', async () => {
    for (const [item, status] of [[undefined, 'unverified'], [{ ...search, status: 'failed' }, 'failed'],
        [{ ...search, action: {} }, 'verified']]) {
        const { client, context } = setup(responseId, { ...responses, output: item ? [
            { ...message, content: [{ type: 'output_text', text: 'answer' }] }, item] : [message] });
        const result = await client.complete(required, context, ids);
        assert.equal(result.searchEvidence.status, status);
        assert.ok(result.warnings.includes(status === 'verified' ? 'search_sources_missing' : 'required_search_unmet'));
    }
    const { client, context } = setup('openai-chat', { choices: [{ finish_reason: 'stop',
        message: { content: 'searched', annotations: message.content[0].annotations } }] });
    const result = await client.complete(required, context, ids);
    assert.equal(result.searchEvidence.status, 'unverified');
    assert.equal(result.citations.length, 1);
});

test('Google converts ordered media, history and tools; grounding and counts preserve separate semantics', async () => {
    const { client, context, captured } = setup(googleId, google);
    const input = { ...required, instructions: 'brief', reasoning: { effort: 'high' }, tools, messages: [
        { role: 'user', content: [{ type: 'image', source: { kind: 'inline', data: 'YXNk', mimeType: 'image/png' } },
            { type: 'text', text: 'what' }] },
        { role: 'assistant', content: [{ type: 'toolCall', callId: '1', name: 'read', arguments: { id: 1 } }] },
        { role: 'tool', content: [{ type: 'toolResult', callId: '1', result: false }] }
    ] };
    const result = await client.complete(input, context, ids);
    const body = captured[0].body;
    assert.equal(body.systemInstruction.parts[0].text, 'brief');
    assert.equal(body.contents[0].parts[0].inlineData.data, 'YXNk');
    assert.equal(body.contents[1].role, 'model');
    assert.equal(body.contents[2].parts[0].functionResponse.id, '1');
    assert.deepEqual(body.tools[1], { googleSearch: {} });
    assert.equal(body.generationConfig.thinkingConfig.thinkingLevel, 'high');
    assert.equal(result.text, '你好');
    assert.equal(result.reasoning, '摘要');
    assert.equal(result.searchEvidence.status, 'verified');
    assert.equal(result.citations[0].precision, 'block');
    assert.deepEqual(result.usage.reported, { inputTokens: 9, outputTokens: 6, reasoningTokens: 2, totalTokens: 17, cacheReadTokens: 1 });
});

test('Google SSE needs finishReason, accepts a usage tail and keeps function identity', async () => {
    const part = { functionCall: { id: 'native', name: 'read', args: { id: 8 } } };
    for (const finishReason of ['STOP', undefined]) {
        const { client, context } = setup(googleId, event({ candidates: [{ content: { parts: [part] }, finishReason }] })
            + event({ usageMetadata: { totalTokenCount: 9 } }));
        const result = await client.complete({ ...prompt, delivery: 'stream', tools }, context, ids);
        assert.equal(result.status, finishReason ? 'completed' : 'interrupted');
        assert.equal(result.toolCalls[0]?.callId, finishReason ? 'native' : undefined);
        assert.equal(result.usage.reported.totalTokens, 9);
    }
});

test('Ark variants bind by endpoint only and replace the declared file slot without changing alias', async () => {
    for (const protocol of ['openai-chat', responseId]) {
        const catalog = configuration(protocol);
        catalog.endpoints[0].encoding = { variant: 'ark' };
        catalog.deployments[0].upstreamModelId = 'ep-custom';
        const { client, context, captured } = harness(protocol === responseId ? responses : json, { catalog });
        const input = { ...prompt, reasoning: { enabled: false }, messages: [{ role: 'user', content: [
            { type: 'video', source: { kind: 'asset', assetId: 'x' } },
            { type: 'audio', source: { kind: 'file', fileId: 'audio-1' } }] }] };
        context.assets = { x: 4 };
        const preview = client.preview(input, context);
        assert.equal(preview.body.model, 'ep-custom');
        assert.equal(preview.body.thinking.type, 'disabled');
        assert.doesNotMatch(JSON.stringify(preview), /audio-1/);
        await client.complete(input, context, { ...ids, files: { x: { fileId: 'uploaded', version: 4 } } });
        const { body } = captured[0];
        assert.equal(body.model, 'ep-custom');
        if (protocol === responseId) assert.equal(body.input[0].content[0].file_id, 'uploaded');
        else assert.equal(body.messages[0].content[0].video_url.file_id, 'uploaded');
    }
});

test('successful HTTP error objects never become a verified answer', async () => {
    for (const id of [googleId, responseId, 'openai-chat']) {
        const { client, context } = setup(id, { error: { message: 'hidden' } });
        const result = await client.complete(required, context, ids);
        assert.equal(result.error.code, 'provider_error');
        assert.notEqual(result.searchEvidence.status, 'verified');
        assert.doesNotMatch(JSON.stringify(result), /hidden/);
    }
});

test('Responses image search caps safe image candidates and never fetches returned URLs', async () => {
    const results = Array.from({ length: 16 }, (_, i) => ({ type: 'image_result',
        image_url: 'https://images.invalid/' + i, source_website_url: link }));
    results.unshift({ type: 'image_result', image_url: 'file:///private', source_website_url: link });
    const { client, captured, context } = setup(responseId, { ...responses, output: [{ ...search, results }, message] });
    const result = await client.complete({ ...required, search: { mode: 'required', kind: 'images' } }, context, ids);
    assert.equal(result.searchEvidence.images.length, 12);
    assert.equal(result.searchEvidence.images[0].url, 'https://images.invalid/0');
    assert.equal(captured.length, 1);
    assert.equal(captured[0].body.tools[0].image_settings.max_results, 12);
});

test('search selection stays within configured deployment and cannot invent a Responses endpoint', async () => {
    const catalog = configuration();
    catalog.protocols.push(configuration(responseId).protocols[0]);
    catalog.endpoints[0].limits = { 'search.web': { status: 'unsupported' } };
    catalog.endpoints.push({ id: 'other', providerId: 'p', protocolId: responseId,
        url: 'https://elsewhere.invalid/search', limits: { 'search.web': { status: 'supported' } } });
    catalog.deployments[0].endpointIds.push('other');
    const { client, context, captured } = harness(responses, { catalog });
    await assert.rejects(client.complete(required, { ...context, endpointId: 'e' }, ids));
    assert.equal(captured.length, 0);
    await client.complete(required, context, ids);
    assert.equal(captured[0].endpointId, 'other');
    assert.equal(captured[0].body.model, 'Alias.01');
});

test('Responses and Google send URL file references in their declared fields', async () => {
    const url = 'https://objects.invalid/doc.pdf?signature=sample';
    const source = { kind: 'url', url, mimeType: 'application/pdf' };
    for (const [id, reply] of [[responseId, responses], [googleId, google]]) {
        const { client, context, captured } = setup(id, reply);
        await client.complete({ ...prompt, messages: [{ role: 'user', content: [{ type: 'file', source }] }] }, context, ids);
        const body = captured[0].body;
        if (id === responseId) assert.deepEqual(body.input[0].content[0], { type: 'input_file', file_url: url });
        else assert.deepEqual(body.contents[0].parts[0], { fileData: { mimeType: 'application/pdf', fileUri: url } });
    }
});
