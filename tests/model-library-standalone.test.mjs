import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = mkdtempSync(join(tmpdir(), 'cainflow-export-'));
const distribution = join(root, 'library');
after(() => rmSync(root, { recursive: true, force: true }));
before(() => {
    const script = fileURLToPath(new URL('../scripts/export-model-api.mjs', import.meta.url));
    execFileSync(process.execPath, [script, distribution], { windowsHide: true });
    assert.ok(!readdirSync(distribution, { recursive: true }).some(file =>
        /(?:^|[\\/])(?:index|legacy-ark|web-[^/\\]+)\.js$/.test(file)));
});

// Isolate every catalog and session, including the experimental provider copies.
async function standalone(t, extraProtocols = []) {
    t.mock.method(globalThis, 'fetch', () => assert.fail('Unexpected network access'));
    const dir = mkdtempSync(join(tmpdir(), 'cainflow-models-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    cpSync(distribution, dir, { recursive: true });
    if (extraProtocols.length) {
        const file = join(dir, 'protocols/openai/copies.json');
        const current = JSON.parse(readFileSync(file, 'utf8'));
        writeFileSync(file, JSON.stringify([...current, ...extraProtocols]));
    }
    return import(pathToFileURL(join(dir, 'core.js')).href);
}

const relays = JSON.parse(readFileSync(new URL('./fixtures/model-api/relay-copies.json', import.meta.url), 'utf8'));
const relayImage = relays.find(def => def.id === 'aurora-paint');
const relayVideo = relays.find(def => def.id === 'aurora-film');
const frame = 'data:image/png;base64,AA==';
const clip = 'https://example.invalid/input.mp4';
const output = 'https://example.invalid/result.mp4';
const cases = [
    ['text', 'kling-v3', { duration: '15', mode: '4k' }, {}, { duration: 15, mode: '4k' }],
    ['image', 'kling-v2-5-turbo', {}, { image_1: frame }, { image: 'AA==', mode: 'std', duration: 5 }],
    ['omni', 'kling-video-o1', {}, { image_1: frame }, { image_list: [{ type: 'first_frame', image_url: 'AA==' }], mode: 'pro', duration: 5 }],
    ['motion', 'kling-v3', { referenceVideoUrls: clip }, { image_1: frame },
        { image_url: frame, video_url: clip, mode: 'std', character_orientation: 'video' }]
];

function selection(catalog, protocolId, modelId, endpoint = 'https://example.invalid/v1') {
    const def = catalog.get(protocolId);
    const model = { id: 'm', providerModelId: 'row', providerId: 'p', modelId, taskType: def.task,
        protocolId, protocol: def.adapter, protocolVersion: def.version };
    const provider = { id: 'p', endpoint };
    const targets = [];
    for (const [path, operation] of [['create', 'create'], ['edit', 'create'], ['query', 'poll'], ['download', 'download']]) {
        if ((path === 'edit' && !def.edit) || (path === 'query' && !def.poll) || (path === 'download' && !def.download)) continue;
        const url = catalog.mediaUrl(model, provider, def.task, path, 'TASK').replace('TASK', '{taskId}');
        targets.push({ operation, version: 1, protocolId, authMethod: def.auth, deploymentId: 'deploy', endpointId: path, url });
    }
    provider.modelAccess = { targets };
    return { model, provider };
}

function transportFor(api, calls) {
    return api.createMockTransport(packet => {
        const { operation, taskId } = packet.body;
        calls.push(operation);
        if (operation === 'poll') assert.equal(taskId, 'job');
        const data = { task_id: 'job', task_status: operation === 'create' ? 'submitted' : 'succeed',
            task_result: { videos: [{ url: output }] } };
        return { chunks: [new TextEncoder().encode(JSON.stringify({ code: 0, data }))] };
    });
}

test('standalone video plans, grants and status decoding work without CainFlow', async t => {
    const api = await standalone(t);
    for (const [kind, modelId, params, inputs, expected] of cases) {
        const calls = [];
        const engine = api.createMediaClient({ transport: transportFor(api, calls) });
        const binding = selection(api.protocolCatalog, 'openlux-kling-' + kind, modelId);
        const prompt = kind === 'motion' ? '' : '湖面';
        const plan = engine.planVideo({ ...binding, prompt, inputs, settings: { protocolParams: params } });
        assert.deepEqual(plan.body, { model_name: modelId, ...(prompt && { prompt }), ...expected });
        assert.deepEqual(calls, []);
        const receipt = await engine.submit(plan);
        assert.equal(receipt.id, 'job');
        const result = await engine.query(binding, receipt.id);
        assert.equal(result.video_url, output);
        assert.deepEqual(calls, ['create', 'poll']);
        binding.provider.modelAccess.targets = [];
        await assert.rejects(engine.submit(plan), /授权|变化/);
        assert.equal(calls.length, 2);
    }
});

function reply(data, status = 200) {
    return { status, chunks: [new TextEncoder().encode(JSON.stringify(data))] };
}

test('independent chat streams UTF-8 text with an injected transport', async t => {
    const api = await standalone(t);
    const url = 'https://aurora.invalid/chat';
    const protocolId = 'openai-chat';
    const registry = api.createModelRegistry({
        schemaVersion: 1, protocols: [{ id: protocolId, encodes: ['chat', 'stream'] }],
        endpoints: [{ id: 'e', protocolId, providerId: 'p', url }],
        deployments: [{ id: 'd', providerId: 'p', upstreamModelId: 'aurora', profileId: 'builtin/generic-chat',
            endpointIds: ['e'], defaultEndpointId: 'e' }],
        models: [{ id: 'm', deploymentIds: ['d'] }]
    });
    const transport = api.createMockTransport(packet => {
        assert.equal(packet.body.model, 'aurora');
        const event = { choices: [{ delta: { content: '湖面' }, finish_reason: 'stop' }] };
        const bytes = new TextEncoder().encode('data: ' + JSON.stringify(event) + '\n\ndata: [DONE]\n\n');
        return { headers: { 'content-type': 'text/event-stream' }, chunks: Array.from(bytes, b => Uint8Array.of(b)) };
    });
    const client = api.createModelClient({ registry, transport });
    const input = { deploymentId: 'd', delivery: 'stream', messages: [{ role: 'user', content: '描述场景' }] };
    const authorization = { deploymentId: 'd', providerId: 'p', targets: [{ id: 'e', protocolId, url, version: 1 }] };
    const events = [];
    for await (const event of client.stream(input, { authorization })) events.push(event);
    assert.equal(events.at(-1).result.text, '湖面');
});

test('an isolated supplier upgrade changes a single protocol data file and leaves existing routes intact', async t => {
    const original = await standalone(t);
    const endpoint = 'https://aurora.invalid';
    const modelId = 'aurora-paint';
    const base = original.protocolCatalog.get('openai');
    const v2 = relayImage;
    const upgraded = await standalone(t, [v2]);
    assert.equal(original.protocolCatalog.get(v2.id), undefined);
    for (const [api, protocol] of [[original, base], [upgraded, v2], [upgraded, base]]) {
        const binding = selection(api.protocolCatalog, protocol.id, modelId, endpoint);
        const modern = protocol.id === v2.id;
        const expected = endpoint + (modern ? '/v2/paint' : '/v1/images/generations');
        assert.equal(binding.provider.modelAccess.targets[0].url, expected);
        const calls = [];
        const transport = api.createMockTransport(packet => {
            calls.push(packet);
            const { json } = packet.body;
            assert.equal(json[modern ? 'description' : 'prompt'], '湖面');
            assert.equal(json[modern ? 'engine' : 'model'], modelId);
            assert.equal(json[modern ? 'model' : 'engine'], undefined);
            const pictures = [{ b64_json: 'AA==' }];
            return reply(modern ? { result: { pictures } } : { data: pictures });
        });
        const engine = api.createMediaClient({ transport });
        if (modern) {
            const stale = { ...binding.model, protocolVersion: 1 };
            assert.throws(() => engine.planImage({ ...binding, model: stale, prompt: '湖面' }), /协议/);
        }
        const plan = engine.planImage({ ...binding, prompt: '湖面' });
        assert.deepEqual(await engine.submit(plan), { dataUrl: frame });
        assert.equal(calls.length, 1);
        assert.equal(calls[0].protocolId, protocol.id);
    }
});

test('a renamed image format still identifies the returned bytes unless the response specifies a format', async t => {
    const api = await standalone(t);
    const definition = { ...relayImage, request: { ...relayImage.request, output_format: 'fmt' } };
    const protocols = api.createProtocolCatalog([definition]);
    const binding = selection(protocols, definition.id, 'aurora-paint');
    const responses = [{}, { output_format: 'webp' }];
    const engine = api.createMediaClient({ protocols, transport: api.createMockTransport(({ body }) => {
        assert.equal(body.json.fmt, 'jpeg');
        assert.equal(body.json.output_format, undefined);
        return reply({ ...responses.shift(), result: { pictures: [{ b64_json: 'AA==' }] } });
    }) });
    for (const format of ['jpeg', 'webp']) {
        const plan = engine.planImage({ ...binding, prompt: '湖面', settings: { protocolParams: { output_format: 'jpeg' } } });
        assert.equal((await engine.submit(plan)).dataUrl, 'data:image/' + format + ';base64,AA==');
    }
});

test('image edit keeps input order, mask bytes and the separate multipart grant', async t => {
    const api = await standalone(t);
    const binding = selection(api.protocolCatalog, 'openai', 'gpt-image-1');
    const reads = [];
    const readImage = async value => {
        reads.push(value);
        return new Blob([value], { type: 'image/png' });
    };
    let packet;
    const transport = api.createMockTransport(request => {
        packet = request;
        return reply({ data: [{ url: 'https://aurora.invalid/edited.png' }] });
    });
    const engine = api.createMediaClient({ transport, readImage });
    const inputs = { image_2: 'second', image_1: 'first', mask: 'mask' };
    const plan = engine.planImage({ ...binding, prompt: '水彩', inputs });
    assert.equal(plan.multipart, true);
    inputs.image_1 = 'changed';
    assert.deepEqual(reads, []);
    assert.equal((await engine.submit(plan)).url, 'https://aurora.invalid/edited.png');
    assert.deepEqual(reads, ['first', 'second', 'mask']);
    assert.equal(packet.endpointId, 'edit');
    const form = await new Response(Buffer.from(packet.body.multipart, 'base64'), {
        headers: { 'content-type': packet.body.contentType }
    }).formData();
    assert.deepEqual(await Promise.all(form.getAll('image[]').map(file => file.text())), ['first', 'second']);
    assert.equal(await form.get('mask').text(), 'mask');
});

test('a lost acknowledgement cannot cause automatic resubmission or cross-task delivery', async t => {
    const api = await standalone(t);
    const binding = selection(api.protocolCatalog, 'openlux-kling-text', 'kling-v3');
    const calls = [];
    const engine = api.createMediaClient({ transport: api.createMockTransport(packet => {
        calls.push(packet.body.operation);
        return reply({ data: packet.body.operation === 'poll' ? { task_id: 'other' } : {} });
    }) });
    const plan = engine.planVideo({ ...binding, prompt: '湖面' });
    assert.throws(() => { plan.body.prompt = 'replaced'; }, TypeError);
    await assert.rejects(engine.submit({ ...plan }), /计划/);
    await assert.rejects(engine.submit(plan, { signal: AbortSignal.abort() }), { name: 'AbortError' });
    assert.deepEqual(calls, []);
    const first = engine.submit(plan);
    await assert.rejects(engine.submit(plan), /重复/);
    await assert.rejects(first, api.isUncertainDelivery);
    await assert.rejects(engine.submit(plan), /重复/);
    await assert.rejects(engine.query(binding, 'job'), /不匹配/);
    assert.deepEqual(calls, ['create', 'poll']);
});

test('query and download cannot switch a task to another account at the same URL before dispatch', async t => {
    const api = await standalone(t);
    const calls = [];
    const engine = api.createMediaClient({ transport: api.createMockTransport(packet => {
        calls.push([packet.providerId, packet.body.operation, packet.body.taskId]);
        return reply({ id: 'job', status: 'completed' });
    }) });
    for (const operation of ['query', 'download']) {
        const binding = selection(api.protocolCatalog, 'veo-openai', 'video');
        const pending = engine[operation](binding, 'job');
        binding.provider.id = 'other';
        binding.provider.modelAccess.targets.forEach(target => { target.deploymentId = 'other-deploy'; });
        await assert.rejects(pending, /授权|变化/);
    }
    assert.deepEqual(calls, []);
});

test('a video relay changes creation, polling, download and response fields without a new adapter', async t => {
    const api = await standalone(t);
    const definition = relayVideo;
    const protocols = api.createProtocolCatalog([definition]);
    const binding = selection(protocols, definition.id, 'aurora-movie', 'https://aurora.invalid');
    assert.deepEqual(binding.provider.modelAccess.targets.map(t => t.url), [
        'https://aurora.invalid/cinema/create', 'https://aurora.invalid/cinema/{taskId}/status',
        'https://aurora.invalid/cinema/{taskId}/file'
    ]);
    const calls = [];
    const transport = api.createMockTransport(({ body }) => {
        calls.push(body.operation);
        if (body.operation === 'create') {
            assert.equal(body.json.engine, 'aurora-movie');
            assert.equal(body.json.description, '湖面');
            return reply({ job: { code: 'r-123', state: 'submitted' } });
        }
        assert.equal(body.taskId, 'r-123');
        if (body.operation === 'poll') return reply({ job: { code: 'r-123', state: 'completed' } });
        return { chunks: [Uint8Array.of(1, 2, 3)] };
    });
    const engine = api.createMediaClient({ transport, protocols });
    const plan = engine.planVideo({ ...binding, prompt: '湖面' });
    const { id } = await engine.submit(plan);
    assert.equal(id, 'r-123');
    assert.equal((await engine.query(binding, id)).status, 'completed');
    const bytes = new Uint8Array(await (await engine.download(binding, id)).arrayBuffer());
    assert.deepEqual(bytes, Uint8Array.of(1, 2, 3));
    await assert.rejects(engine.query(binding, '../other'));
    binding.provider.modelAccess.targets.pop();
    await assert.rejects(engine.download(binding, id), /授权/);
    assert.deepEqual(calls, ['create', 'poll', 'download']);
});

test('Google uses prepared attachments and URL-only image protocols never upload local references', async t => {
    const api = await standalone(t);
    const proxy = selection(api.protocolCatalog, 'openlux-seedream-pro', 'seedream');
    const google = selection(api.protocolCatalog, 'google', 'gemini-2.5-flash-image');
    const inlineData = { data: 'AA==', mimeType: 'image/png' };
    const pdf = { data: 'YQ==', mimeType: 'application/pdf' };
    const engine = api.createMediaClient({ transport: api.createMockTransport(() =>
        reply({ candidates: [{ content: { parts: [{ inlineData }] } }] })) });
    const prompt = '湖面';
    const inputs = { image_1: frame };
    const plan = engine.planImage({ ...google, prompt, inputs, referenceFirst: true, attachments: [pdf] });
    assert.deepEqual(plan.body.contents[0].parts, [{ inlineData }, { text: prompt }, { inlineData: pdf }]);
    assert.deepEqual(await engine.submit(plan), { dataUrl: frame });
    assert.throws(() => engine.planImage({ ...google, prompt, attachments: [{ ...pdf, fileUri: 'file:attachment-0' }] }));
    assert.throws(() => engine.planImage({ ...proxy, prompt, inputs }), /参考图/);
    const urls = ['https://example.invalid/a.png', 'https://example.invalid/b.png'];
    assert.deepEqual(engine.planImage({ ...proxy, prompt, inputs: { referenceImages: urls } }).body.image, urls);
});

test('Kling keeps the order of first and last frames and blocks unprepared video references', async t => {
    const api = await standalone(t);
    const engine = api.createMediaClient({ transport: api.createMockTransport(() => assert.fail('unexpected send')) });
    const binding = selection(api.protocolCatalog, 'openlux-kling-omni', 'kling-video-o1');
    const inputs = { image_2: 'data:image/png;base64,AQ==', image_1: frame };
    const plan = engine.planVideo({ ...binding, prompt: '湖面', inputs });
    assert.deepEqual(plan.body.image_list, [
        { type: 'first_frame', image_url: 'AA==' }, { type: 'end_frame', image_url: 'AQ==' }
    ]);
    assert.throws(() => engine.planVideo({ ...binding, inputs: { video: 'asset://video' }, preview: true }), /准备/);
    const denied = selection(api.protocolCatalog, 'openlux-kling-motion', 'kling-v3');
    assert.throws(() => engine.planVideo({ ...denied, inputs: { image_1: frame, video: clip },
        mediaBindings: { video: ['[已连接视频]'] } }));
});

test('a relay can rename the edit route and fields, and a revoked edit grant blocks sending', async t => {
    const api = await standalone(t);
    const relay = relayImage;
    const protocols = api.createProtocolCatalog([relay]);
    const binding = selection(protocols, relay.id, 'aurora-paint');
    const calls = [];
    const transport = api.createMockTransport(packet => {
        calls.push(packet);
        return reply({ data: [{ b64_json: 'AA==' }] });
    });
    let revoke = false;
    const readImage = async value => {
        if (revoke) binding.provider.modelAccess.targets = [];
        return new Blob([value], { type: 'image/png' });
    };
    const engine = api.createMediaClient({ protocols, transport, readImage });
    const options = { ...binding, prompt: '湖面', inputs: { image: frame } };
    const plan = engine.planImage(options);
    assert.equal(plan.multipart, true);
    await engine.submit(plan);
    const packet = calls[0];
    assert.equal(packet.endpointId, 'edit');
    const form = await new Response(Buffer.from(packet.body.multipart, 'base64'), {
        headers: { 'content-type': packet.body.contentType }
    }).formData();
    assert.equal(form.get('description'), '湖面');
    assert.equal(form.get('engine'), 'aurora-paint');
    assert.equal(form.get('prompt'), null);
    revoke = true;
    await assert.rejects(engine.submit(engine.planImage(options)), /授权/);
    assert.equal(calls.length, 1);
});

test('malformed, refused and failed video replies expose no request secrets or partial result URLs', async t => {
    const api = await standalone(t);
    const binding = selection(api.protocolCatalog, 'openlux-kling-text', 'kling-v3');
    const error = { message: 'bad input token=private-value' };
    const replies = [
        { chunks: [new TextEncoder().encode('private-value')] },
        reply({ error }, 400),
        reply({ code: 401, ...error }),
        reply({ data: { task_id: 'job', task_status: 'failed', task_status_msg: error.message,
            task_result: { videos: [{ url: output }] } } })
    ];
    const engine = api.createMediaClient({ transport: api.createMockTransport(() => replies.shift()) });
    const submit = () => engine.submit(engine.planVideo({ ...binding, prompt: '湖面' }));
    await assert.rejects(submit(), err => err.code === 'invalid_json' && api.isUncertainDelivery(err)
        && !err.message.includes('private-value'));
    await assert.rejects(submit(), err => err.status === 400 && err.rejected && !err.message.includes('private-value'));
    await assert.rejects(submit(), err => err.modelApiFailure && !err.message.includes('private-value'));
    const failed = await engine.query(binding, 'job');
    assert.equal(failed.status, 'failed');
    assert.ok(!failed.video_url);
    assert.doesNotMatch(JSON.stringify(failed), /private-value|result\.mp4/);
    assert.equal(replies.length, 0);
});

test('a wrong grant cannot start a local reference read, and changing the model cannot redirect a pending reply', async t => {
    const api = await standalone(t);
    const binding = selection(api.protocolCatalog, 'openai', 'gpt-image-1');
    const controller = new AbortController();
    let reads = 0;
    const engine = api.createMediaClient({
        readImage: async () => {
            reads++;
            controller.abort();
            return new Blob(['ref'], { type: 'image/png' });
        },
        transport: api.createMockTransport(() => assert.fail('unauthorized send'))
    });
    const options = { ...binding, prompt: '改为水彩', inputs: { image: frame } };
    const grants = binding.provider.modelAccess.targets;
    binding.provider.modelAccess.targets = grants.filter(target => target.endpointId !== 'edit');
    await assert.rejects(engine.submit(engine.planImage(options)), /授权/);
    assert.equal(reads, 0);
    binding.provider.modelAccess.targets = grants;
    await assert.rejects(engine.submit(engine.planImage(options), { signal: controller.signal }), { name: 'AbortError' });
    assert.equal(reads, 1);
    const active = api.createMediaClient({ transport: api.createMockTransport(() => {
        binding.model.protocolId = 'google';
        binding.model.protocol = 'google';
        return reply({ data: [{ b64_json: 'AA==' }] });
    }) });
    const result = await active.submit(active.planImage({ ...binding, prompt: '湖面' }));
    assert.deepEqual(result, { dataUrl: frame });
});
