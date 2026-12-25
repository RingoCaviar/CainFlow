import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createModelRegistry, preflightModelMigration } from '../js/features/model-api/index.js';

const fixture = readFileSync(new URL('./fixtures/model-api/legacy.json', import.meta.url), 'utf8');
const fresh = () => JSON.parse(fixture);

test('versioned offline preflight is repeatable, ordered and registry-readable with no credential copy', () => {
    const source = fresh();
    const before = structuredClone(source);
    const report = preflightModelMigration(source);
    assert.equal(report.status, 'ready');
    assert.equal(report.schemaVersion, 1);
    assert.deepEqual(source, before);
    assert.deepEqual(preflightModelMigration(fixture), report);
    assert.deepEqual(preflightModelMigration(source, { previous: report.snapshot }), report);
    assert.ok(!JSON.stringify(report).includes('secret-demo-key'));
    assert.deepEqual(report.credentialsRequired, ['p1', 'p2']);
    assert.equal(report.catalog.deployments.length, 3);
    const registry = createModelRegistry(report.catalog);
    const [first, second] = registry.getDeployments('m');
    assert.deepEqual([first.providerId, second.providerId], ['p2', 'p1']);
    assert.equal(first.upstreamModelId, 'Alias-v01');
    const { candidates } = registry.getCapabilities(first.id);
    assert.deepEqual(candidates.map(c => c.endpoint.url), ['https://two.invalid/exact', 'https://two.invalid/responses']);
    assert.equal(candidates[0].capabilities.image.status, 'supported');
    assert.equal(candidates[0].capabilities.temperature.default, 0);
    assert.equal(registry.getCapabilities(second.id).candidates[0].endpoint.url, 'https://one.invalid/v1/chat/completions');
});

test('workflow selection, nested snapshot and blueprint project only binding and known semantics', () => {
    const { documents, catalog } = preflightModelMigration(fresh());
    const [p2, p1, ark] = catalog.deployments;
    const [explicit, automatic] = documents.workflows[0].nodes;
    assert.equal(explicit.deploymentId, p1.id);
    assert.deepEqual(explicit.parameters, { temperature: 0, maxOutputTokens: 16 });
    assert.equal(automatic.deploymentId, p2.id);
    assert.equal(automatic.searchEnabled, false);
    assert.equal(documents.snapshots[0].nodes[0].deploymentId, ark.id);
    assert.equal(documents.blueprints[0].nodes[0].parameters['reasoning.effort'], 'high');
    assert.ok(!JSON.stringify(documents).includes('obsolete'));
});

test('ambiguous multi-site workflows do not acquire a deployment when one of the sites disappears', () => {
    const src = fresh();
    delete src.workflows[0].nodes[1].providerId;
    for (let i = 0; i < 2; i++) {
        const report = preflightModelMigration(src);
        assert.equal(report.documents.workflows[0].nodes[1].deploymentId, undefined);
        assert.ok(report.repairs.some(r => r.code === 'unresolved_binding' && r.nodeId === 'n2'));
        src.providers.shift();
    }
});

test('lost explicit reference and custom protocol never fall back, healthy siblings can resume', () => {
    const src = fresh();
    src.providers.shift();
    src.models[1].protocol = 'custom-script';
    const first = preflightModelMigration(src);
    assert.equal(first.status, 'partial');
    assert.equal(first.documents.workflows[0].nodes[0].providerId, 'p1');
    assert.equal(first.documents.workflows[0].nodes[0].deploymentId, undefined);
    assert.equal(first.documents.workflows[0].nodes[1].deploymentId, first.catalog.deployments[0].id);
    assert.ok(first.repairs.some(r => r.code === 'missing_provider'));
    assert.ok(first.repairs.some(r => r.code === 'unsupported_protocol'));
    assert.equal(first.documents.snapshots[0].nodes[0].deploymentId, undefined);
    const repaired = preflightModelMigration(fresh(), { previous: first.snapshot });
    assert.equal(repaired.status, 'ready');
    assert.equal(repaired.catalog.deployments[0].id, first.catalog.deployments[0].id);
});

test('ambiguous addresses, variant drafts, unknown and reserved parameters stay out of runnable bindings', () => {
    const src = fresh();
    src.providers[0].endpoint += '?key=secret-demo-key';
    src.models[1].protocolVariant = { code: 'unsafe-script' };
    src.workflows[0].nodes[1].customParams = { messages: ['no'], apiKey: 'secret-demo-key', alien: 'unsafe-script' };
    const result = preflightModelMigration(src);
    assert.equal(result.status, 'partial');
    for (const code of ['ambiguous_endpoint', 'unsupported_variant', 'reserved_parameter', 'unknown_parameter']) {
        assert.ok(result.repairs.some(r => r.code === code), code);
    }
    assert.equal(result.documents.workflows[0].nodes[1].deploymentId, undefined);
    assert.doesNotMatch(JSON.stringify(result), /secret-demo-key|unsafe-script/);
});

test('corrupt storage pauses; validated recovery snapshot requires a new preflight', () => {
    const saved = preflightModelMigration(fixture).snapshot;
    for (const raw of ['{"apikey":"secret-demo-key"', null, {}, { models: [], providers: {} }]) {
        const result = preflightModelMigration(raw, { previous: saved });
        assert.equal(result.status, 'paused');
        assert.equal(result.recovery, 'restore_then_recheck');
        assert.equal(result.catalog, undefined);
        assert.doesNotMatch(JSON.stringify(result), /secret-demo-key/);
    }
    assert.equal(preflightModelMigration(fixture, { previous: { schemaVersion: 1 } }).status, 'paused');
    assert.equal(preflightModelMigration({ ...fresh(), schemaVersion: 99 }).status, 'paused');
});

test('history and archive remain read-only with original attribution and unknowns, never inferred from active bindings', () => {
    const src = fresh();
    src.history[0].raw = { token: 'secret-demo-key' };
    const { history, archives } = preflightModelMigration(src);
    assert.equal(history[0].providerId, 'gone');
    assert.equal(history[0].modelId, 'original');
    assert.equal(history[0].text, 'previous answer');
    assert.equal(history[0].usage.outputTokens, 0);
    assert.equal(history[1].modelId, null);
    assert.equal(archives[0].messages[0].text, 'saved answer');
    assert.ok(Object.isFrozen(archives[0].messages[0]));
    assert.ok(!JSON.stringify(history).includes('secret-demo-key'));
});

test('credentials repeated in content or paths stay out of recovery and damaged mappings are rejected', () => {
    const source = fresh();
    source.history[0].text = 'old secret-demo-key and Bearer another-private-value';
    source.providers[0].endpoint = 'https://one.invalid/secret-demo-key';
    const report = preflightModelMigration(source);
    assert.equal(report.status, 'partial');
    assert.doesNotMatch(JSON.stringify(report), /secret-demo-key|another-private-value/);
    assert.equal(report.snapshot.catalog.deployments[0].overrides.temperature.default, 0);
    const previous = structuredClone(report.snapshot);
    previous.bindings[0].providerId = 'wrong';
    assert.equal(preflightModelMigration(source, { previous }).code, 'invalid_snapshot');
});

test('mixed canvases leave legacy media alone, archived sources remain offline without query tokens', () => {
    const src = fresh();
    src.workflows[0].nodes.push({ type: 'ImageGenerate', apiConfigId: 'image' });
    src.history[0].search = { sources: [{ id: 1, title: 'old', url: 'https://ref.invalid/page?token=private' }] };
    const result = preflightModelMigration(src);
    assert.equal(result.status, 'ready');
    assert.equal(result.documents.workflows[0].nodes.length, 2);
    assert.deepEqual(result.history[0].sources, [{ id: 1, title: 'old', url: 'https://ref.invalid/page' }]);
});
