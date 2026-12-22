import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createChatRequest, previewChatRequest, ModelContractError } from '../js/features/model-api/index.js';

const deploymentId = 'relay-A/deployment-9';
const text = value => ({ type: 'text', text: value });
const image = assetId => ({ type: 'image', source: { kind: 'asset', assetId } });
const request = (...content) => ({ deploymentId, messages: [{ role: 'user', content }] });

test('single turn retains explicit values and snapshots only the business request', () => {
    const input = {
        ...request(text('  question  ')), generation: { temperature: 0 },
        reasoning: { enabled: false }, extensions: { 'relay.mode': false }
    };
    const result = createChatRequest(input);
    assert.deepEqual(result, { kind: 'chat', delivery: 'auto', ...input });
    input.messages[0].content[0].text = 'later';
    assert.equal(result.messages[0].content[0].text, '  question  ');
    assert.throws(() => { result.generation.temperature = 2; }, TypeError);
    assert.deepEqual(createChatRequest(result), result);
});

test('Agent history preserves role, tool identity and instructions outside the messages', () => {
    const messages = [
        { role: 'user', content: 'compare' },
        { role: 'assistant', content: [{ type: 'toolCall', callId: 'c1', name: 'read', arguments: {} }] },
        { role: 'tool', content: [{ type: 'toolResult', callId: 'c1', result: { found: false } }] }
    ];
    const chat = createChatRequest({ deploymentId, instructions: 'review', messages, delivery: 'stream',
        search: { mode: 'auto', kind: 'web' }, tools: [{ name: 'read', parameters: { type: 'object' } }] });
    assert.equal(chat.instructions, 'review');
    assert.deepEqual(chat.messages, [{ role: 'user', content: [text('compare')] }, ...messages.slice(1)]);
    assert.equal(chat.delivery, 'stream');
});

test('visual review preserves the target, interleaved prompt and repeated reference positions', () => {
    const input = request(image('z'), text('vs'), image('a'), image('z'));
    const chat = createChatRequest({ ...input, output: { type: 'json_schema', schema: { type: 'object' } } });
    assert.deepEqual(chat.messages, input.messages);
    assert.equal(chat.deploymentId, deploymentId);
});

test('compaction accepts JSON text without implicitly enabling search or tools', () => {
    const batch = JSON.stringify({ previousSummary: '', batchNumber: 1, batchCount: 1, records: ['a'] });
    const chat = createChatRequest({ ...request(text(batch)), delivery: 'complete', output: { type: 'json' } });
    assert.equal(chat.messages[0].content[0].text, batch);
    assert.equal(chat.search, undefined);
    assert.equal(chat.tools, undefined);
});

test('attachment-only preview is offline and excludes private media and extension values', t => {
    const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('network'));
    const input = request(image('first'),
        { type: 'file', source: { kind: 'file', fileId: 'private-file' } },
        { type: 'audio', source: { kind: 'url', url: 'https://example.test/a?key=private' } },
        { type: 'video', source: { kind: 'inline', data: 'private-bytes', mimeType: 'video/mp4' } });
    input.extensions = { 'vendor.flag': 'private' };
    const preview = previewChatRequest(input);
    assert.equal(preview.deploymentId, deploymentId);
    assert.deepEqual(preview.messages[0].content.map(part => part.type), ['image','file','audio','video']);
    assert.equal(preview.messages[0].content[0].source.assetId, 'first');
    assert.doesNotMatch(JSON.stringify(preview), /private/);
    assert.equal(fetch.mock.callCount(), 0);
});

test('rejects invalid identity, empty input, raw provider fields and invalid blocks without echoing secrets', () => {
    const base = request(text('ok'));
    for (const input of [
        {}, { ...base, deploymentId: ' ' }, { ...base, kind: 'image' }, { ...base, model: 'secret' },
        { ...base, provider: { apikey: 'secret' } }, { ...base, delivery: 'sse' },
        { ...base, messages: [] }, request(), request(text('  ')), request(image('')),
        request({ type: 'file', source: { kind: 'url', url: 'file:///secret' } }),
        { ...base, messages: [{ role: 'system', content: 'secret' }] },
        { ...base, generation: { temperature: NaN } }, { ...base, generation: { temperature: '0' } },
        { ...base, reasoning: { enabled: 'false' } }, { ...base, extensions: { model: 'secret' } },
        { ...base, search: { mode: 'bogus' } }, { ...base, output: { type: 'json_schema' } }
    ]) {
        assert.throws(() => createChatRequest(input), err =>
            err instanceof ModelContractError && Boolean(err.path) && !err.message.includes('secret'));
    }
});

test('business imports use the public module and the offline core has no UI or provider dependencies', () => {
    const root = fileURLToPath(new URL('../js/', import.meta.url));
    const core = resolve(root, 'features/model-api');
    const inside = path => !relative(core, path).startsWith('..') && !isAbsolute(relative(core, path));
    for (const name of readdirSync(root, { recursive: true })) {
        if (!/\.m?js$/.test(name) || name.startsWith('vendor')) continue;
        const path = resolve(root, name);
        const source = readFileSync(path, 'utf8');
        if (!inside(path) && !source.includes('model-api')) continue;
        for (const [, specifier] of source.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)['"]([^'"]+)['"]/g)) {
            const target = resolve(path, '..', specifier);
            if (inside(path)) assert.ok(inside(target), name + ' imports ' + specifier);
            else if (inside(target)) assert.equal(target, resolve(core, 'index.js'), name);
        }
    }
});
