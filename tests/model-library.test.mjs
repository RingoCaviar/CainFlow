import test from 'node:test';
import assert from 'node:assert/strict';
import { libraryPackage, emptyLibrary, flattenProfile, previewLibrary, repairLibrarySubset } from '../js/features/model-api/index.js';

const profile = { id: 'user/a', revision: 1, parent: 'builtin/generic-chat',
    capabilities: { temperature: { status: 'supported', max: 2 } } };
const local = { ...emptyLibrary(), profiles: [profile] };
test('repair subset drops broken inheritance trees and leaves the original draft available', () => {
    const draft = libraryPackage({ ...local, profiles: [profile,
        { id: 'user/invalid', revision: 1, parent: 'user/missing' },
        { id: 'community/dependent', revision: 3, parent: 'user/invalid' }] });
    const valid = repairLibrarySubset(emptyLibrary(), draft);
    assert.deepEqual(valid.resources.profiles, [profile]);
    assert.equal(draft.resources.profiles.length, 3);
});
test('flatten retains inherited declarations without runtime targets', () => {
    const pkg = flattenProfile(local, profile.id, 'user/copy');
    assert.deepEqual(pkg.dependencies, []);
    assert.equal(pkg.resources.profiles[0].capabilities.chat.status, 'supported');
    assert.equal(previewLibrary(local, pkg).ready, true);
});
test('copy rewrites incoming dependencies only, same revision is not identity', () => {
    const pkg = libraryPackage({ ...local, profiles: [{ ...profile, capabilities: {} }, { id: 'user/b', revision: 1, parent: 'user/a' }] });
    const plan = previewLibrary(local, pkg, { choices: { 'user/a': 'copy' } });
    assert.deepEqual(plan.errors, []);
    assert.equal(plan.resources.profiles[2].parent, 'user/a-1');
    assert.deepEqual(local.profiles, [profile]);
    assert.equal(previewLibrary(local, libraryPackage(local)).changes.length, 0);
    assert.equal(previewLibrary(local, pkg).resources.profiles[0].capabilities.temperature.max, 2);
});
test('merge keeps local edits and drops redundant overrides', () => {
    const old = { ...local, profiles: [{ ...profile, overrides: { temperature: { max: 1, min: 0 } } }] };
    const incoming = libraryPackage({ ...local, profiles: [{ ...profile, revision: 2,
        capabilities: { temperature: { status: 'supported', min: 0, max: 1.5 } } }] });
    const plan = previewLibrary(old, incoming, { choices: { 'user/a': 'merge' } });
    assert.deepEqual(plan.resources.profiles[0].overrides.temperature, { max: 1 });
    assert.equal(plan.warnings.length, 1);
});
test('templates are inert, public, explicit and repairable', () => {
    const template = { id: 'community/demo', revision: 1, profileId: profile.id, protocolId: 'user/chat',
        url: 'https://demo.invalid/chat', authMethod: 'bearer', upstreamModelId: 'm', overrides: { stream: { status: 'supported' } } };
    const pkg = libraryPackage({ ...local, templates: [template] });
    assert.equal(pkg.resources.templates[0].overrides, undefined);
    assert.equal(previewLibrary(local, pkg).ready, false);
    const fixed = previewLibrary({ ...local, protocols: [{ id: 'user/chat', revision: 1, adapter: 'openai-chat', encodes: ['chat'] }] }, pkg);
    assert.deepEqual(fixed.errors, []);
    assert.deepEqual(fixed.targets, [template.url]);
    assert.equal(previewLibrary(local, { ...pkg, schemaVersion: 2 }).readOnly, true);
    for (const bad of [{ apikey: 'secret' }, { url: 'https://user:pass@demo.invalid/' }, { url: 'http://localhost/' },
        { url: 'https://demo.invalid/?key=private' }, { upstreamModelId: 'https://demo.invalid/?sig=private' },
        { upstreamModelId: 'data:image/png;base64,cHJpdmF0ZQ==' }]) {
        assert.throws(() => libraryPackage({ ...local, templates: [{ ...template, ...bad }] }));
    }
    for (const item of [{ authorization: 'Bearer private' }, { b64_json: 'cHJpdmF0ZQ==' }, { image_url: 'private' }]) {
        assert.throws(() => libraryPackage({ ...local, templates: [{ ...template, overrides: item }] }, { includeOverrides: true }));
    }
});
