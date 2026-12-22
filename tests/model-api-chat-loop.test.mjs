import test from 'node:test';
import assert from 'node:assert/strict';
import { harness, prompt, ids, configuration } from './fixtures/model-api/harness.mjs';
import { json, stream } from './fixtures/model-api/chat.mjs';
import { createModelClient, createMockTransport, createModelTransport } from '../js/features/model-api/index.js';

test('terminal SSE before EOF reports a completed decode and invalid JSON reports a failure', async () => {
    const { registry, context } = harness(json);
    const stages = [];
    for (const [mime, payload, expected] of [['text/event-stream', stream, 'ok'], ['application/json', '{', 'failed']]) {
        let sent = false;
        const transport = createModelTransport(({ action, data }) => {
            if (action === 'open') return { result: { status: 200, diagnosticId: mime, headers: { 'content-type': mime } } };
            if (action === 'read' && !sent) {
                sent = true;
                return { result: { chunk: Buffer.from(payload).toString('base64') } };
            }
            if (action === 'diagnosticStage') stages.push(data);
            return { result: { done: true } };
        });
        const client = createModelClient({ registry, transport });
        const result = await client.complete(prompt, context, ids);
        assert.equal(result.status, expected === 'ok' ? 'completed' : 'failed');
        assert.equal(stages.at(-1).diagnosticId, mime);
        assert.equal(stages.at(-1).stage, 'parse');
        assert.equal(stages.at(-1).outcome, expected);
    }
    assert.equal(stages.length, 2);
});

test('single text node on generic-chat previews and executes exactly one matching request', async () => {
    const { client, captured, context } = harness({ choices: [{ message: { content: '早上好' }, finish_reason: 'stop' }] });
    const input = { ...prompt, instructions: '简短回复', generation: { temperature: 0 } };
    const preview = client.preview(input, context);
    assert.equal(captured.length, 0);
    assert.deepEqual(preview.body, { model: 'Alias.01', stream: false, temperature: 0,
        messages: [{ role: 'system', content: '简短回复' }, { role: 'user', content: '你好' }] });
    const result = await client.complete(input, context, ids);
    assert.equal(result.status, 'completed');
    assert.equal(result.text, '早上好');
    assert.equal(captured.length, 1);
    assert.deepEqual(captured[0].body, preview.body);
    assert.equal(captured[0].endpointId, 'e');
    assert.ok(!('url' in captured[0]));
});

test('a new relay uses data alone and produces equal JSON and byte-split SSE results', async () => {
    const catalog = configuration();
    catalog.endpoints.push({ ...catalog.endpoints[0], id: 'relay', providerId: 'p2', url: 'https://two.invalid/x/custom' });
    catalog.deployments.push({ ...catalog.deployments[0], id: 'd2', providerId: 'p2', upstreamModelId: '山海',
        endpointIds: ['relay'], defaultEndpointId: 'relay' });
    catalog.models[0].deploymentIds.push('d2');
    const { client, captured, contextFor } = harness(p => p.body.stream ? stream : json, { catalog, split: 1 });
    const context = contextFor('d2');
    const req = { ...prompt, deploymentId: 'd2', delivery: 'stream' };
    const preview = client.preview(req, context);
    const events = [];
    for await (const event of client.stream(req, context, ids)) events.push(event);
    const result = events.at(-1).result;
    assert.equal(result.status, 'completed');
    assert.equal(result.text, '哈哈');
    assert.equal(result.reasoning, '摘要');
    assert.equal(result.usage.reported.totalTokens, 12);
    assert.equal(result.usage.reported.reasoningTokens, 1);
    assert.equal(events.filter(e => e.type === 'text.delta').length, 2);
    assert.equal(events.at(-2).type, 'usage.updated');
    assert.deepEqual(result, await client.complete({ ...req, delivery: 'complete' }, context, ids));
    assert.equal(captured.length, 2);
    assert.equal(captured[0].body.model, '山海');
    assert.equal(captured[0].endpointId, 'relay');
    assert.equal(preview.url, catalog.endpoints[1].url);
    assert.deepEqual(captured[0].body, preview.body);
});

test('HTTP rejection yields one terminal after retry policy, without leaking its body', async () => {
    const { registry, context } = harness(json);
    let sent = 0;
    const transport = createMockTransport(() => {
        sent++;
        return { status: 429, chunks: [new TextEncoder().encode('private')] };
    });
    const client = createModelClient({ registry, transport });
    const events = [];
    for await (const part of client.stream(prompt, context, ids)) events.push(part);
    assert.equal(sent, 1);
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'response.failed');
    assert.equal(events[0].result.httpStatus, 429);
    assert.doesNotMatch(JSON.stringify(events), /private/);
});

test('stopping after the first delta retains partial text without releasing queued events', async () => {
    const { client, context, captured } = harness(stream, { split: 4096 });
    const stop = new AbortController();
    const events = [];
    for await (const part of client.stream({ ...prompt, delivery: 'stream' }, context, { ...ids, signal: stop.signal })) {
        events.push(part);
        if (part.type === 'text.delta') stop.abort();
    }
    assert.equal(events.at(-1).type, 'response.cancelled');
    assert.equal(events.at(-1).result.text, '哈');
    assert.equal(captured.length, 1);
});
