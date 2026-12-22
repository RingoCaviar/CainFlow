import test from 'node:test';
import assert from 'node:assert/strict';
import { configuration, harness, prompt, ids, tools, event } from './fixtures/model-api/harness.mjs';
import { chunk, json, stream } from './fixtures/model-api/chat.mjs';

test('Chat maps Agent history, tool IDs, schema, ordered image, explicit 0 and reasoning without leaking media in preview', () => {
    const { client, context } = harness(json);
    const request = { ...prompt, tools, generation: { temperature: 0, maxOutputTokens: 64, topP: 0.9 },
        reasoning: { effort: 'high' }, output: { type: 'json_schema', schema: { type: 'object' } },
        messages: [{ role: 'user', content: [{ type: 'image', source: { kind: 'inline', mimeType: 'image/png', data: 'YWJj' } },
            { type: 'text', text: '看图' }] },
        { role: 'assistant', content: [{ type: 'toolCall', callId: 'c', name: 'read', arguments: { id: 2 } }] },
        { role: 'tool', content: [{ type: 'toolResult', callId: 'c', result: { found: false } }] }] };
    const { body } = client.resolve(request, context).plan;
    assert.deepEqual(body.messages[0].content, [{ type: 'image_url', image_url: { url: 'data:image/png;base64,YWJj' } },
        { type: 'text', text: '看图' }]);
    assert.equal(body.messages[1].tool_calls[0].id, body.messages[2].tool_call_id);
    assert.equal(body.messages[2].content, '{"found":false}');
    assert.equal(body.temperature, 0);
    assert.equal(body.max_completion_tokens, 64);
    assert.equal(body.top_p, 0.9);
    assert.equal(body.reasoning_effort, 'high');
    assert.equal(body.response_format.json_schema.schema.type, 'object');
    assert.doesNotMatch(JSON.stringify(client.preview(request, context)), /YWJj|found/);
});

test('interleaved tool arguments complete only after valid terminal and schema checks', async () => {
    const part = (index, args, id) => ({ index, id, function: { name: id && 'read', arguments: args } });
    const output = chunk({ tool_calls: [part(0, '{"id":', 'a'), part(1, '{"id":', 'b')] }) +
        chunk({ tool_calls: [part(1, '2}'), part(0, '1}')] }, 'tool_calls') + event('[DONE]');
    const { client, context } = harness(output);
    const result = await client.complete({ ...prompt, tools, delivery: 'stream' }, context, ids);
    assert.deepEqual(result.toolCalls.map(c => [c.callId, c.arguments.id]), [['a', 1], ['b', 2]]);
});

test('partial streams, provider errors and explicit streaming mismatch cannot publish success', async () => {
    for (const [reply, code] of [[stream.replace(event('[DONE]'), ''), 'missing_terminal'],
        [event({ error: { message: 'sensitive' } }), 'provider_error'], [json, 'stream_required'],
        [event({ choices: [{}] }), 'invalid_response']]) {
        const { client, captured, context } = harness(reply);
        const result = await client.complete({ ...prompt, delivery: 'stream' }, context, ids);
        assert.equal(result.error.code, code);
        assert.notEqual(result.status, 'completed');
        assert.equal(captured.length, 1);
        assert.doesNotMatch(JSON.stringify(result), /sensitive/);
    }
});

test('unsupported attachment or switch fails preflight without network', async () => {
    const { client, captured, context } = harness(json, { catalog: configuration() });
    const input = { ...prompt, messages: [{ role: 'user', content: [
        { type: 'video', source: { kind: 'url', url: 'https://video.invalid/v' } }] }] };
    for (const req of [input, { ...prompt, reasoning: { enabled: true } }]) {
        await assert.rejects(client.complete(req, context), { code: 'unencodable' });
    }
    assert.equal(captured.length, 0);
});
