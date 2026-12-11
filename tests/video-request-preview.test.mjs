import assert from 'node:assert/strict';
import test from 'node:test';

import { createExecutionCoreApi } from '../js/features/execution/execution-core.js';
import { resolveVideoExecutionInputRecord } from '../js/nodes/video-execution-input-record.js';
import { getProtocolSnapshot } from '../js/features/execution/protocols/index.js';
import '../js/features/execution/protocols/api6789-video.js';
import '../js/features/execution/protocols/ark-video.js';
import '../js/features/execution/protocols/veo-unified.js';

function createVideoExecutionApi({ node, elements, onRequestBody, referenceImageCatalog, model = {
    id: 'model-1', name: 'Kling O3', modelId: 'kling-o3',
    protocol: 'async-video-api', providerIds: ['provider-1']
}, endpoint = 'https://relay.example' }) {
    return createExecutionCoreApi({
        state: {
            nodes: new Map([[node.id, node]]),
            connections: [],
            models: [model],
            providers: [{
                id: 'provider-1', name: 'Provider', endpoint, apikey: '<REDACTED>'
            }]
        },
        referenceImageCatalog,
        nodeConfigs: {},
        documentRef: {
            getElementById: (id) => elements.get(id) || null,
            querySelectorAll: () => []
        },
        windowRef: { requestAnimationFrame: (callback) => callback() },
        showToast: () => {},
        addLog: () => {},
        getProxyHeaders: () => ({}),
        classifyProviderError: () => ({}),
        logRequestToPanel: (_title, url, requestBody) => {
            onRequestBody(requestBody, url);
            throw new Error('request captured');
        },
        fitNodeToContent: () => {},
        refreshDependentImageResizePreviews: async () => {},
        getAbortMessage: () => ''
    });
}

test('video request preview shows the exact declared-protocol request body that execution sends', async () => {
    const node = {
        id: 'video-1', type: 'VideoGenerate', enabled: true,
        data: { protocolParams: { seconds: 12, size: '960x1280' } }
    };
    const elements = new Map(Object.entries({
        'video-1-apiconfig': { value: 'model-1' },
        'video-1-provider': { value: 'provider-1' },
        'video-1-prompt': { value: '海浪' },
        'video-1-aspect': { value: '16:9' },
        'video-1-generation-count': { value: '1' }
    }));
    let actualRequestBody = null;
    const api = createVideoExecutionApi({
        node,
        elements,
        onRequestBody: (requestBody) => { actualRequestBody = requestBody; }
    });

    const preview = api.buildNodeRequestPreview(node.id);
    await assert.rejects(
        api.nodeHandlers.VideoGenerate(node, {}, new AbortController().signal, {
            videoExecutionInput: { valid: true, prompt: '海浪', selection: { modelConfigId: 'model-1', providerId: 'provider-1' }, controls: { protocolParams: node.data.protocolParams, aspect: '16:9', generationCount: 1 } }
        }),
        /request captured/
    );

    assert.deepEqual(preview.requestBody, actualRequestBody);
});

test('VEO request preview includes the same declared duration and loop values as execution', async () => {
    const node = {
        id: 'video-1', type: 'VideoGenerate', enabled: true,
        data: {
            protocolParams: {
                aspect_ratio: '9:16', duration: '16s', loop: true,
                enhance_prompt: false, enable_upsample: false
            }
        }
    };
    const elements = new Map(Object.entries({
        'video-1-apiconfig': { value: 'model-1' },
        'video-1-provider': { value: 'provider-1' },
        'video-1-prompt': { value: '海浪' },
        'video-1-aspect': { value: '16:9' },
        'video-1-generation-count': { value: '1' }
    }));
    let actualRequestBody = null;
    const api = createVideoExecutionApi({
        node,
        elements,
        onRequestBody: (requestBody) => { actualRequestBody = requestBody; },
        model: {
            id: 'model-1', name: 'VEO', modelId: 'veo-3',
            protocol: 'veo-unified', providerIds: ['provider-1']
        }
    });

    const preview = api.buildNodeRequestPreview(node.id);
    await assert.rejects(
        api.nodeHandlers.VideoGenerate(node, {}, new AbortController().signal, {
            videoExecutionInput: { valid: true, prompt: '海浪', selection: { modelConfigId: 'model-1', providerId: 'provider-1' }, controls: { protocolParams: node.data.protocolParams, aspect: '16:9', generationCount: 1 } }
        }),
        /request captured/
    );

    assert.deepEqual(preview.requestBody, actualRequestBody);
    assert.deepEqual(preview.requestBody, {
        model: 'veo-3', prompt: '海浪', aspect_ratio: '9:16', duration: '16s',
        loop: true, enhance_prompt: false, enable_upsample: false
    });
});

test('video request preview reads a prompt currently entered in the protocol-driven control', () => {
    const node = {
        id: 'video-1', type: 'VideoGenerate', enabled: true,
        data: { protocolParams: { seconds: 12, size: '960x1280' } }
    };
    const elements = new Map(Object.entries({
        'video-1-apiconfig': { value: 'model-1' },
        'video-1-provider': { value: 'provider-1' },
        'video-1-prompt': { value: '' },
        'video-1-param-prompt': { value: '协议控件中的海浪' },
        'video-1-aspect': { value: '16:9' },
        'video-1-generation-count': { value: '1' }
    }));
    const api = createVideoExecutionApi({ node, elements, onRequestBody: () => {} });

    assert.equal(api.buildNodeRequestPreview(node.id).requestBody.prompt, '协议控件中的海浪');
});

test('legacy Doubao settings on an official Ark provider preview and send an endpoint ID using the native video API', async () => {
    const node = {
        id: 'video-1', type: 'VideoGenerate', enabled: true,
        data: { protocolParams: { duration: 25, referenceAudioUrls: 'https://trusted.test/music.mp3' } }
    };
    const elements = new Map(Object.entries({
        'video-1-apiconfig': { value: 'model-1' },
        'video-1-provider': { value: 'provider-1' },
        'video-1-param-prompt': { value: '海浪' }
    }));
    let request;
    const model = { id: 'model-1', name: 'Ark', taskType: 'video', modelId: 'ep-private-video',
        protocol: 'doubao-video', providerIds: ['provider-1'] };
    const api = createVideoExecutionApi({
        node, elements, model, endpoint: 'https://ark.cn-beijing.volces.com/api/v3',
        onRequestBody: (body, url) => { request = { body, url }; }
    });
    const videoExecutionInput = resolveVideoExecutionInputRecord({ protocol: getProtocolSnapshot('ark-video'),
        modelId: model.modelId, prompt: '海浪', controls: { protocolParams: node.data.protocolParams },
        selection: { modelConfigId: model.id, providerId: 'provider-1' } });
    await assert.rejects(api.executeNode(node, {}, new AbortController().signal, { videoExecutionInput }), /request captured/);
    const preview = await api.buildNodeRequestPreview(node.id);
    assert.equal(request.url, 'https://ark.cn-beijing.volces.com/api/v3/contents/generations/tasks');
    assert.deepEqual(request.body, { model: model.modelId, duration: 25, content: [
        { type: 'text', text: '海浪' },
        { type: 'audio_url', audio_url: { url: 'https://trusted.test/music.mp3' }, role: 'reference_audio' }
    ] });
    assert.equal(preview.url, request.url);
    assert.deepEqual(preview.requestBody, request.body);
});

test('a video prompt mention supplies the original without a connected image port', async () => {
    const image = 'data:image/png;base64,AAAA';
    const node = { id: 'video-1', type: 'VideoGenerate', enabled: true, data: {
        protocolParams: {}, imagePromptMentions: [{ token: '@图片1', source: { id: 'history:1', historyId: '1', name: '历史素材' } }]
    } };
    const prompt = '镜头跟随 @图片1';
    const elements = new Map(Object.entries({
        'video-1-apiconfig': { value: 'model-1' },
        'video-1-provider': { value: 'provider-1' },
        'video-1-param-prompt': { value: prompt }
    }));
    let actualRequestBody;
    const api = createVideoExecutionApi({ node, elements,
        model: { id: 'model-1', name: 'VEO', modelId: 'veo-3', protocol: 'veo-unified', providerIds: ['provider-1'] },
        referenceImageCatalog: { readImage: async source => source.historyId === '1' ? image : '' },
        onRequestBody: body => { actualRequestBody = body; }
    });
    const videoExecutionInput = resolveVideoExecutionInputRecord({ protocol: getProtocolSnapshot('veo-unified'),
        modelId: 'veo-3', prompt, controls: { protocolParams: {} }, selection: { modelConfigId: 'model-1', providerId: 'provider-1' } });
    assert.equal(videoExecutionInput.valid, true);
    await assert.rejects(api.executeNode(node, {}, new AbortController().signal, { videoExecutionInput }), /request captured/);
    const preview = await api.buildNodeRequestPreview(node.id);
    assert.equal(actualRequestBody.prompt, '镜头跟随 参考图 1');
    assert.deepEqual(actualRequestBody.Ingredients_images, [image]);
    assert.deepEqual(preview.requestBody, actualRequestBody);
});
