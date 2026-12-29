import test from 'node:test';
import assert from 'node:assert/strict';
import { readWorkflowJson, shareWorkflowJson } from '../js/features/workflow/workflow-json.js';

test('JSON exchange strips local capabilities recursively without editing the active workflow', () => {
    const data = { version: '1.3', providers: [{ apikey: 'private' }], nodes: [
        { id: 'n', type: 'Future', data: { temperature: 0.7, max_tokens: 4200, headers: { Authorization: 'private' },
            modelApiKey: 'private', url: 'https://example.test/path?X-Amz-Signature=private',
            paths: ['C:/private', '/home/private', 'file:///private', 'blob:private', '/api/storage/private'],
            images: ['https://example.test/image.png'], authorization: 'private' } },
        { id: 'f', type: 'ImageImport', importMode: 'original', data: { text: 'private',
            fileImport: { id: 'a'.repeat(32), name: 'name.txt', kind: 'text', path: 'private' } } }
    ] };
    data.nodes[0].isFailed = true;
    data.nodes[0].executionFailure = { message: 'private reason' };
    const exported = shareWorkflowJson(data);
    assert.equal('isFailed' in exported.nodes[0], false);
    assert.equal(data.nodes[0].executionFailure.message, 'private reason');
    assert.doesNotMatch(JSON.stringify(exported), /private|a{32}/);
    assert.equal(exported.nodes[0].data.temperature, 0.7);
    assert.equal(exported.nodes[0].data.max_tokens, 4200);
    assert.deepEqual(exported.nodes[0].data.images, ['https://example.test/image.png']);
    assert.deepEqual(exported.nodes[1].fileImport, { name: 'name.txt', kind: 'text' });
    assert.equal(data.nodes[1].data.text, 'private');
    assert.deepEqual(readWorkflowJson(JSON.stringify(data)), exported);
});

test('rejects invalid graphs before legacy migration can turn them into empty drafts', () => {
    const node = { id: 'n', type: 'Text' };
    for (const data of [null, {}, { nodes: {} }, { nodes: [null] }, { nodes: [node, node] },
        { nodes: [], groups: [{ id: 'same' }], notes: [{ id: 'same' }] },
        { nodes: [], groups: [{ id: 'same' }, { id: 'same' }] },
        { nodes: [], notes: [{ id: 'same' }, { id: 'same' }] },
        { version: '99.0', nodes: [] }, { nodes: [], groups: [null] }, { nodes: [node], canvas: { zoom: -1 } },
        { nodes: [node], connections: [{ from: { nodeId: 'n', port: 'text' }, to: { nodeId: 'missing', port: 'text' } }] }]) {
        assert.throws(() => readWorkflowJson(JSON.stringify(data)), /无效/);
    }
    assert.deepEqual(readWorkflowJson('{"nodes":[]}').nodes, []);
});

test('slash commands in text and prompts survive import and re-export without exposing local paths', () => {
    const raw = { nodes: [{ id: 'input', type: 'Text', text: '/imagine a sunset', prompt: '/画 山与海',
        data: { negativePrompt: '/avoid haze', path: '/Private Files', image: '/Users/me/file.png',
            text: '/Private Files/me/photo.jpg', prompt: '/home/user/private.txt' } }] };
    const graph = shareWorkflowJson(readWorkflowJson(JSON.stringify(raw)));
    assert.equal(graph.nodes[0].text, '/imagine a sunset');
    assert.equal(graph.nodes[0].prompt, '/画 山与海');
    assert.deepEqual(graph.nodes[0].data, {
        negativePrompt: '/avoid haze', path: '', image: '', text: '', prompt: ''
    });
});
