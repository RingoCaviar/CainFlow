import test from 'node:test';
import assert from 'node:assert/strict';
import { createModelRegistry } from '../js/features/model-api/index.js';
import { catalog } from './fixtures/model-api/catalog.mjs';

test('ordered same-name deployments stay isolated, generic is explicit, locked union reflects limits', () => {
    const config = catalog();
    config.deployments[2].profileId = 'builtin/generic-chat';
    delete config.deployments[2].capabilities;
    config.deployments[0].overrides = { temperature: { default: 0 } };
    const r = createModelRegistry(config);
    assert.deepEqual(r.getDeployments('logical').map(d => d.id), ['b', 'a', 'c']);
    assert.equal(r.getCapabilities('c').support.temperature, 'unknown');
    assert.equal(r.getCapabilities('b').support['search.web'], 'supported');
    assert.equal(r.getCapabilities('b', 'b').support['search.web'], 'unknown');
    assert.equal(r.getCapabilities('b').candidates[0].capabilities.temperature.default, 0);
    assert.equal(r.getCapabilities('a').candidates[0].capabilities.temperature.default, 0.5);
    assert.throws(() => r.getCapabilities('a', 'b'), { code: 'invalid_lock' });
});

test('hard limits intersect inherited declarations, trace survives clear and enum replacement', () => {
    const c = catalog();
    c.deployments[0].overrides = { temperature: { default: { clear: true }, max: 3 } };
    c.transport = { temperature: { max: 1.2 } };
    c.security = { 'vendor.flag': { status: 'unsupported' } };
    const { candidates: [item] } = createModelRegistry(c).getCapabilities('b');
    assert.deepEqual(item.capabilities.temperature, { status: 'supported', min: 0, max: 1.2 });
    assert.equal(item.capabilities['vendor.flag'].status, 'unsupported');
    assert.deepEqual(item.capabilities['reasoning.effort'].enum, ['high']);
    assert.deepEqual(item.sources.temperature.max, ['user/series', 'shared:user/model', 'override:b', 'endpoint:b', 'transport']);
    assert.equal(item.sources.temperature.default.at(-1), 'override:b');
    assert.ok(Object.isFrozen(item.capabilities.temperature));
});

test('invalid bindings, cross-provider endpoints, cycles, depth and invalid overrides fail without guessing', () => {
    for (const [mutate, code] of [
        [c => c.deployments[0].profileId = 'lost', 'missing_profile'],
        [c => c.endpoints[0].providerId = 'a', 'invalid_endpoint'],
        [c => c.profiles[0].parent = 'user/model', 'profile_cycle'],
        [c => { c.profiles.push({ id: 'user/more', revision: 1, parent: 'user/model' }); c.deployments[0].profileId = 'user/more'; }, 'profile_depth'],
        [c => c.deployments[0].overrides = { temperature: { max: -1 } }, 'invalid_range'],
        [c => c.deployments[0].overrides = { arbitrary: {} }, 'unknown_capability'],
        [c => c.deployments[0].overrides = { temperature: { script: 'x' } }, 'unknown_field'],
        [c => c.deployments[0].capabilities.temperature.default = 9, 'invalid_default']
    ]) {
        const config = catalog();
        mutate(config);
        assert.throws(() => createModelRegistry(config).getCapabilities('b'), { code });
    }
});

test('cache is bounded and equivalent to uncached evaluation across dependency edits and replacements', () => {
    const c = catalog();
    const r = createModelRegistry(c, { cacheSize: 1 });
    const before = r.getCapabilities('b');
    assert.equal(before, r.getCapabilities('b'));
    r.getCapabilities('a');
    assert.notEqual(before, r.getCapabilities('b'));
    for (const edit of [
        () => c.profiles[0].revision++,
        () => c.profiles[0].capabilities.temperature.min = 0.1,
        () => c.endpoints[0].limits.temperature.max = 1,
        () => c.security = { temperature: { status: 'unsupported' } }
    ]) {
        edit();
        r.replace(c);
        const plain = createModelRegistry(c, { cacheSize: 0 });
        assert.deepEqual(r.getCapabilities('b'), plain.getCapabilities('b'));
        assert.notEqual(before, r.getCapabilities('b'));
    }
    assert.equal(before.candidates[0].capabilities.temperature.min, 0);
    assert.equal(r.getCapabilities('b').support.temperature, 'unsupported');
    assert.throws(() => r.replace({ ...c, schemaVersion: 2 }));
    assert.equal(r.getCapabilities('b').support.temperature, 'unsupported');
});
