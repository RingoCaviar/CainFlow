import test from 'node:test';
import assert from 'node:assert/strict';
import { createModelRegistry, createModelResolver } from '../js/features/model-api/index.js';
import { catalog } from './fixtures/model-api/catalog.mjs';

const request = { deploymentId: 'b', messages: [{ role: 'user', content: 'hello' }] };
const search = { ...request, search: { mode: 'required', kind: 'web' } };

test('each selected target carries its own backend grant revision and rejects stale binding', () => {
    const { resolver, context } = setup();
    delete context.authorization.version;
    context.authorization.targets[0].version = 10;
    context.authorization.targets[1].version = 11;
    const { plan } = resolver.resolve(search, context);
    assert.equal(plan.authorizationVersion, 11);
    assert.equal(resolver.resolve(request, context).plan.authorizationVersion, 10);
    context.authorization.targets[1].version++;
    assert.throws(() => resolver.bind(plan, context), { code: 'revoked' });
});

function setup(edit = () => {}, encode = ({ model, request, parameters }) =>
    ({ body: { model, messages: request.messages, ...parameters } })) {
    const config = catalog();
    edit(config);
    const registry = createModelRegistry(config);
    const resolver = createModelResolver(registry, { mock: encode });
    const context = { authorization: { version: 1, deploymentId: 'b', providerId: 'b',
        targets: config.endpoints.filter(e => e.providerId === 'b').map(({ id, url, protocolId }) => ({ id, url, protocolId })) } };
    return { config, registry, resolver, context };
}

test('confirmed support before unknown, then default and configured order, never probes or unlocks', () => {
    const { resolver, context } = setup();
    assert.equal(resolver.resolve(request, context).plan.endpointId, 'b');
    const auto = resolver.resolve(search, context);
    assert.equal(auto.plan.endpointId, 'alt');
    assert.equal(auto.plan.body.model, 'UPSTREAM-01');
    const locked = resolver.resolve(search, { ...context, endpointId: 'b' });
    assert.equal(locked.plan.endpointId, 'b');
    assert.equal(locked.selected.confidence, 'unknown');
    assert.ok(locked.diagnostics.some(d => d.code === 'unknown_support'));
    assert.equal(resolver.resolve(request, {}).plan, undefined);
});

test('capability union cannot satisfy a combination and adapter rejection excludes a candidate', () => {
    const { resolver, context } = setup(c => {
        c.endpoints[0].limits['search.web'].status = 'unsupported';
        c.endpoints[3].limits.temperature.status = 'unsupported';
    });
    const input = { ...search, generation: { temperature: 0 } };
    const result = resolver.resolve(input, context);
    assert.equal(result.plan, undefined);
    assert.equal(result.candidates.length, 2);
    assert.deepEqual(resolver.validate(input, context), result.diagnostics);
    assert.equal(resolver.resolve(search, { ...context, endpointId: 'b' }).plan, undefined);
    const rejected = setup(undefined, () => ({ unsupported: ['search.web'] }));
    assert.equal(rejected.resolver.preview(search, rejected.context).body, undefined);
});

test('disconnection restores explicit values and inactive deployment drafts stay isolated', () => {
    const { resolver, context } = setup();
    const input = { ...request, generation: { temperature: 0.8 } };
    const settings = { ...context, connected: { temperature: '0', 'vendor.flag': 'false' },
        drafts: { b: { 'vendor.flag': true }, a: { 'vendor.flag': false } } };
    const { plan } = resolver.resolve(input, settings);
    assert.equal(plan.body.temperature, 0);
    assert.equal(plan.body['vendor.flag'], false);
    assert.equal(plan.sources.temperature, 'connected');
    delete settings.connected;
    assert.equal(resolver.resolve(input, settings).plan.body.temperature, 0.8);
    assert.equal(resolver.resolve(input, settings).plan.body['vendor.flag'], true);
    settings.drafts.b['vendor.flag'] = 'bad';
    const stale = resolver.resolve(input, settings);
    assert.ok(stale.diagnostics.some(d => d.code === 'suspended_draft'));
    assert.equal(stale.plan.body['vendor.flag'], undefined);
});

test('defaults are clamped or omitted, explicit omission and reset differ, unknown defaults never drive routing', () => {
    const { resolver, context } = setup(c => c.endpoints[0].limits['vendor.flag'] = { status: 'unknown' });
    const settings = { ...context, defaults: { temperature: 3, 'vendor.flag': true } };
    const { plan } = resolver.resolve(request, settings);
    assert.equal(plan.endpointId, 'b');
    assert.equal(plan.body.temperature, 1.5);
    assert.equal(plan.body['vendor.flag'], undefined);
    assert.equal(settings.defaults.temperature, 3);
    assert.equal(resolver.resolve(request, { ...settings, connected: { temperature: { omit: true } } }).plan.body.temperature, undefined);
    assert.equal(resolver.resolve(request, { ...settings, connected: { temperature: { reset: true } } }).plan.body.temperature, 1.5);
});

test('all explicit conflicts are reported, reasoning dependency only fills absent values', () => {
    const { resolver, context } = setup();
    const input = { ...request, reasoning: { enabled: false, effort: 'high' } };
    const failed = resolver.preview(input, { ...context, connected: { temperature: '2oops', 'bogus.flag': 0 } });
    assert.ok(failed.intent);
    assert.equal(failed.body, undefined);
    assert.deepEqual(new Set(failed.diagnostics.map(d => d.code)), new Set(['invalid_value', 'unknown_parameter', 'conflict']));
    const { plan } = resolver.resolve({ ...request, reasoning: { effort: 'high' } }, context);
    assert.equal(plan.body['reasoning.enabled'], true);
    assert.equal(plan.sources['reasoning.enabled'], 'derived');
    assert.equal(resolver.resolve({ ...request, reasoning: { effort: 'low' } }, context).plan, undefined);
});

test('preview and frozen plan share encoding, only declared uploads bind, changed versions invalidate preview', () => {
    const input = { ...request, messages: [{ role: 'user', content: [
        { type: 'image', source: { kind: 'asset', assetId: 'asset' } }
    ] }] };
    const { resolver, context, registry, config } = setup(c => c.protocols[0].encodes.push('image'),
        ({ parameters, model }) => ({ body: { model, ...parameters, file: null }, uploads: [{ path: ['file'], assetId: 'asset' }] }));
    context.assets = { asset: 3 };
    const { plan } = resolver.resolve(input, context);
    assert.ok(Object.isFrozen(plan.body));
    assert.deepEqual(resolver.preview(input, context).body, plan.body);
    assert.equal(resolver.isCurrent(plan, input, context), true);
    const files = { asset: { version: 3, fileId: 'file-1' } };
    const bound = resolver.bind(plan, context, files);
    assert.deepEqual(bound.body, { ...plan.body, file: 'file-1' });
    assert.throws(() => resolver.bind(plan, context, { ...files, model: 'override' }));
    assert.throws(() => resolver.bind(plan, context, { asset: { version: 4, fileId: 'x' } }));
    assert.equal(resolver.isCurrent(plan, input, { ...context, connected: { temperature: 1 } }), false);
    registry.replace(config);
    assert.equal(resolver.isCurrent(plan, input, context), false);
    assert.equal(resolver.bind(plan, context, files).body.file, 'file-1');
    context.authorization.version++;
    assert.throws(() => resolver.bind(plan, context, files));
    context.authorization.targets = [];
    assert.equal(resolver.resolve(input, context).plan, undefined);
});

test('preview hides signed media and private extension values', () => {
    const { resolver, context, registry, config } = setup(c => {
        c.protocols[0].encodes.push('image');
        c.extensions['vendor.private'] = 'string';
    });
    const input = { ...request, extensions: { 'vendor.private': 'private-value' }, messages: [{ role: 'user',
        content: [{ type: 'image', source: { kind: 'url', url: 'https://example.invalid/?signed=private-value' } }] }] };
    assert.equal(resolver.preview(input, context).body, undefined);
    config.protocols[0].encodes.push('vendor.private');
    registry.replace(config);
    const preview = resolver.preview(input, context);
    assert.ok(preview.body);
    assert.ok(!JSON.stringify(preview).includes('private-value'));
});

test('configured mutual exclusion blocks explicit conflicts and suppresses optional defaults', () => {
    const { resolver, context } = setup(c => {
        c.profiles[1].rules = [{ when: { 'reasoning.enabled': true }, forbid: ['temperature'] }];
    });
    const input = { ...request, reasoning: { effort: 'high' } };
    assert.equal(resolver.resolve(input, context).plan.body.temperature, undefined);
    const conflict = resolver.resolve(input, { ...context, connected: { temperature: 0 } });
    assert.equal(conflict.plan, undefined);
    assert.ok(conflict.diagnostics.some(d => d.code === 'conflict'));
});

test('a running plan keeps model defaults but cannot bypass tightened security or new destinations', () => {
    const { resolver, context, registry, config } = setup();
    const { plan } = resolver.resolve(request, context);
    config.deployments[0].capabilities.temperature.default = 0.2;
    registry.replace(config);
    assert.equal(resolver.bind(plan, context).body.temperature, 0.5);
    config.security = { temperature: { max: 0.3 } };
    registry.replace(config);
    assert.throws(() => resolver.bind(plan, context), { code: 'revoked' });
    config.endpoints[0].url = 'https://changed.invalid/chat';
    registry.replace(config);
    assert.equal(resolver.resolve(request, { ...context, endpointId: 'b' }).plan, undefined);
});
