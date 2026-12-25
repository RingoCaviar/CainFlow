import assert from 'node:assert/strict';
import test from 'node:test';

import {
    requireModelCompatibilityFormat
} from '../js/features/execution/model-compatibility-format.js';
import { normalizeModelConfig, getEffectiveProtocol, getImageDraftProtocol, resolveProviderUrl } from '../js/features/execution/provider-request-utils.js';
import { RelayVideoProtocol } from '../js/features/execution/protocols/api6789-video.js';

test('the built-in video format is visibly named for the documented 6789 relay API', () => {
    assert.equal(RelayVideoProtocol.label, '6789中转视频');
});

test('missing legacy protocol IDs survive loading and cannot execute under the site default or model name', () => {
    const provider = { id: 'site', endpoint: 'https://relay.invalid/v1', type: 'openai' };
    for (const protocol of ['old-custom', '']) {
        const model = normalizeModelConfig({ id: 'image', taskType: 'image', modelId: 'gemini-image',
            protocol, providerIds: ['site'] }, 0, [provider]);
        assert.equal(model.protocol, protocol);
        assert.equal(getEffectiveProtocol(model, provider), protocol);
        assert.throws(() => resolveProviderUrl(provider, model, 'image'), /供应商与模型.*原协议/);
    }
});

test('workflow execution rejects a model whose compatibility format is empty', () => {
    assert.throws(
        () => requireModelCompatibilityFormat({ name: 'Unknown image', protocol: '' }),
        /供应商与模型.*原协议/
    );
    assert.equal(requireModelCompatibilityFormat({ name: 'Configured', protocol: 'google' }), 'google');
    assert.throws(
        () => resolveProviderUrl(
            { endpoint: 'https://relay.example/v1', type: 'openai' },
            { name: 'Unknown image', modelId: 'unknown-image', protocol: '' },
            'image'
        ),
        /供应商与模型.*原协议/
    );
});

test('local image drafts preserve legacy per-site controls without choosing an execution protocol', () => {
    const model = Object.freeze({ modelId: 'opaque', taskType: 'image', protocol: '', providerIds: ['a', 'b'] });
    const a = { id: 'a', type: 'google', endpoint: 'https://a.invalid' };
    const b = { id: 'b', type: 'openai', endpoint: 'https://b.invalid' };
    assert.equal(getImageDraftProtocol(model, a), 'google');
    assert.equal(getImageDraftProtocol(model, b), 'openai');
    assert.equal(getImageDraftProtocol(model, { ...b, id: 'other' }), '');
    assert.equal(getImageDraftProtocol({ ...model, providerModelId: 'managed' }, b), '');
    assert.equal(getImageDraftProtocol({ ...model, protocol: 'retired' }, b), 'retired');
    assert.equal(getEffectiveProtocol(model, b), '');
    assert.throws(() => resolveProviderUrl(b, model, 'image'), /原协议/);
});

test('old rows without a protocol need a known site or endpoint, even for a familiar model ID', () => {
    const source = { id: 'img', taskType: 'image', modelId: 'gpt-image-1', providerIds: ['site'] };
    const provider = { id: 'site', endpoint: 'https://relay.invalid/v1' };
    const model = normalizeModelConfig(source, 0, [provider]);
    assert.equal(model.protocol, '');
    assert.throws(() => resolveProviderUrl(provider, model, 'image'), /供应商与模型.*原协议/);
    assert.equal(normalizeModelConfig(source, 0, [{ ...provider, type: 'google' }]).protocol, 'google');
});

test('only known legacy Ark defaults resolve to Seedream and stale IDs are blocked', () => {
    const provider = { id: 'ark', endpoint: 'https://ark.cn-beijing.volces.com', type: 'openai' };
    const source = { id: 'img', taskType: 'image', modelId: 'gemini-image', providerIds: ['ark'] };
    assert.equal(getEffectiveProtocol(source, provider), 'seedream');
    assert.equal(getEffectiveProtocol({ ...source, protocol: '' }, provider), 'seedream');
    assert.equal(getEffectiveProtocol({ ...source, protocol: 'openai' }, provider), 'seedream');
    for (const protocol of [null, 0, 'removed']) {
        const model = normalizeModelConfig({ ...source, protocol }, 0, [provider]);
        assert.equal(getEffectiveProtocol(model, provider), protocol || null);
        assert.throws(() => resolveProviderUrl(provider, model, 'image'), /供应商与模型.*原协议/);
    }
});

test('a configured MiniMax H3 model can use the loaded async video API compatibility format', () => {
    assert.equal(requireModelCompatibilityFormat({
        name: 'MiniMax H3', modelId: 'minimax-h3', protocol: RelayVideoProtocol.id
    }), 'async-video-api');
});

test('the retired relay-video identifier resolves to the async video API protocol', () => {
    assert.equal(requireModelCompatibilityFormat({
        name: 'Legacy MiniMax H3', modelId: 'minimax-h3', protocol: 'relay-video'
    }), 'relay-video');
});
