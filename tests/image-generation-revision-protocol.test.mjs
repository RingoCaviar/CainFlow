import { bindFixtureModels } from './fixtures/model-api/consumer.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createExecutionCoreApi } from '../js/features/execution/execution-core.js';
import { createImageGenerationRevisionApi } from '../js/nodes/image-generation-revision.js';
import { registerProtocol, setProtocolOverride, clearProtocolOverride, getProtocol, deleteProtocol } from '../js/features/execution/protocols/index.js';
import { GoogleProtocol } from '../js/features/execution/protocols/google.js';
import { TtapiOpenaiProtocol } from '../js/features/execution/protocols/ttapi-openai.js';
import { OpenaiProtocol } from '../js/features/execution/protocols/openai.js';
import { buildGoogleImageRequest, buildTtapiOpenAiImageRequest } from '../js/features/execution/provider-request-utils.js';

function fixture(protocol = 'google') {
    registerProtocol(({ google: GoogleProtocol, openai: OpenaiProtocol, 'ttapi-openai': TtapiOpenaiProtocol })[protocol]);
    clearProtocolOverride(protocol);
    const node = { id: 'target', type: 'ImageGenerate', apiConfigId: 'image', providerId: 'provider', data: { prompt: 'effective recipe', generationCount: 1, resolution: 'auto' } };
    const state = { nodes: new Map([[node.id, node]]), connections: [],
        models: [{ id: 'image', modelId: protocol === 'google' ? 'gemini-3.1-flash-image-preview' : 'gpt-image-1', protocol, taskType: 'image', providerIds: ['provider'] }],
        providers: [{ id: 'provider', name: 'provider', endpoint: 'https://controlled.test', apikey: 'fixture' }] };
    if (protocol !== 'ttapi-openai') bindFixtureModels(state);
    const documentRef = { getElementById: () => null, querySelectorAll: () => [] };
    const core = createExecutionCoreApi({ state, nodeConfigs: {}, documentRef, windowRef: {} });
    const revision = createImageGenerationRevisionApi({ state, documentRef, getCachedOutputValue: core.getCachedOutputValue });
    return { node, state, core, revision, model: state.models[0], provider: state.providers[0], preview: () => core.buildNodeRequestPreview(node.id).requestBody };
}

test('same-model effective thinking defaults alter the public request and mark the confirmed generation pending', () => {
    const f = fixture(); f.model.thinking = { profile: 'google-image', default: { mode: 'level', value: 'minimal' } };
    f.revision.initializeNode(f.node.id);
    assert.equal(f.preview().generationConfig.thinkingConfig.thinkingLevel, 'minimal');
    f.model.thinking.default.value = 'high';
    assert.equal(f.preview().generationConfig.thinkingConfig.thinkingLevel, 'high');
    f.revision.observeAll(); assert.equal(f.node.generationDirty, true);
});

test('Google image aliases preserve ordered references and share the selected protocol limits', () => {
    const f = fixture();
    f.model.modelId = 'gemini-3.1-flash-image';
    f.node.data = { ...f.node.data, aspect: '4:3', resolution: '2K', search: true };
    const images = Array.from({ length: 6 }, (_, index) => `data:image/png;base64,${Buffer.from(String(index)).toString('base64')}`);
    const source = { id: 'source', type: 'ImagePreview', data: { imageList: images.slice(0, 5), imageCount: 5 } };
    f.state.nodes.set(source.id, source);
    f.state.connections.push({ id: 'reference', type: 'image', order: 0, from: { nodeId: source.id, port: 'image' }, to: { nodeId: f.node.id, port: 'referenceImages' } });
    const preview = f.preview();
    assert.deepEqual(preview.contents[0].parts.slice(1).map(part => part.inlineData.data), images.slice(0, 5).map(image => image.split(',')[1]));
    assert.deepEqual(preview.generationConfig.imageConfig, { aspectRatio: '4:3', imageSize: '2K' });
    assert.deepEqual(preview.tools, [{ googleSearch: {} }]);
    f.model.modelId = 'gemini-2.5-flash-image';
    assert.deepEqual(f.preview(), preview);
    source.data = { imageList: images, imageCount: 6 };
    assert.throws(f.preview, /最多接收 5 张.*6 张/);
    assert.equal(f.state.connections.length, 1);
});

test('known Gemini requests validate custom sizing and keep the image response mode with other custom settings', () => {
    const modelId = 'gemini-2.5-flash-image';
    const request = params => buildGoogleImageRequest({ modelId, prompt: '山谷', aspect: '4:3', inputs: { params } });
    assert.deepEqual(request({ generation_config: { temperature: 0.5 } }).generationConfig, {
        temperature: 0.5, responseModalities: ['TEXT', 'IMAGE'], imageConfig: { aspectRatio: '4:3' }
    });
    assert.throws(() => request({ generation_config: { image_config: { image_size: '4K' } } }), /不支持分辨率 4K/);
    assert.throws(() => request({ generationConfig: { imageConfig: { aspectRatio: '1:8' } } }), /不支持宽高比 1:8/);
    assert.throws(() => request({ generationConfig: { responseModalities: ['TEXT'] } }), /必须包含 IMAGE/);
    assert.throws(() => request({ tools: [{ google_search: {} }] }), /不支持 Google 搜索/);
    const inline = { inline_data: { mime_type: 'image/png', data: 'AAAA' } };
    const file = { fileData: { mimeType: 'image/webp', fileUri: 'https://example.test/photo' } };
    const contents = [{ parts: [{ text: '山谷' }, inline, file, inline] }];
    assert.deepEqual(request({ contents }).contents, contents);
    assert.throws(() => request({ contents: [...contents, { parts: [file] }] }), /最多支持 3 张参考图，当前有 4 张/);
    assert.throws(() => buildGoogleImageRequest({ modelId: 'gemini-3-pro-image', prompt: '山谷',
        inputs: { params: { tools: [{ googleSearch: { searchTypes: { imageSearch: {} } } }] } }
    }), /不支持 Google 图片搜索/);
});

test('only effective thinking changes matter, including a provider capability that invalidates an inherited default', () => {
    const f = fixture(); f.model.thinking = { profile: 'google-image', default: { mode: 'level', value: 'minimal' } };
    f.node.data.thinking = { mode: 'level', value: 'minimal' }; f.revision.initializeNode(f.node.id);
    const original = f.preview();
    f.model.name = 'renamed'; f.provider.name = 'renamed'; f.provider.apikey = 'rotated'; f.model.thinking.default.value = 'high';
    assert.deepEqual(f.preview(), original); f.revision.observeAll(); assert.equal(f.node.generationDirty, false);
    f.model.thinking.providers = { provider: 'none' };
    assert.throws(f.preview, /不可用/);
    assert.doesNotThrow(() => f.revision.observeAll()); assert.equal(f.node.generationDirty, true);
});

test('retained TTAPI drafts detect changes in the legacy adapter wire field while a new request requires a published binding', t => {
    const f = fixture('ttapi-openai'); t.after(() => clearProtocolOverride('ttapi-openai'));
    const source = { id: 'source', type: 'ImagePreview', data: { mediaAssetKeys: ['media:original'], imageCount: 1, imageList: ['data:image/png;base64,AAAA'] } };
    f.state.nodes.set(source.id, source); f.state.connections.push({ id: 'reference', type: 'image', order: 0, from: { nodeId: source.id, port: 'image' }, to: { nodeId: f.node.id, port: 'referenceImages' } });
    f.revision.initializeNode(f.node.id);
    assert.throws(f.preview, /供应商|提供商|协议/);
    const body = () => buildTtapiOpenAiImageRequest({ modelCfg: f.model, prompt: f.node.data.prompt,
        inputs: { referenceImages: source.data.imageList } });
    const original = body(); assert.ok(original.images); assert.equal(original.reference_images, undefined);
    setProtocolOverride('ttapi-openai', { protocolId: 'ttapi-openai', config: { label: 'renamed protocol', name: 'presentation name',
        parameters: { referenceImages: { label: 'renamed socket', portLabel: 'renamed {index}', note: 'new help' },
            size: { options: getProtocol('ttapi-openai').parameters.size.options.map(option => ({ ...option, label: `renamed ${option.label}` })) } } } });
    assert.deepEqual(body(), original); f.revision.observeAll(); assert.equal(f.node.generationDirty, false);
    setProtocolOverride('ttapi-openai', { protocolId: 'ttapi-openai', config: { parameters: { referenceImages: { requestField: 'reference_images' } } } });
    const changed = body(); assert.deepEqual(changed.reference_images, original.images); assert.equal(changed.images, undefined);
    f.revision.observeAll(); assert.equal(f.node.generationDirty, true);
});

test('protocol projection keeps a literal nested request-body label and ignores inactive variant configuration', t => {
    const f = fixture('ttapi-openai'); t.after(() => clearProtocolOverride('ttapi-openai'));
    const override = label => ({ protocolId: 'ttapi-openai', config: { fixedParams: { payload: { label } },
        variants: { 'gpt-image-1': { parameters: { prompt: { requestField: 'prompt' } } }, 'another-model': { fixedParams: { unused: 'first' } } } } });
    setProtocolOverride('ttapi-openai', override('wire-one')); f.revision.initializeNode(f.node.id);
    const build = () => getProtocol('ttapi-openai').buildRequest({ parameters: { prompt: 'effective recipe' }, inputs: {}, modelConfig: f.model, taskType: 'image' });
    assert.equal(build().payload.label, 'wire-one');
    const inactive = override('wire-one'); inactive.config.variants['another-model'].fixedParams.unused = 'changed';
    setProtocolOverride('ttapi-openai', inactive); f.revision.observeAll(); assert.equal(f.node.generationDirty, false);
    setProtocolOverride('ttapi-openai', override('wire-two')); assert.equal(build().payload.label, 'wire-two');
    f.revision.observeAll(); assert.equal(f.node.generationDirty, true);
});

test('restoring a confirmed recipe while its protocol module is still loading preserves clean initialization', t => {
    const f = fixture(); t.after(() => registerProtocol(GoogleProtocol));
    f.revision.initializeNode(f.node.id); assert.equal(f.revision.completeAttempt(f.revision.beginAttempt(f.node, {}), { succeeded: true }), true);
    deleteProtocol('google');
    const reopened = createImageGenerationRevisionApi({ state: f.state, documentRef: { getElementById: () => null, querySelectorAll: () => [] } });
    reopened.initializeNode(f.node.id); reopened.observeAll({ initialize: true });
    registerProtocol(GoogleProtocol); reopened.observeAll({ initialize: true });
    assert.equal(f.node.generationDirty, false); assert.equal(f.node.data.generationRevision.dirty, false);
});

test('adding optional OpenAI controls leaves a saved image clean until one changes the request', t => {
    const f = fixture('openai');
    const { output_format, output_compression, input_fidelity, style, response_format, complexity, ...legacyParameters } = OpenaiProtocol.parameters;
    registerProtocol({ ...OpenaiProtocol, parameters: legacyParameters });
    t.after(() => registerProtocol(OpenaiProtocol));
    f.revision.initializeNode(f.node.id);
    assert.equal(f.revision.completeAttempt(f.revision.beginAttempt(f.node, {}), { succeeded: true }), true);
    const original = f.preview();

    registerProtocol(OpenaiProtocol);
    f.node.data.protocolParams = { output_format: '', output_compression: '' };
    const reopened = createImageGenerationRevisionApi({ state: f.state, documentRef: { getElementById: () => null, querySelectorAll: () => [] } });
    reopened.initializeNode(f.node.id);
    reopened.observeAll({ initialize: true });
    assert.equal(f.node.generationDirty, false);
    assert.deepEqual(f.preview(), original);

    f.node.data.protocolParams = { output_format: 'webp', output_compression: 70 };
    reopened.observeAll();
    assert.equal(f.node.generationDirty, true);
    assert.equal(f.preview().output_format, 'webp');
    assert.equal(f.preview().output_compression, 70);
});

test('OpenAI output format drafts only affect freshness while their controls apply', () => {
    const f = fixture('openai');
    f.model.modelId = 'gpt-image-2.6-flare';
    f.node.data.protocolParams = { output_format: 'png', output_compression: 60 };
    f.revision.initializeNode(f.node.id);
    assert.equal(f.revision.completeAttempt(f.revision.beginAttempt(f.node, {}), { succeeded: true }), true);
    const savedFingerprint = f.node.data.generationRevision.successFingerprint;
    delete f.node.data.protocolParams.output_compression;
    assert.notEqual(f.revision.fingerprint(f.node), savedFingerprint, 'gen1 fingerprints include stored compression on PNG');
    f.node.data.protocolParams.output_compression = 60;

    Object.assign(f.node.data.protocolParams, { frame_count: 8, frame_duration_ms: 250, edit_guide: 'markup' });
    f.revision.observeAll({ initialize: true });
    assert.equal(f.node.generationDirty, false, 'a saved PNG ignores the new GIF and unconnected edit guide drafts');

    f.node.data.protocolParams.output_format = 'gif';
    assert.equal(f.revision.completeAttempt(f.revision.beginAttempt(f.node, {}), { succeeded: true }), true);
    f.node.data.protocolParams.frame_count = 12;
    f.revision.observeAll();
    assert.equal(f.node.generationDirty, true, 'changing the active GIF frame count changes the confirmed recipe');
});
