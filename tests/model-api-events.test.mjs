import test from 'node:test';
import assert from 'node:assert/strict';
import { createResponseAggregator } from '../js/features/model-api/index.js';

const ids = { executionId: 'e', requestId: 'r', attemptId: 'a' };
const schema = { type: 'object', required: ['n'], properties: { n: { type: 'integer' } }, additionalProperties: false };
const tools = [{ name: 'read', parameters: schema }];
const output = { type: 'json_schema', schema };

function stream(options = {}, start = true) {
    const state = createResponseAggregator({ ...ids, ...options });
    let sequence = 0;
    const emit = (type, payload) => state.apply({
        ...ids, sequence: ++sequence, timestamp: 1, candidateIndex: 0, type, ...payload
    });
    if (start) emit('response.started');
    const text = (delta, extra) => emit('text.delta', { blockId: 'body', delta, ...extra });
    const done = (finishReason = 'stop', extra) => emit('response.completed', { finishReason, ...extra });
    return { state, emit, text, done };
}

test('one complete JSON response and streamed text produce identical frozen results including tail usage', () => {
    function collect(parts) {
        const { text, emit, done } = stream();
        for (const part of parts) text(part);
        emit('usage.updated', { usage: { outputTokens: 1 }, source: 'estimated' });
        for (let i = 0; i < 2; i++) emit('usage.updated', { usage: { outputTokens: 2, reasoningTokens: 1 } });
        return done();
    }
    const result = collect(['哈哈']);
    assert.deepEqual(result, collect(['哈', '哈']));
    assert.equal(result.text, '哈哈');
    assert.deepEqual(result.usage, { reported: { outputTokens: 2, reasoningTokens: 1 }, estimated: { outputTokens: 1 } });
    assert.ok(Object.isFrozen(result.content[0]));
});

test('block order, candidate isolation, stable upstream identity and cumulative prefixes', () => {
    const { text, emit, done } = stream();
    text('B', { index: 1 });
    text('ignored', { candidateIndex: 1 });
    text('A', { blockId: 'first', index: 0, sourceEventId: '1' });
    text('A', { blockId: 'first', index: 0, sourceEventId: '1' });
    text('BC', { mode: 'snapshot' });
    emit('reasoning.delta', { blockId: 'body', delta: 'summary' });
    const result = done('length');
    assert.equal(result.text, 'ABC');
    assert.equal(result.reasoning, 'summary');
    assert.equal(result.finishReason, 'length');
    assert.equal(result.status, 'completed');
    assert.equal(result.warnings.length, 1);
});

test('conflicts, rewrites, wrong attempts and sequence regression fail closed', () => {
    for (const extra of [{ sourceEventId: 'x' }, { mode: 'snapshot' }, { attemptId: 'other' }, { sequence: 2 }]) {
        const { text, done } = stream();
        text('A', { sourceEventId: 'x' });
        text('B', extra);
        assert.equal(done().status, 'failed');
    }
});

test('interleaved tools are validated independently and released together in start order', () => {
    const { state, emit, done } = stream({ tools });
    for (const callId of ['a', 'b']) emit('tool.started', { callId, name: 'read' });
    emit('tool.arguments.delta', { callId: 'a', delta: '{"n":' });
    emit('tool.arguments.delta', { callId: 'b', delta: '{"n":2}' });
    emit('tool.completed', { callId: 'b' });
    emit('tool.arguments.delta', { callId: 'a', delta: '1}' });
    emit('tool.completed', { callId: 'a' });
    assert.equal(state.result, undefined);
    assert.deepEqual(done('tool_call').toolCalls, [
        { callId: 'a', name: 'read', arguments: { n: 1 } },
        { callId: 'b', name: 'read', arguments: { n: 2 } }
    ]);
});

test('invalid or unfinished calls never publish executable arguments', () => {
    for (const delta of ['{', '{}', '{"n":false}', '{"n":1}']) {
        const { emit, done } = stream({ tools });
        emit('tool.started', { callId: 'x', name: 'read' });
        emit('tool.arguments.delta', { callId: 'x', delta });
        if (delta !== '{"n":1}') emit('tool.completed', { callId: 'x' });
        const result = done('tool_call');
        assert.equal(result.status, 'failed');
        assert.deepEqual(result.toolCalls, []);
    }
});

test('EOF preserves readable text only and the first terminal event wins', () => {
    const { text, state, emit, done } = stream({ tools, output });
    text('{"n":0}');
    emit('tool.started', { callId: 'x', name: 'read' });
    emit('tool.arguments.delta', { callId: 'x', delta: '{"n":1}' });
    emit('tool.completed', { callId: 'x' });
    const result = state.finish();
    assert.equal(result.status, 'interrupted');
    assert.equal(result.text, '{"n":0}');
    assert.equal(result.structuredOutput, undefined);
    assert.deepEqual(result.toolCalls, []);
    assert.equal(done(), result);
    assert.equal(state.diagnostics.length, 1);
    for (const status of ['cancelled', 'failed']) {
        const waiting = stream({}, false);
        waiting.emit('response.' + status);
        assert.equal(waiting.done().status, status);
    }
});

test('strict structured parsing accepts native values and full fences only', () => {
    const a = stream({ output });
    a.text('```json\n{"n":');
    a.text('0}\n```');
    assert.deepEqual(a.done().structuredOutput, { n: 0 });
    const b = stream({ output });
    assert.deepEqual(b.done('stop', { structuredOutput: { n: 1 } }).structuredOutput, { n: 1 });
    for (const bad of ['{}', '{"n":0,"extra":1}', '{"n":', 'prefix {"n":1}', '{"n":0} suffix']) {
        const s = stream({ output });
        s.text(bad);
        assert.equal(s.done().status, 'failed');
        assert.equal(s.state.result.text, bad);
        assert.equal(s.state.result.structuredOutput, undefined);
    }
});

test('explicit refusal skips JSON parsing, whitespace and reasoning alone are empty', () => {
    const s = stream({ output });
    s.emit('refusal.delta', { blockId: 'r', delta: '拒绝' });
    assert.equal(s.done('refusal').status, 'completed');
    assert.equal(s.state.result.text, '');
    const empty = stream();
    empty.emit('reasoning.delta', { blockId: 'r', delta: 'summary' });
    empty.text(' ');
    assert.equal(empty.done().error.code, 'empty_response');
});

test('truncation retains its reason on validation failure and never releases tool calls', () => {
    const s = stream({ output });
    s.text('{"n":');
    assert.equal(s.done('length').error.code, 'invalid_json');
    assert.equal(s.state.result.finishReason, 'length');
    const t = stream({ tools });
    t.emit('tool.started', { callId: 'x', name: 'read' });
    t.emit('tool.arguments.delta', { callId: 'x', delta: '{"n":1}' });
    t.emit('tool.completed', { callId: 'x' });
    assert.equal(t.done('length').status, 'failed');
    assert.deepEqual(t.state.result.toolCalls, []);
});

test('schema checks cover nested arrays, false, invalid native values and unsupported keywords', () => {
    const spec = { type: 'json_schema', schema: { type: 'array', items: { type: 'boolean', enum: [false] } } };
    for (const [value, status] of [[[false], 'completed'], [[true], 'failed'], [[0], 'failed']]) {
        const s = stream({ output: spec });
        assert.equal(s.done('stop', { structuredOutput: value }).status, status);
    }
    assert.throws(() => stream({ output: { ...output, schema: { properties: { optional: { pattern: 'abc' } } } } }),
        { code: 'unsupported_schema' });
});

test('metadata, search and citations are detached from inputs, late updates are diagnostic only', () => {
    const { emit, text, done, state } = stream();
    const citation = { sourceId: 'a', start: 0, end: 1 };
    emit('search.source.added', { data: { sourceId: 'a' } });
    text('x');
    emit('citation.added', { citation });
    citation.start = 9;
    emit('metadata.updated', { metadata: { responseId: 'upstream' } });
    emit('response.warning', { code: 'partial_search' });
    const result = done();
    emit('usage.updated', { usage: { totalTokens: 100 } });
    assert.equal(result.citations[0].start, 0);
    assert.equal(result.search[0].data.sourceId, 'a');
    assert.equal(result.metadata.responseId, 'upstream');
    assert.deepEqual(result.warnings, ['partial_search']);
    assert.deepEqual(result.usage, {});
    assert.equal(state.diagnostics.length, 1);
});
