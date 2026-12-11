import assert from 'node:assert/strict';
import test from 'node:test';

import {
    compileVideoProtocol,
    importVideoProtocolConfiguration,
    migrateProtocolConfiguration,
    redactProtocolPreview,
    validateVideoProtocolConfiguration
} from '../js/features/execution/protocols/video-protocol-compiler.js';
import { registerProtocol } from '../js/features/execution/protocols/index.js';
import { requireModelCompatibilityFormat } from '../js/features/execution/model-compatibility-format.js';
import { RelayVideoProtocol } from '../js/features/execution/protocols/api6789-video.js';
import { Api6789SeedanceProtocol } from '../js/features/execution/protocols/api6789-seedance.js';
import { ArkVideoProtocol } from '../js/features/execution/protocols/ark-video.js';
import { getProjectedInputConnectionPolicy, resolveGenerationInputProjection } from '../js/nodes/generation-input-projection.js';
import { buildMultipartFormData } from '../js/features/execution/protocols/multipart-transport-adapter.js';
import { createProxyHeadersGetter } from '../js/services/api-client.js';

const protocol = {
    id: 'async-video-api',
    label: 'Relay video',
    schemaVersion: 1,
    taskTypes: ['video'],
    authentication: { location: 'header', field: 'Authorization', template: 'Bearer {apikey}' },
    variants: {
        'model-a': {
            requestEncoding: 'json',
            createPath: '/v1/videos',
            queryPath: '/v1/videos/{{taskId}}',
            parameters: {
                prompt: { requestField: 'prompt', required: true },
                seconds: { requestField: 'seconds', type: 'number', min: 3, max: 15 }
            },
            asyncTask: {
                taskIdPath: 'id',
                statusPath: 'status',
                completedStatuses: ['completed'],
                resultPath: 'video_url'
            }
        }
    }
};

test('compiles an exact video variant into JSON creation and query plans', () => {
    const plan = compileVideoProtocol({
        protocol,
        endpoint: 'https://relay.example/',
        modelId: 'model-a',
        parameters: { prompt: 'A quiet lake', seconds: 5 },
        apiKey: 'secret'
    });

    assert.equal(plan.create.url, 'https://relay.example/v1/videos');
    assert.deepEqual(plan.create.body, { model: 'model-a', prompt: 'A quiet lake', seconds: 5 });
    assert.deepEqual(plan.create.headers, { Authorization: 'Bearer secret', 'Content-Type': 'application/json' });
    assert.equal(plan.queryUrl('task-42'), 'https://relay.example/v1/videos/task-42');
    assert.deepEqual(plan.asyncTask.completedStatuses, ['completed']);
});

test('compiles a direct Ark video task for model and endpoint IDs without a declared variant', () => {
    const projection = resolveGenerationInputProjection({ protocol: ArkVideoProtocol, modelId: 'ep-custom-model', taskType: 'video' });
    assert.deepEqual(getProjectedInputConnectionPolicy(projection, 'referenceImages'), { supported: true, multiple: true, maxCount: 30 });
    const resolution = ArkVideoProtocol.parameters.resolution.options.find(option => option.label === '4K');
    for (const modelId of ['doubao-seedance-2-5-260628', 'ep-custom-model', 'unknown.Video.Model/V3']) {
        const plan = compileVideoProtocol({
            protocol: ArkVideoProtocol,
            endpoint: 'https://ark.cn-beijing.volces.com/api/v3/chat/completions',
            modelId,
            parameters: { prompt: 'A quiet lake', duration: '-1', resolution: resolution.value, generate_audio: 'false', referenceVideoUrls: 'https://example.test/motion.mp4\nasset://video' },
            inputs: { referenceImages: ['https://example.test/scene.png'],
                params: { content: [{ type: 'audio_url', audio_url: { url: 'asset://audio' }, role: 'reference_audio' }], service_tier: 'default' } },
            apiKey: 'secret'
        });
        assert.equal(plan.create.url, 'https://ark.cn-beijing.volces.com/api/v3/contents/generations/tasks');
        assert.deepEqual(plan.create.body, {
            model: modelId, duration: -1, resolution: '4k', generate_audio: false, service_tier: 'default',
            content: [
                { type: 'text', text: 'A quiet lake' },
                { type: 'image_url', image_url: { url: 'https://example.test/scene.png' }, role: 'reference_image' },
                { type: 'video_url', video_url: { url: 'https://example.test/motion.mp4' }, role: 'reference_video' },
                { type: 'video_url', video_url: { url: 'asset://video' }, role: 'reference_video' },
                { type: 'audio_url', audio_url: { url: 'asset://audio' }, role: 'reference_audio' }
            ]
        });
        assert.deepEqual(plan.create.headers, { Authorization: 'Bearer secret', 'Content-Type': 'application/json' });
        assert.equal(plan.queryUrl('task/42'), 'https://ark.cn-beijing.volces.com/api/v3/contents/generations/tasks/task%2F42');
        assert.equal(plan.parseResultUrl({ status: 'succeeded', content: { video_url: 'https://example.test/output.mov' } }), 'https://example.test/output.mov');
        assert.deepEqual(plan.asyncTask.failedStatuses, ['failed', 'cancelled', 'expired']);
    }
});

test('direct Ark video accepts frame inputs alone and keeps the task query usable for recovery', () => {
    const base = { protocol: ArkVideoProtocol, endpoint: 'https://ark.cn-beijing.volces.com', modelId: 'ep-example' };
    assert.equal(validateVideoProtocolConfiguration(ArkVideoProtocol), true);
    const plan = compileVideoProtocol({ ...base, inputs: { image_1: 'data:image/png;base64,aGVsbG8=' } });
    assert.deepEqual(plan.create.body, { model: 'ep-example', content: [
        { type: 'image_url', image_url: { url: 'data:image/png;base64,aGVsbG8=' }, role: 'first_frame' }
    ] });
    const recovery = compileVideoProtocol({ ...base, queryOnly: true });
    assert.match(recovery.queryUrl('task-a'), /\/api\/v3\/contents\/generations\/tasks\/task-a$/);
    assert.throws(() => compileVideoProtocol(base), /提示词或.*素材/);
});

test('rejects unmatched variants and invalid parameter values before requests are created', () => {
    assert.throws(
        () => compileVideoProtocol({ protocol, endpoint: 'https://relay.example', modelId: 'model-b' }),
        /未配置模型 “model-b” 的变体/
    );
    assert.throws(
        () => compileVideoProtocol({
            protocol,
            endpoint: 'https://relay.example',
            modelId: 'model-a',
            parameters: { prompt: 'A quiet lake', seconds: 16 }
        }),
        /seconds.*15/
    );
});

test('migrates legacy configurations and protects configurations from a future schema', () => {
    const migrated = migrateProtocolConfiguration({ id: 'legacy', taskTypes: ['video'] });
    assert.equal(migrated.schemaVersion, 1);
    assert.equal(migrated.readOnly, false);

    const future = migrateProtocolConfiguration({ id: 'future', schemaVersion: 2 });
    assert.equal(future.readOnly, true);
    assert.equal(future.executionBlockedReason, '此协议由更新版本的 CainFlow 创建，当前版本只能只读保留。');
});

test('redacts API keys from protocol previews', () => {
    const preview = redactProtocolPreview({
        headers: { Authorization: 'Bearer secret', 'X-API-Key': 'another-secret' },
        body: { prompt: 'safe' }
    });
    assert.deepEqual(preview.headers, { Authorization: '<REDACTED>', 'X-API-Key': '<REDACTED>' });
    assert.deepEqual(preview.body, { prompt: 'safe' });
});

test('redacts API keys from query-authenticated preview URLs', () => {
    const preview = redactProtocolPreview({
        url: 'https://relay.example/v1/videos?key=secret',
        query_url_template: 'https://relay.example/v1/videos/task-example?key=secret'
    }, { location: 'query', field: 'key' });
    assert.equal(preview.url, 'https://relay.example/v1/videos?key=%3CREDACTED%3E');
    assert.equal(preview.query_url_template, 'https://relay.example/v1/videos/task-example?key=%3CREDACTED%3E');
});

test('redacts variant-owned custom authentication headers and query fields', () => {
    const customHeader = redactProtocolPreview({ headers: { 'X-Token': 'secret' } }, {
        location: 'header', field: 'X-Token'
    });
    assert.equal(customHeader.headers['X-Token'], '<REDACTED>');
    assert.equal(redactProtocolPreview({ headers: { 'X-Token': 'secret' } }, { field: 'X-Token' }).headers['X-Token'], '<REDACTED>');
    const variantProtocol = {
        ...protocol,
        variants: {
            'model-a': {
                ...protocol.variants['model-a'],
                authentication: { location: 'query', field: 'token', template: '{apikey}' }
            }
        }
    };
    const plan = compileVideoProtocol({
        protocol: variantProtocol, endpoint: 'https://relay.example', modelId: 'model-a',
        parameters: { prompt: 'lake', seconds: 5 }, apiKey: 'secret'
    });
    assert.equal(plan.authentication.field, 'token');
    assert.doesNotMatch(redactProtocolPreview({ url: plan.create.url }, plan.authentication).url, /secret/);
});

test('redacts secret fields and media values throughout protocol previews', () => {
    const preview = redactProtocolPreview({
        url: 'https://relay.example/v1/videos?signature=secret&safe=1',
        headers: { Cookie: 'session-secret', 'X-Trace': 'safe' },
        body: {
            api_key: 'body-secret',
            prompt: 'safe prompt',
            image: 'data:image/png;base64,very-long-secret-pixels'
        },
        multipartFields: [
            ['prompt', 'safe prompt'],
            ['reference_image', 'data:image/png;base64,very-long-secret-pixels']
        ]
    });
    assert.equal(preview.body.api_key, '<REDACTED>');
    assert.equal(preview.body.prompt, 'safe prompt');
    assert.deepEqual(preview.body.image, { redacted: true, size: 45, summary: 'data URL' });
    assert.deepEqual(preview.multipartFields[1][1], { redacted: true, size: 45, summary: 'data URL' });
    assert.match(preview.url, /signature=%3CREDACTED%3E/);
    assert.equal(preview.headers.Cookie, '<REDACTED>');
});

test('validates and imports complete declarative video protocol configurations offline', () => {
    assert.equal(validateVideoProtocolConfiguration(protocol), true);
    assert.equal(importVideoProtocolConfiguration(JSON.stringify(protocol)).id, 'async-video-api');
    assert.throws(() => importVideoProtocolConfiguration('{bad json'), /JSON/);
    assert.throws(() => validateVideoProtocolConfiguration({ ...protocol, variants: {} }), /至少一个精确模型变体/);
    const future = importVideoProtocolConfiguration(JSON.stringify({
        id: 'future', schemaVersion: 2, taskTypes: ['video'], futureShape: true
    }));
    assert.equal(future.readOnly, true);
    assert.equal(future.futureShape, true);
    assert.throws(() => validateVideoProtocolConfiguration({
        ...protocol,
        authentication: { location: 'cookie', field: 'token', template: '{apikey}' }
    }), /authentication.location/);
    assert.throws(() => validateVideoProtocolConfiguration({
        ...protocol,
        authentication: { location: 'header', field: 'X-Token', template: 'embedded-secret' }
    }), /\{apikey\}/);
    assert.throws(() => validateVideoProtocolConfiguration({
        ...protocol,
        variants: { 'model-a': { ...protocol.variants['model-a'], requestEncoding: 'script' } }
    }), /requestEncoding/);
    assert.throws(() => validateVideoProtocolConfiguration({
        ...protocol,
        variants: { 'model-a': { ...protocol.variants['model-a'], asyncTask: { taskIdPath: 'id' } } }
    }), /asyncTask.*statusPath/);
    assert.throws(() => validateVideoProtocolConfiguration({
        ...protocol,
        variants: { 'model-a': { ...protocol.variants['model-a'], referenceImage: { mode: 'unknown' } } }
    }), /referenceImage.*mode/);
});

test('compiles multipart media fields and query authentication without silently dropping either', () => {
    const multipartPlan = compileVideoProtocol({
        protocol: {
            ...protocol,
            variants: {
                'model-a': {
                    ...protocol.variants['model-a'],
                    requestEncoding: 'multipart',
                    referenceImage: { field: 'images', mode: 'repeat-field' }
                }
            }
        },
        endpoint: 'https://relay.example',
        modelId: 'model-a',
        parameters: { prompt: 'A quiet lake', seconds: 5 },
        inputs: { referenceImages: ['https://example.test/one.png', 'https://example.test/two.png'] }
    });
    assert.equal(multipartPlan.create.encoding, 'multipart');
    assert.deepEqual(multipartPlan.create.fields.slice(-2), [
        ['images', 'https://example.test/one.png'],
        ['images', 'https://example.test/two.png']
    ]);

    const queryAuthPlan = compileVideoProtocol({
        protocol: { ...protocol, authentication: { location: 'query', field: 'key', template: '{apikey}' } },
        endpoint: 'https://relay.example',
        modelId: 'model-a',
        parameters: { prompt: 'A quiet lake', seconds: 5 },
        apiKey: 'secret'
    });
    assert.match(queryAuthPlan.create.url, /key=secret/);
    assert.match(queryAuthPlan.queryUrl('task-42'), /key=secret/);
});

test('multipart adapter parts resolve declared parameter defaults', () => {
    const plan = compileVideoProtocol({
        protocol: {
            id: 'multipart-defaults',
            taskTypes: ['video'],
            variants: {
                'model-a': {
                    transportAdapter: {
                        adapterId: 'multipart',
                        version: 1,
                        parts: [
                            { name: 'prompt', source: 'parameter', path: 'prompt', kind: 'text', required: true }
                        ]
                    },
                    parameters: {
                        prompt: { requestField: 'prompt', required: true, defaultValue: 'from default' }
                    },
                    createPath: '/v1/videos',
                    queryPath: '/v1/videos/{{taskId}}',
                    asyncTask: {
                        taskIdPath: 'id',
                        statusPath: 'status',
                        completedStatuses: ['completed'],
                        resultPath: 'video_url'
                    }
                }
            }
        },
        endpoint: 'https://relay.example',
        modelId: 'model-a'
    });
    assert.deepEqual(plan.create.fields, [['prompt', 'from default']]);
});

test('accepts a registered user-owned protocol as a model compatibility format', () => {
    registerProtocol({ id: 'user-video', label: 'User video', taskTypes: ['video'] });
    assert.equal(requireModelCompatibilityFormat({ name: 'User model', protocol: 'user-video' }), 'user-video');
});

test('compiles the relay MiniMax H3 JSON video request and task lifecycle', () => {
    const plan = compileVideoProtocol({
        protocol: RelayVideoProtocol,
        endpoint: 'https://relay.example',
        modelId: 'minimax-h3',
        parameters: { prompt: '人物自然转身', seconds: 4, size: '1440x1920' },
        inputs: { referenceImages: ['data:image/png;base64,AAAA'] },
        apiKey: 'secret'
    });
    assert.equal(plan.create.encoding, 'json');
    assert.equal(plan.create.url, 'https://relay.example/v1/videos');
    assert.deepEqual(plan.create.body, {
        model: 'minimax-h3', prompt: '人物自然转身', seconds: 4, size: '1440x1920', input_reference: 'data:image/png;base64,AAAA'
    });
    assert.equal(plan.queryUrl('task-1'), 'https://relay.example/v1/videos/task-1');
    assert.equal(plan.parseStatus({ status: 'completed' }), 'completed');
    assert.equal(
        plan.parseResultUrl({ metadata: { url: 'https://example.test/video.mp4' } }),
        'https://example.test/video.mp4'
    );
    assert.throws(() => compileVideoProtocol({
        protocol: RelayVideoProtocol, endpoint: 'https://relay.example', modelId: 'minimax-h3',
        parameters: { prompt: 'x', seconds: 3, size: '1440x1920' }
    }), /seconds.*4/);
    assert.throws(() => compileVideoProtocol({
        protocol: RelayVideoProtocol, endpoint: 'https://relay.example', modelId: 'minimax-h3',
        parameters: { prompt: 'x', seconds: 4, size: '1440x1920' }, inputs: { referenceImages: ['a', 'b'] }
    }), /最多支持 1 张/);
});

test('compiles Kling O3 as JSON without images and multipart with ordered repeated images', () => {
    const base = { protocol: RelayVideoProtocol, endpoint: 'https://relay.example', modelId: 'kling-o3', parameters: { prompt: '人物转身', seconds: 3, size: '960x1280' } };
    const noImagePlan = compileVideoProtocol(base);
    assert.equal(noImagePlan.create.encoding, 'json');
    assert.deepEqual(noImagePlan.create.body, { model: 'kling-o3', prompt: '人物转身', seconds: 3, size: '960x1280' });
    const imagePlan = compileVideoProtocol({ ...base, inputs: { referenceImages: ['https://example.test/a.png', 'data:image/png;base64,AAAA'] } });
    assert.equal(imagePlan.create.encoding, 'multipart');
    assert.deepEqual(imagePlan.create.fields.slice(-2), [
        ['images', 'https://example.test/a.png'],
        ['images', 'data:image/png;base64,AAAA']
    ]);
    assert.throws(() => compileVideoProtocol({ ...base, parameters: { ...base.parameters, seconds: 2 } }), /seconds.*3/);
    assert.throws(() => compileVideoProtocol({
        ...base,
        inputs: { referenceImages: Array.from({ length: 6 }, (_, index) => `https://example.test/${index}.png`) }
    }), /最多支持 5 张/);
});

test('compiles 6789 Seedance variants with JSON image arrays and documented task results', () => {
    const plan = compileVideoProtocol({
        protocol: Api6789SeedanceProtocol,
        endpoint: 'https://6789.example/',
        modelId: 'seedance2.0fast',
        parameters: { prompt: '雨后的城市', duration: '15', ratio: '9:16', resolution: '720p' },
        inputs: { referenceImages: ['https://cdn.example/one.png', 'https://cdn.example/two.webp'] },
        apiKey: 'secret'
    });
    assert.equal(plan.create.url, 'https://6789.example/v1/videos');
    assert.deepEqual(plan.create.headers, { Authorization: 'Bearer secret', 'Content-Type': 'application/json' });
    assert.deepEqual(plan.create.body, {
        model: 'seedance2.0fast', prompt: '雨后的城市', ratio: '9:16', resolution: '720p', duration: 15,
        image_urls: ['https://cdn.example/one.png', 'https://cdn.example/two.webp']
    });
    assert.equal(plan.queryUrl('task-42'), 'https://6789.example/v1/videos/task-42');
    assert.equal(plan.parseStatus({ status: 'succeeded' }), 'succeeded');
    assert.equal(plan.parseResultUrl({ file: 'https://cdn.example/file.mp4', download_url: 'https://cdn.example/download.mp4' }), 'https://cdn.example/file.mp4');
    assert.equal(plan.parseResultUrl({ file: '', download_url: 'https://cdn.example/download.mp4' }), 'https://cdn.example/download.mp4');
    assert.throws(() => compileVideoProtocol({
        protocol: Api6789SeedanceProtocol, endpoint: 'https://6789.example', modelId: 'seedance2.0mini',
        parameters: { prompt: 'x', duration: 15, ratio: '16:9', resolution: '720p' }
    }), /duration.*不支持/);
    assert.throws(() => compileVideoProtocol({
        protocol: Api6789SeedanceProtocol, endpoint: 'https://6789.example', modelId: 'seedance2.5',
        parameters: { prompt: 'x', duration: 30, ratio: '21:9', resolution: '720p' },
        inputs: { referenceImages: Array.from({ length: 31 }, (_, index) => `https://cdn.example/${index}.png`) }
    }), /最多支持 30 张/);
    assert.throws(() => compileVideoProtocol({
        protocol: Api6789SeedanceProtocol, endpoint: 'https://6789.example', modelId: 'seedance2.0',
        parameters: { prompt: 'x', duration: 5, ratio: '16:9', resolution: '720p' },
        inputs: { referenceImages: ['data:image/png;base64,AAAA'] }
    }), /参考图 URL/);
    assert.throws(() => compileVideoProtocol({
        protocol: Api6789SeedanceProtocol, endpoint: 'https://6789.example', modelId: 'seedance2.6',
        parameters: { prompt: 'x' }
    }), /未配置模型/);
});

test('canonicalizes case-insensitive 6789 Seedance model IDs in the request plan', () => {
    const plan = compileVideoProtocol({
        protocol: Api6789SeedanceProtocol,
        endpoint: 'https://6789.example',
        modelId: 'Seedance2.5',
        parameters: { prompt: '海边行走', duration: 30, ratio: '21:9', resolution: '720p' }
    });
    assert.equal(plan.variantId, 'seedance2.5');
    assert.equal(plan.create.body.model, 'seedance2.5');
});

test('resolves a relative 6789 Seedance result file against the provider origin for downstream save nodes', () => {
    const plan = compileVideoProtocol({
        protocol: Api6789SeedanceProtocol,
        endpoint: 'https://6789.example/api',
        modelId: 'Seedance2.5',
        parameters: { prompt: '海边行走', duration: 30, ratio: '21:9', resolution: '720p' }
    });
    assert.equal(
        plan.parseResultUrl({
            status: 'succeeded',
            file: '/v1/videos/upstream-task-id/file?exp=123&sig=signature',
            download_url: ''
        }),
        'https://6789.example/v1/videos/upstream-task-id/file?exp=123&sig=signature'
    );
});

test('rejects inactive image connections before creating a request', () => {
    assert.throws(() => compileVideoProtocol({
        protocol,
        endpoint: 'https://relay.example',
        modelId: 'model-a',
        parameters: { prompt: 'A quiet lake', seconds: 5 },
        inputs: { referenceImages: ['https://example.test/a.png'] }
    }), /不支持参考图输入/);
});

test('multipart transport uploads Base64 reference images as files and keeps remote URLs as strings', async () => {
    const formData = buildMultipartFormData([
        ['images', 'https://example.test/a.png'],
        ['images', 'data:image/png;base64,AAAA']
    ]);
    const images = formData.getAll('images');
    assert.equal(images[0], 'https://example.test/a.png');
    assert.ok(images[1] instanceof Blob);
    assert.equal(images[1].type, 'image/png');
    assert.equal(await images[1].arrayBuffer().then((buffer) => buffer.byteLength), 3);
});

test('multipart video requests leave Content-Type to the browser so it can include a boundary', () => {
    const plan = compileVideoProtocol({
        protocol: RelayVideoProtocol,
        endpoint: 'https://relay.example',
        modelId: 'kling-o3',
        parameters: { prompt: '人物转身', seconds: 3, size: '960x1280' },
        inputs: { referenceImages: ['https://example.test/a.png'] }
    });
    const getProxyHeaders = createProxyHeadersGetter(() => ({ requestTimeoutEnabled: false }));
    const headers = getProxyHeaders(plan.create.url, 'POST', {
        ...plan.create.headers,
        'Content-Type': null
    });
    assert.equal(headers['Content-Type'], undefined);
});
