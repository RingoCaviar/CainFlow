import test from 'node:test';
import assert from 'node:assert/strict';
import { webMediaTransport, webProviderSession, linkModelDiagnostics, measureModelStage, readModelJson } from '../js/features/model-api/index.js';
import { createModelTransport, createMockTransport, createHttpBridge, createRpcBridge } from '../js/features/model-api/index.js';

const plan = { generation: 1, authorizationVersion: 2, deploymentId: 'd', providerId: 'p', endpointId: 'e',
    protocolId: 'mock', method: 'POST', responseMode: 'events', body: { model: 'alias' },
    timeoutMs: 5000, url: 'https://never.invalid', request: { private: true } };
const ids = { executionId: 'x', requestId: 'r', attemptId: 'a', remainingMs: 3000 };
const sse = { 'content-type': 'text/event-stream; charset=utf-8' };
const encode = text => new TextEncoder().encode(text);

test('Web exposes only bounded, authorized video rejections and removes echoed credentials', async t => {
    const provider = { id: 'media-test', endpoint: 'https://fixture.invalid' };
    const secret = 'example-key';
    const targets = [['openlux-seedance', 'create'], ['openlux-seedance', 'poll'], ['openai', 'create']]
        .map(([protocolId, operation]) => ({ deploymentId: 'd', endpointId: 'e', protocolId, operation,
            url: provider.endpoint + '/' + operation, authMethod: 'bearer' }));
    const grant = webProviderSession.prepare(provider, secret);
    const staged = grant.bridge({ action: 'stageMigration', data: { providerId: provider.id,
        strict: true, sessionId: 'revision', targets } });
    grant.commit();
    t.after(() => webProviderSession.revoke(provider.id));
    let payload;
    t.mock.method(globalThis, 'fetch', async () => new Response(payload, { status: 400 }));
    async function rejection(target, body) {
        payload = body;
        const receipt = await webMediaTransport.open({ ...plan, ...target, providerId: provider.id,
            authorizationVersion: staged.result[0].version, responseMode: 'bytes',
            method: target.operation === 'poll' ? 'GET' : 'POST', body: { operation: target.operation } }, ids);
        assert.equal(receipt.status, 400);
        let text = '';
        for await (const block of receipt.bytes()) text += new TextDecoder().decode(block);
        return text;
    }

    const message = JSON.stringify({ error: { message: 'Invalid duration ' + secret, param: 'duration',
        request_id: 'id-' + secret, code: 'Rejected', extra: 'private' } });
    for (const target of targets.slice(0, 2)) {
        assert.deepEqual(JSON.parse(await rejection(target, message)), { error: {
            message: 'Invalid duration [已隐藏]', param: 'duration', request_id: 'id-[已隐藏]', code: 'Rejected' } });
    }
    assert.equal(await rejection(targets[2], message), '');
    assert.equal(await rejection(targets[0], ' '.repeat(32768) + message), '');
    assert.equal(await rejection(targets[0], new ReadableStream({
        pull(controller) {
            webProviderSession.revoke(provider.id);
            controller.enqueue(encode(message));
            controller.close();
        }
    }, { highWaterMark: 0 })), '');
});

function pair(channel) {
    return [
        createHttpBridge(async (url, init) => {
            assert.equal(url, '/api/model/bridge');
            return Response.json(await channel(JSON.parse(init.body)));
        }),
        createRpcBridge((method, frame) => {
            assert.equal(method, 'modelBridge');
            return channel(frame);
        })
    ];
}

for (const [index, label] of ['HTTP', 'RPC'].entries()) {
    test(label + ' diagnostics stay separate from content, transport failures and the saved result', async () => {
        const stages = [];
        const bridge = pair(({ action, data }) => {
            if (action === 'open') return { result: { status: 200, headers: sse, diagnosticId: 'handle' } };
            if (action === 'diagnosticStage') {
                stages.push(data);
                throw new Error('unavailable');
            }
            return { result: {} };
        })[index];
        const response = await createModelTransport(bridge).open(plan, ids);
        const media = linkModelDiagnostics(new Response('{"text":"private"}'), response);
        const result = linkModelDiagnostics(await readModelJson(media), media);
        assert.deepEqual(structuredClone(result), { text: 'private' });
        assert.equal(await measureModelStage(result, 'save', () => 42), 42);
        await assert.rejects(measureModelStage(result, 'save', () => { throw new Error('secret'); }), /secret/);
        await assert.rejects(readModelJson(linkModelDiagnostics(new Response('private'), response)), SyntaxError);
        response.close();
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(stages.map(({ stage, outcome }) => [stage, outcome]),
            [['parse', 'ok'], ['save', 'ok'], ['save', 'failed'], ['parse', 'failed']]);
        for (const data of stages) {
            assert.equal(data.diagnosticId, 'handle');
            assert.ok(Number.isInteger(data.ms) && data.ms >= 0);
            assert.deepEqual(Object.keys(data).sort(), ['diagnosticId', 'ms', 'outcome', 'stage']);
        }
    });

    test(label + ' only open gets extra first-byte time within remaining and bridge limits', async t => {
        const timers = [];
        const schedule = globalThis.setTimeout;
        t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
            timers.push(ms);
            return schedule(fn, ms, ...args);
        });
        const image = { ...plan, responseMode: 'bytes', body: { operation: 'create', json: {} },
            timeoutMs: 300000, firstByteTimeoutMs: 180000 };
        for (const [remainingMs, limits, expected] of [[250000, {}, 210000], [70000, {}, 71000],
            [250000, { bridgeTimeoutMs: 80000 }, 80000]]) {
            const frames = [];
            const transport = createModelTransport(pair(({ action, data }) => {
                if (action === 'open') frames.push(data);
                return { result: action === 'open' ? { status: 200, headers: {} } : { done: true } };
            })[index], limits);
            timers.length = 0;
            const response = await transport.open(image, { ...ids, remainingMs });
            await response.bytes().next();
            assert.equal(frames[0].firstByteTimeoutMs, Math.min(remainingMs, 180000));
            assert.equal(frames[0].timeoutMs, remainingMs);
            assert.deepEqual(timers, [expected, Math.min(limits.bridgeTimeoutMs ?? 95000, remainingMs + 1000)]);
        }
    });

    test(label + ' pull only, one-byte UTF-8, CRLF and multi-line SSE', async () => {
        const input = encode(': ping\r\n\r\nid: 7\revent: update\ndata: 你好\r\ndata: !\r\n\r\ndata: tail\n\n');
        let count = 0;
        const transport = createModelTransport(pair(({ action, data }) => {
            if (action === 'open') {
                assert.equal(data.timeoutMs, 3000);
                assert.ok(!('url' in data) && !('request' in data));
                return { result: { status: 200, headers: sse } };
            }
            return { result: count < input.length ? { chunk: btoa(String.fromCharCode(input[count++])) } : { done: true } };
        })[index]);
        const response = await transport.open(plan, ids);
        assert.equal(count, 0);
        const stream = response.events();
        assert.deepEqual((await stream.next()).value, { id: '7', event: 'update', data: '你好\n!' });
        assert.ok(count < input.length);
        assert.deepEqual((await stream.next()).value, { id: '7', event: 'message', data: 'tail' });
        assert.equal((await stream.next()).done, true);
        await assert.rejects(response.json(), { code: 'already_consumed' });
    });

    test(label + ' JSON and idle timeout preserve delivery facts', async () => {
        for (const idle of [true, false]) {
            let sent = false;
            const bridge = pair(({ action }) => {
                if (action === 'open') return { result: { status: 200, headers: { 'content-type': 'application/json' } } };
                if (idle) return { error: { code: 'idle_timeout', delivery: 'response_received', headers: true } };
                if (sent) return { result: { done: true } };
                sent = true;
                return { result: { chunk: Buffer.from('{"结果":0}').toString('base64') } };
            })[index];
            const response = await createModelTransport(bridge).open(plan, ids);
            assert.equal(response.mode, 'json');
            if (idle) await assert.rejects(response.json(), { code: 'idle_timeout', delivery: 'response_received', headers: true });
            else assert.deepEqual(await response.json(), { 结果: 0 });
        }
    });

    test(label + ' abort before open and while reading stops delivery and cancels upstream', async () => {
        const actions = [];
        const control = new AbortController();
        const late = Promise.withResolvers();
        const bridge = pair(({ action }) => {
            actions.push(action);
            if (action === 'read') return late.promise;
            return { result: { status: 200, headers: sse } };
        })[index];
        const transport = createModelTransport(bridge);
        await assert.rejects(transport.open(plan, { ...ids, signal: AbortSignal.abort() }), { delivery: 'not_sent' });
        assert.deepEqual(actions, []);
        const result = await transport.open(plan, { ...ids, signal: control.signal });
        const next = result.events().next();
        control.abort();
        late.resolve({ result: { chunk: btoa('data: late\n\n') } });
        await assert.rejects(next, { code: 'cancelled', delivery: 'response_received' });
        assert.deepEqual(actions, ['open', 'read', 'cancel']);
    });
}

test('bounded mock rejects malformed UTF-8, oversized, incomplete and unknown formats', async () => {
    for (const [block, code] of [[encode('data: too long\n\n'), 'event_limit'], [encode('data: x\n'), 'incomplete_event'],
        [new Uint8Array([255]), 'invalid_utf8']]) {
        const response = await createMockTransport(() => ({ chunks: [block], headers: sse }), { eventLimit: 8 }).open(plan, ids);
        await assert.rejects(response.events().next(), { code });
    }
    const mock = createMockTransport(() => ({ chunks: [encode('123')] }), { maxBytes: 2 });
    await assert.rejects((await mock.open(plan, ids)).json(), { code: 'body_limit' });
    await assert.rejects((await mock.open({ ...plan, responseMode: 'bytes' }, ids)).bytes().next(), { code: 'body_limit' });
    const other = createMockTransport(() => ({ chunks: [], headers: { 'content-type': 'text/html' } }));
    await assert.rejects(other.open(plan, ids), { code: 'unknown_format' });
});

test('cancellation discards remaining frames already buffered in a single read', async () => {
    const control = new AbortController();
    const mock = createMockTransport(() => ({ chunks: [encode('data: first\n\ndata: late\n\n')], headers: sse }));
    const stream = (await mock.open(plan, { ...ids, signal: control.signal })).events();
    assert.equal((await stream.next()).value.data, 'first');
    control.abort();
    await assert.rejects(stream.next(), { code: 'cancelled' });
});
