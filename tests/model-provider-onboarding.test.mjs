import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createHttpBridge, protocolCatalog, publicRejection } from '../js/features/model-api/index.js';
import { buildOpenAiVideoRequest, extractImageResult, resolveProviderUrl } from '../js/features/execution/provider-request-utils.js';
import { requestMedia } from '../js/features/execution/provider-access.js';
import { videoParameters } from '../js/features/execution/media-input-plan.js';
import { createImageRequestPlan } from '../js/features/execution/image-request-plan.js';
import { buildOpenAiImageEditFormData } from '../js/features/execution/openai-image-edit-form.js';
import { readImageGenerationSettings } from '../js/nodes/image-generation-settings.js';
import { previewCutover, commitCutover } from '../js/features/settings/model-cutover.js';
import { createChatRequestPlan, requestChatCompletion } from '../js/features/execution/chat-request-plan.js';
import { createPromptAgentModelReply } from '../js/features/prompt-agent/prompt-agent-model.js';
import { startCainflowServer } from './helpers/browser-theme-fixture.mjs';
import { startRelay, alias, prompt, answer, route } from './fixtures/model-api/relay.mjs';
import * as seedream from './fixtures/model-api/openlux-seedream.mjs';

async function runSaved(base, token, node = { id: 'chat', type: 'TextChat', apiConfigId: 'text-relay', providerId: 'relay', prompt }, references = []) {
    async function call(method, args) {
        const response = await fetch(base + '/api/canvas-mcp/call', {
            method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
            body: JSON.stringify({ method, args })
        });
        const payload = await response.json();
        assert.equal(response.status, 200, method + ' ' + JSON.stringify(payload));
        return payload.result;
    }
    // TextChat bindings belong to the saved desktop document, outside MCP's edit_canvas projection.
    const workflowId = crypto.randomUUID();
    const connections = references.map((_, order) => ({ id: 'wire' + order, order, type: 'image',
        from: { nodeId: 'source' + order, port: 'image' }, to: { nodeId: node.id, port: 'referenceImages' } }));
    const document = { workflowId, mediaOwnershipRevision: 1, connections, nodes: [
        { ...node, x: 0, y: 0 },
        ...references.map((imageUrl, i) => ({ id: 'source' + i, type: 'ImageImport', importMode: 'url', imageUrl, x: -400, y: i * 300 }))
    ] };
    const saved = await fetch(base + '/api/workflows/' + workflowId, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(document)
    });
    assert.ok(saved.ok);
    const { revision } = await call('read_canvas', { workflowId });
    const { runId } = await call('run_workflow', { workflowId, revision });
    const deadline = performance.now() + 20000;
    while (performance.now() < deadline) {
        const run = await call('get_workflow_run', { workflowId, runId });
        if (run.status !== 'running') return run;
        await delay(80);
    }
    assert.fail(`Saved ${node.type} task on ${node.providerId} was still running after 20 seconds`);
}

function enableSavedCanvas(t) {
    const token = crypto.randomUUID();
    const priorToken = process.env.CAINFLOW_MCP_TOKEN;
    process.env.CAINFLOW_MCP_TOKEN = token;
    t.after(() => {
        if (priorToken === undefined) delete process.env.CAINFLOW_MCP_TOKEN;
        else process.env.CAINFLOW_MCP_TOKEN = priorToken;
    });
    return token;
}

test('adding a compatible relay through settings routes desktop, Agent and saved MCP after restart', {
    skip: process.platform !== 'win32' && 'requires Windows credential protection', timeout: 60000
}, async t => {
    const { calls, origin, session } = await startRelay(t);
    const token = enableSavedCanvas(t);
    const app = await startCainflowServer();
    t.after(() => app.stop());
    const fetchRef = (path, init) => {
        assert.equal(path, '/api/model/bridge');
        return fetch(app.baseUrl + path, { ...init, headers: { ...init.headers, Origin: app.baseUrl } });
    };
    const bridge = createHttpBridge(fetchRef);
    const sessionUrl = app.baseUrl + '/api/storage/documents/session';
    let state = session;
    Object.assign(state.models[0], { providerId: 'prior', providerModelId: 'local-prior', protocolId: 'openai-chat' });
    async function save() {
        const response = await fetch(sessionUrl, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ value: state }) });
        return response.ok;
    }
    const listUrl = provider => new URL('/v1/models', provider.endpoint).href;
    assert.deepEqual(await commitCutover(state, previewCutover(state, listUrl), bridge, save), []);
    const original = structuredClone(state.models[0].modelApi.bindings.prior);

    state.providers.push({ id: 'relay', name: 'Blue', type: 'openai', endpoint: origin + route, autoComplete: false });
    state.models.push({ ...state.models[0], id: 'text-relay', providerId: 'relay', providerIds: ['relay'],
        providerModelId: 'local-relay' });
    const preview = previewCutover(state, listUrl, 'relay');
    assert.deepEqual(preview.batches.map(b => b.providerId), ['relay']);
    assert.deepEqual(await commitCutover(state, preview, bridge, save, 'fixture-relay'), []);
    await app.restart();
    state = (await (await fetch(sessionUrl)).json()).value;
    assert.doesNotMatch(JSON.stringify(state), /fixture-prior|fixture-relay/);
    const [prior, model] = state.models, provider = state.providers[1];
    assert.deepEqual(prior.modelApi.bindings.prior, original);
    assert.equal(model.modelApi.bindings.prior, undefined);
    const binding = model.modelApi.bindings.relay;
    const planFor = selected => createChatRequestPlan({ model: selected === provider ? model : prior,
        provider: selected, messages: [{ role: 'user', content: prompt }] });
    const agent = () => createPromptAgentModelReply({ model, providers: state.providers, providerId: provider.id,
        message: prompt, searchSettings: { mode: 'off' }, fetchRef });
    for (const delivery of ['complete', 'stream']) {
        binding.delivery = delivery;
        assert.ok(await save());
        const plan = planFor(provider);
        assert.equal(plan.url, origin + route);
        assert.equal(plan.protocol, 'openai-chat');
        assert.equal(plan.requestBody.model, alias);
        assert.equal(plan.requestBody.stream, delivery === 'stream');
        const before = delivery === 'complete' ? 0 : 3;
        assert.equal(calls.length, before, 'preview makes no upstream requests');
        const desktop = await requestChatCompletion(plan, { fetchRef });
        assert.equal(calls.length, before + 1);
        assert.equal(desktop.text, answer);
        assert.equal(desktop.usage.totalTokens, 7);
        assert.equal((await agent()).message, answer);
        assert.equal(calls.length, before + 2);
        const run = await runSaved(app.baseUrl, token);
        assert.equal(calls.length, before + 3);
        assert.equal(run.status, 'completed', JSON.stringify(run.nodeResults));
        assert.deepEqual(run.nodeResults[0].texts, [answer]);
        assert.equal(run.nodeResults[0].modelUsage[0].totalTokens, 7);
        const [textCall, agentCall, savedCall] = calls.slice(-3);
        assert.deepEqual(textCall.body, plan.preview.requestBody);
        assert.deepEqual(savedCall.body, textCall.body);
        assert.equal(agentCall.body.model, alias);
        assert.equal(agentCall.body.stream, plan.requestBody.stream);
    }
    assert.equal(calls.length, 6);
    assert.ok(calls.every(call => call.path === route && call.authorized));

    // Both sites expose the exact same upstream alias. Only the stable selection decides the destination.
    const models = state.models.map(row => ({ ...row, name: 'Displayed alias' }));
    const selection = { providerId: 'relay', providerModelId: 'local-relay', taskType: 'chat' };
    const options = { selection, models, providers: state.providers, messages: [{ role: 'user', content: prompt }] };
    const scoped = createChatRequestPlan(options);
    assert.equal(scoped.preview.model, 'Displayed alias');
    assert.equal(scoped.requestBody.model, alias);
    assert.equal(scoped.url, origin + route);
    assert.equal(calls.length, 6);
    for (const patch of [{ providerId: 'prior' }, { taskType: 'image' }, { providerModelId: '' }]) {
        assert.throws(() => createChatRequestPlan({ ...options, selection: { ...selection, ...patch } }), /选择/);
    }
    assert.throws(() => createChatRequestPlan({ ...options, models: [...models, models[1]] }), /选择/);
    const stale = createChatRequestPlan(options);
    provider.connectionVersion = 2;
    await assert.rejects(requestChatCompletion(stale, { fetchRef }), /变化/);
    delete provider.connectionVersion;
    assert.equal((await requestChatCompletion(scoped, { fetchRef })).text, answer);
    assert.equal(calls.length, 7);
    assert.ok(calls.at(-1).authorized && calls.at(-1).path === route);

    // Even an already previewed request must respect a later revocation at the gateway.
    const pending = planFor(provider);
    const target = binding.authorization.targets[0];
    const revoked = await bridge({ action: 'revoke', data: { deploymentId: binding.deploymentId,
        endpointId: target.id, expected: target.version } });
    assert.equal(revoked.result.authorized, false);
    await assert.rejects(requestChatCompletion(pending, { fetchRef }), { code: 'revoked' });
    await assert.rejects(agent(), { code: 'revoked' });
    const blocked = await runSaved(app.baseUrl, token);
    assert.equal(blocked.status, 'failed');
    assert.equal(blocked.nodeResults[0].succeeded, false);
    assert.equal(blocked.nodeResults[0].texts, undefined);
    assert.equal(calls.length, 7);
    assert.equal((await requestChatCompletion(planFor(state.providers[0]), { fetchRef })).text, answer);
    assert.equal(calls.length, 8);
    assert.equal(calls.at(-1).path, '/v1/chat/completions');
    assert.ok(calls.at(-1).authorized);
});
async function prepareImageGateway(t, modelId, imagePrompt, settings) {
    const { calls, origin } = await startRelay(t);
    const app = await startCainflowServer();
    t.after(() => app.stop());
    const fetchRef = (path, init) => {
        assert.equal(path, '/api/model/bridge');
        return fetch(app.baseUrl + path, { ...init, headers: { ...init.headers, Origin: app.baseUrl } });
    };
    const model = { id: 'row', name: '测试生图', modelId, taskType: 'image', providerId: 'relay',
        providerIds: ['relay'], providerModelId: 'local', protocol: 'openai', protocolId: 'openai' };
    const session = { providers: [{ id: 'relay', type: 'openai', endpoint: origin, name: 'Fixture' }], models: [model] };
    const save = async () => (await fetch(app.baseUrl + '/api/storage/documents/session', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ value: session })
    })).ok;
    const plan = previewCutover(session, site => site.endpoint + '/v1/models', 'relay');
    await commitCutover(session, plan, createHttpBridge(fetchRef), save, 'fixture-relay', { guided: true, atomic: true });
    const [provider] = session.providers;
    const send = async (inputs, overrides = {}) => {
        const options = { model: session.models[0], provider, prompt: imagePrompt, inputs, settings: structuredClone({ ...settings, ...overrides }) };
        const request = createImageRequestPlan(options);
        const body = request.edit ? await buildOpenAiImageEditFormData(request.buildBody(), inputs, modelId,
            async () => new Blob([png], { type: 'image/png' })) : JSON.stringify(request.buildBody());
        const response = await requestMedia(fetchRef, provider, request.url, 'create', {
            selectedProtocol: options.model.protocolId, method: 'POST', body });
        assert.equal(response.status, 200);
        await response.json();
        return request.preview();
    };
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
    return { calls, send, png };
}

test('the provider gateway delivers the image JSON and edit form exactly as configured', {
    skip: process.platform !== 'win32', timeout: 45000
}, async t => {
    const { calls, send, png } = await prepareImageGateway(t, alias, prompt, {
        resolution: '2K', aspect: '16:9', quality: 'xhigh', moderation: 'low', background: 'opaque',
        protocolParams: { output_format: 'webp', output_compression: 80 }
    });
    const expected = { model: alias, prompt, n: 1, size: '2048x1152', quality: 'xhigh', moderation: 'low',
        background: 'opaque', output_format: 'webp', output_compression: 80 };
    const preview = await send({});
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].path, '/v1/images/generations');
    assert.match(calls[0].contentType, /^application\/json\b/i);
    assert.deepEqual(calls[0].body, preview.requestBody);
    assert.deepEqual(calls[0].body, expected);
    await send({ image: ['data:image/png;base64,' + png.toString('base64')] });
    assert.equal(calls.length, 2);
    assert.equal(calls[1].method, 'POST');
    assert.equal(calls[1].path, '/v1/images/edits');
    assert.match(calls[1].contentType, /^multipart\/form-data;\s*boundary=/i);
    const form = Object.fromEntries(Object.entries(expected).map(([name, value]) => [name, [String(value)]]));
    assert.deepEqual(calls[1].body, { ...form, image: [{ type: 'image/png', bytes: png.toString('base64') }] });
    const ref = 'data:image/png;base64,' + png.toString('base64');
    await send({ image: [ref, ref], mask: ref });
    const file = { type: 'image/png', bytes: png.toString('base64') };
    assert.equal(calls[2].path, '/v1/images/edits');
    assert.deepEqual(calls[2].body, { ...form, 'image[]': [file, file], mask: [file] });
    assert.ok(calls.every(c => c.authorized && c.site === 'relay'));
    assert.equal(calls.length, 3);
    await assert.rejects(send({ params: { output_compression: 110 } }), /output_compression/);
    await assert.rejects(send({ image: Array(17).fill(ref) }), /16/);
    await assert.rejects(send({ params: { output_format: 'jpeg', background: 'transparent' } }), /透明背景/);
    assert.equal(calls.length, 3);
});

test('published OpenAI Images keeps its wire format for the OpenLux Seedream 5.0 Pro model ID', {
    skip: process.platform !== 'win32', timeout: 45000
}, async t => {
    const { calls, send, png } = await prepareImageGateway(t, seedream.modelId, seedream.prompt,
        { resolution: '2K', aspect: '1:1', quality: 'high' });
    for (const sample of seedream.requests) {
        const images = sample.image ? [sample.image].flat() : [];
        await send({ image: images }, { protocolParams: { response_format: sample.response_format } });
        const { method, path, authorized, contentType, body } = calls.at(-1);
        assert.equal(authorized, true);
        assert.equal(method, 'POST');
        assert.notEqual(path, seedream.path);
        const fields = { model: sample.model, prompt: sample.prompt, n: sample.n, size: sample.size, quality: 'high' };
        if (!images.length) {
            assert.equal(path, '/v1/images/generations');
            assert.match(contentType, /^application\/json\b/i);
            assert.deepEqual(body, fields);
        } else {
            assert.equal(path, '/v1/images/edits');
            assert.match(contentType, /^multipart\/form-data;/i);
            const form = Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, [String(value)]]));
            form[images.length === 1 ? 'image' : 'image[]'] = images.map(() => ({ type: 'image/png', bytes: png.toString('base64') }));
            assert.deepEqual(body, form);
        }
    }
    assert.equal(calls.length, seedream.requests.length);
    await send({}, { quality: 'standard', protocolParams: { response_format: 'b64_json' } });
    assert.equal(calls.length, 4);
    assert.deepEqual(calls[3].body, { ...seedream.requests[0], quality: 'standard', response_format: 'b64_json' });
});

test('OpenLux URL JSON is opt-in per site and preserves references through the gateway and saved canvas', {
    skip: process.platform !== 'win32', timeout: 120000
}, async t => {
    const { calls, origin, originalOrigin } = await startRelay(t);
    const token = enableSavedCanvas(t);
    const app = await startCainflowServer();
    t.after(() => app.stop());
    const fetchRef = (path, init) => fetch(app.baseUrl + path, { ...init, headers: { ...init.headers, Origin: app.baseUrl } });
    const session = app.baseUrl + '/api/storage/documents/session';
    const state = { providers: [], models: [] };
    const save = async () => (await fetch(session, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value: state }) })).ok;
    for (const [id, endpoint] of [['prior', originalOrigin], ['relay', origin]]) {
        state.providers.push({ id, endpoint, name: id, type: 'openai' });
        state.models.push({ id: id + 'image', modelId: seedream.modelId, name: id, taskType: 'image',
            providerIds: [id], providerId: id, providerModelId: 'local-' + id, protocol: 'openai',
            protocolId: id === 'prior' ? 'openai' : 'openlux-seedream-pro' });
        await commitCutover(state, previewCutover(state, p => p.endpoint + '/v1/models', id), createHttpBridge(fetchRef),
            save, 'fixture-' + id, { guided: true, atomic: true });
    }
    await app.restart();
    const { models, providers } = (await (await fetch(session)).json()).value;
    assert.deepEqual(models.map(m => m.protocolId), ['openai', 'openlux-seedream-pro']);
    const make = (image, response_format, index = 1, extra = {}) => createImageRequestPlan({
        model: models[index], provider: providers[index], prompt: seedream.prompt, inputs: { image, ...extra },
        settings: { resolution: '2K', aspect: '1:1', protocolParams: { response_format } }
    });
    const send = (plan, index = 1, signal) => requestMedia(fetchRef, providers[index], plan.url, 'create', {
        selectedProtocol: models[index].protocolId, body: JSON.stringify(plan.buildBody()), signal });
    await (await send(make([], 'url', 0), 0)).json();
    assert.equal(calls[0].path, '/v1/images/generations');
    assert.equal(calls[0].site, 'prior');
    for (const sample of seedream.requests) {
        const plan = make(sample.image, sample.response_format);
        assert.equal(plan.edit, false);
        assert.deepEqual(plan.preview().requestBody, sample);
        const result = extractImageResult(providers[1], await (await send(plan)).json(), models[1]);
        if (sample.response_format === 'url') assert.equal(result.url, 'https://assets.invalid/result.png');
        else assert.match(result.dataUrl, /;base64,ZmFrZQ==$/);
        assert.deepEqual(calls.at(-1).body, sample);
    }
    for (const invalid of ['data:image/png;base64,AA==', '/api/files/test', 'https://user:password@example.test/']) {
        assert.throws(() => make(invalid), /参考图链接/);
    }
    assert.throws(() => make([], 'url', 1, { mask: 'data:image/png;base64,AA==' }), /遮罩/);
    assert.throws(() => make([], 'bad'), /返回格式/);
    assert.throws(() => make(Array(11).fill(seedream.requests[1].image)), /10 张/);
    const custom = make([], 'url', 1, { params: { model: 'wrong', image: 'local', quality: 'high', n: 99 } });
    assert.deepEqual(custom.buildBody(), seedream.requests[0]);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(send(make([], 'url'), 1, controller.signal), { name: 'AbortError' });
    assert.equal(calls.length, 4);
    const node = { id: 'g', type: 'ImageGenerate', apiConfigId: 'relayimage', providerId: 'relay',
        prompt: seedream.prompt, resolution: '2K', aspect: '1:1', protocolParams: { response_format: 'b64_json' } };
    for (const sample of seedream.requests) {
        const completed = await runSaved(app.baseUrl, token, node, sample.image ? [sample.image].flat() : []);
        assert.equal(completed.status, 'completed', JSON.stringify(completed));
        assert.equal(completed.historySaved, 1);
        assert.deepEqual(calls.at(-1).body, { ...sample, response_format: 'b64_json' });
    }
    const rejected = await runSaved(app.baseUrl, token, { ...node, prompt: 'reject' });
    assert.equal(rejected.status, 'failed');
    assert.equal(calls.length, 8);
    assert.ok(calls.slice(1).every(c => c.authorized && c.site === 'relay' && c.path === seedream.path &&
        c.method === 'POST' && c.contentType.startsWith('application/json')));
});

test('same model on two origins keeps video refusals, polls and image submissions separate across restart', {
    skip: process.platform !== 'win32', timeout: 120000
}, async t => {
    const { calls, origin, originalOrigin } = await startRelay(t);
    const token = enableSavedCanvas(t);
    const app = await startCainflowServer();
    t.after(() => app.stop());
    const fetchRef = (path, init) => fetch(app.baseUrl + path, { ...init, headers: { ...init.headers, Origin: app.baseUrl } });
    let state = { providers: [], models: [] };
    const session = app.baseUrl + '/api/storage/documents/session';
    const save = async () => (await fetch(session, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value: state }) })).ok;
    for (const [id, endpoint] of [['prior', originalOrigin], ['relay', origin]]) {
        state.providers.push({ id, name: id, endpoint, type: 'openai', connectionVersion: 1 });
        if (id === 'prior') state.models.push({ id: 'priorchat', modelId: alias, name: 'Cedar', taskType: 'chat',
            protocol: 'openai', protocolId: 'openai-chat', providerModelId: 'local-prior', providerIds: [id], providerId: id });
        for (const [taskType, protocol] of [['image','openai'], ['video','veo-openai']]) {
            state.models.push({ id: id + taskType, modelId: alias, name: 'Cedar', taskType, protocol, protocolId: protocol,
                providerModelId: 'local-' + id, providerIds: [id], providerId: id });
        }
        const plan = previewCutover(state, p => p.endpoint + '/v1/models', id);
        await commitCutover(state, plan, createHttpBridge(fetchRef), save, 'fixture-' + id, { guided: true, atomic: true });
    }
    await app.restart();
    state = (await (await fetch(session)).json()).value;
    assert.equal(calls.length, 0);
    for (const provider of state.providers) {
        const model = state.models.find(m => m.id === provider.id + 'video');
        const settings = { protocolParams: { duration: '10s' } };
        const create = () => requestMedia(fetchRef, provider, resolveProviderUrl(provider, model, 'video'), 'create', {
            body: JSON.stringify(buildOpenAiVideoRequest({ modelCfg: model, prompt, aspectRatio: '16:9',
                ...videoParameters({ provider, model, settings, prompt }) })) });
        if (provider.id === 'prior') {
            const refused = await create();
            assert.equal(refused.status, 400);
            assert.equal(publicRejection(await refused.json()), 'duration 10s unavailable: [已隐藏]');
            assert.deepEqual(protocolCatalog.get(model.protocolId).parameters.seconds, [5, 10]);
            assert.equal(settings.protocolParams.duration, '10s');
            assert.equal(calls.length, 1);
            settings.protocolParams.duration = '5s';
        }
        const { id } = await (await create()).json();
        assert.equal(id, provider.id + '-task');
        const poll = resolveProviderUrl(provider, model, 'video', { action: 'query', videoId: id });
        assert.equal((await (await requestMedia(fetchRef, provider, poll, 'poll', {})).json()).status, 'completed');
        const image = state.models.find(m => m.id === provider.id + 'image');
        const imageSettings = readImageGenerationSettings({ data: { quality: 'high' } });
        const plan = createImageRequestPlan({ provider, model: image, inputs: {}, settings: imageSettings, prompt });
        assert.deepEqual(plan.preview().requestBody, plan.buildBody());
        const result = await requestMedia(fetchRef, provider, plan.url, 'create', { body: JSON.stringify(plan.buildBody()) });
        assert.equal((await result.json()).data.length, 1);
    }
    assert.deepEqual(calls.map(c => [c.site, c.body.duration || c.body.quality || c.path]), [
        ['prior','10s'], ['prior','5s'], ['prior','/v1/videos/prior-task'], ['prior','high'],
        ['relay','10s'], ['relay','/v1/videos/relay-task'], ['relay','high']
    ]);
    assert.ok(calls.every(c => c.authorized && (c.method === 'GET' || c.body.model === alias)));

    const baseline = calls.slice();
    calls.length = 0;
    const receipts = async () => (await (await fetch(session)).json()).value.models.filter(model => model.lastSuccess)
        .map(model => {
            const { time, ...success } = model.lastSuccess;
            assert.ok(time > 0);
            assert.deepEqual(success, { connection: 1, version: protocolCatalog.get(model.protocolId).version,
                protocolId: model.protocolId });
            return model.id;
        }).sort();
    const delivered = [];
    for (const provider of state.providers) {
        const site = provider.id;
        const video = { id: 'v', type: 'VideoGenerate', apiConfigId: site + 'video', providerId: site, prompt };
        const image = { id: 'i', type: 'ImageGenerate', apiConfigId: site + 'image', providerId: site, prompt, quality: 'high' };
        const run = node => runSaved(app.baseUrl, token, node);
        const prior = site === 'prior';
        const start = calls.length;
        for (const invalid of [{ ...image, providerId: '' }, { ...video, providerId: 'deleted' },
            { ...image, providerId: prior ? 'relay' : 'prior' }, { ...image, quality: 'invalid-quality' },
            { ...video, protocolParams: { duration: '15s' } }]) {
            assert.equal((await run(invalid)).status, 'failed');
            assert.equal(calls.length, start);
        }
        if (prior) {
            const refusal = await run({ ...video, protocolParams: { duration: '10s' } });
            assert.equal(refusal.status, 'failed');
            assert.equal(refusal.nodeResults[0].errorCode, 'node_provider_request_failed');
            assert.doesNotMatch(JSON.stringify(refusal), /fixture-|token=demo|Authorization/);
            assert.deepEqual(calls.slice(start), [baseline[0]]);
        }
        assert.deepEqual(await receipts(), delivered);
        const completed = await run({ ...video, protocolParams: { duration: prior ? '5s' : '10s' } });
        assert.equal(completed.status, 'completed', JSON.stringify(completed));
        assert.equal(completed.historySaved, 1);
        assert.equal(completed.nodeResults[0].mediaAssetKeys.length, 1);
        delivered.push(site + 'video');
        assert.deepEqual(await receipts(), delivered.sort());
        const generated = await run({ ...image, generationCount: 2 });
        assert.equal(generated.status, 'completed', JSON.stringify(generated));
        assert.equal(generated.nodeResults[0].imageCount, 2);
        assert.equal(generated.historySaved, 2);
        delivered.push(site + 'image');
        assert.deepEqual(await receipts(), delivered.sort());
        const [creation, poll, submission] = baseline.slice(prior ? 1 : 4);
        assert.deepEqual(calls.slice(start + Number(prior)), [creation, poll,
            { ...poll, path: poll.path + '/content' }, submission, submission]);
        assert.doesNotMatch(JSON.stringify([completed, generated]), /fixture-|ZmFrZQ==|Authorization|cf-local-ref|modelDelivery/);
    }
    const chat = { id: 'c', type: 'TextChat', apiConfigId: 'priorchat', providerId: 'prior', prompt };
    const count = calls.length;
    await runSaved(app.baseUrl, token, { ...chat, fixed: true, isSucceeded: true, lastText: 'cached' });
    assert.equal(calls.length, count);
    assert.deepEqual(await receipts(), delivered);
    const reply = await runSaved(app.baseUrl, token, chat);
    assert.deepEqual(reply.nodeResults[0].texts, [answer]);
    delivered.push('priorchat');
    assert.deepEqual(await receipts(), delivered.sort());
    assert.ok(await save(), 'desktop saves stale settings after background delivery');
    assert.deepEqual(await receipts(), delivered);
});
