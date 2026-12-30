import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import { path as urlImagePath } from './openlux-seedream.mjs';

export const alias = 'Cedar.Spring-07';
export const prompt = '只回复测试结果';
export const answer = '数据接入成功';
export const route = '/tenant/blue/dialogue:generate';
export const videoBytes = readFileSync(new URL('../reference-clip.mp4', import.meta.url));
const usage = { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 };

// Separate listeners catch a request that keeps the right path but goes to the wrong provider.
async function listen(t, calls, expected, path) {
    const relay = createServer(async (request, response) => {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        if (request.method === 'GET' && request.url === '/v1/models') {
            const authorized = request.headers.authorization === 'Bearer fixture-' + expected;
            calls.push({ site: expected, path: request.url, method: request.method, authorized });
            if (!authorized) return response.writeHead(401).end();
            return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: alias }] }));
        }
        const aurora = ['/v2/paint', '/v2/retouch', '/cinema/create', '/cinema/relay-task/status',
            '/cinema/relay-task/file'].includes(request.url);
        if (aurora || request.url === urlImagePath || request.url.startsWith('/v1/videos') || request.url.startsWith('/v1/images/')) {
            const contentType = request.headers['content-type'] || '';
            let body;
            if (contentType.startsWith('multipart/form-data;')) {
                const form = await new Response(Buffer.concat(chunks), { headers: { 'content-type': contentType } }).formData();
                body = {};
                for (const [key, value] of form) {
                    const field = typeof value === 'string' ? value :
                        { type: value.type, bytes: Buffer.from(await value.arrayBuffer()).toString('base64') };
                    (body[key] ??= []).push(field);
                }
            } else body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
            const authorized = request.headers.authorization === 'Bearer fixture-' + expected;
            calls.push({ site: expected, path: request.url, method: request.method, contentType, body, authorized });
            if (!authorized) return response.writeHead(401).end();
            if (aurora) {
                if (request.url.endsWith('/file')) {
                    return response.writeHead(200, { 'content-type': 'video/mp4' }).end(videoBytes);
                }
                const payload = request.url.startsWith('/cinema/')
                    ? { job: { code: 'relay-task', state: request.method === 'GET' ? 'completed' : 'queued' } }
                    : { result: { pictures: [{ b64_json: 'ZmFrZQ==' }] } };
                return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(payload));
            }
            if (request.url === urlImagePath) {
                const refusal = body.prompt === 'reject';
                const item = body.response_format === 'url' ? { url: 'https://assets.invalid/result.png' } : { b64_json: 'ZmFrZQ==' };
                return response.writeHead(refusal ? 400 : 200, { 'content-type': 'application/json' })
                    .end(JSON.stringify(refusal ? { error: { message: 'fixture refusal' } } : { data: [item] }));
            }
            if (request.url === '/v1/videos/' + expected + '-task/content' && request.method === 'GET') {
                return response.writeHead(200, { 'content-type': 'video/mp4' }).end(videoBytes);
            }
            const reject = expected === 'prior' && body.duration === '10s';
            response.writeHead(reject ? 400 : 200, { 'content-type': 'application/json' });
            return response.end(JSON.stringify(reject ? { error: { message: 'duration 10s unavailable: token=demo' } } :
                request.url.startsWith('/v1/images/') ? { data: [{ b64_json: 'ZmFrZQ==' }] } :
                { id: expected + '-task', status: request.method === 'GET' ? 'completed' : 'queued' }));
        }
        if (request.method !== 'POST' || request.url !== path) {
            calls.push({ path: request.url, authorized: false });
            response.writeHead(404).end();
            return;
        }
        const body = JSON.parse(Buffer.concat(chunks));
        const authorized = request.headers.authorization === 'Bearer fixture-' + expected;
        calls.push({ path: request.url, body, authorized });
        if (!authorized) return response.writeHead(401).end();
        const agent = body.messages.some(message => message.role === 'system');
        const text = agent ? JSON.stringify({ intent: 'chat', message: answer }) : answer;
        if (!body.stream) {
            response.writeHead(200, { 'content-type': 'application/json' });
            const choices = [{ message: { content: text }, finish_reason: 'stop' }];
            response.end(JSON.stringify(body.engine ? { result: { answers: choices }, usage } : { choices, usage }));
            return;
        }
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const part of [text.slice(0, -2), text.slice(-2)]) {
            response.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: part } }] }) + '\n\n');
        }
        response.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage })
            + '\n\ndata: [DONE]\n\n');
    });
    relay.listen(0, '127.0.0.1');
    await once(relay, 'listening');
    t.after(() => relay.close());
    return 'http://127.0.0.1:' + relay.address().port;
}

export async function startRelay(t) {
    const calls = [];
    const originalOrigin = await listen(t, calls, 'prior', '/v1/chat/completions');
    const origin = await listen(t, calls, 'relay', route);
    const session = {
        providers: [{ id: 'prior', type: 'openai', name: 'Original', endpoint: originalOrigin, apikey: 'fixture-prior' }],
        models: [{ id: 'text', name: 'Cedar', taskType: 'chat', protocol: 'openai', modelId: alias,
            providerIds: ['prior'], capabilities: { stream: true } }]
    };
    return { calls, origin, originalOrigin, session };
}
