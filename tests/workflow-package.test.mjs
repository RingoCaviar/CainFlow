import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { buildWorkflowPackage, readWorkflowPackage, stageProjectMedia } from '../js/features/workflow/workflow-package.js';

const bytes = await readFile(new URL('./fixtures/reference-red.png', import.meta.url));
const key = 'media:' + createHash('sha256').update(bytes).digest('hex');
const graph = {
    workflowId: 'sentinel-old', version: '1.3',
    promptAgent: { messages: ['sentinel-chat'] },
    nodes: [
        { id: 'one', type: 'ImageImport', imageImportAssetKey: key, mediaAssetKeys: [key], agentReferenceSource: { historyId: 'sentinel', assetKey: key } },
        { id: 'two', type: 'ImageGenerate', mediaAssetKeys: [key, key], prompt: 'sky',
            url: 'https://private.invalid/sentinel', authorization: 'sentinel', mediaOwnershipTemporaryOwners: [{ ownerId: 'sentinel' }], taskId: 'sentinel', filePath: '/sentinel/image' },
        { id: 'three', type: 'ImageImport', importMode: 'original', fileImport: {
            name: 'source.png', kind: 'image', path: 'C:/sentinel', id: 'b'.repeat(32)
        }, text: 'sentinel' }
    ]
};
const file = await buildWorkflowPackage(graph, async () => new Blob([bytes], { type: 'image/png' }));

test('project packages deduplicate managed content, detach external files and omit local capabilities', async () => {
    const { graph: result, assets } = await readWorkflowPackage(file);
    assert.deepEqual([...assets.keys()], [key]);
    assert.deepEqual(Buffer.from(await assets.get(key).arrayBuffer()), bytes);
    assert.deepEqual(result.nodes[1].mediaAssetKeys, [key, key]);
    assert.equal(result.nodes[1].prompt, 'sky');
    assert.deepEqual(result.nodes[2].fileImport, { name: 'source.png', kind: 'image' });
    assert.doesNotMatch(await file.text(), /sentinel|bbbbbbbbbbbb|private.invalid/);
    await assert.rejects(buildWorkflowPackage(graph, async () => null), /缺失/);
});

test('unsupported versions, unsafe paths, wrong sizes, unmatched manifests and corruption are rejected before staging', async () => {
    const buffer = Buffer.from(await file.arrayBuffer());
    const offset = 44 + buffer.readUInt32BE(8);
    const malformed = change => {
        const manifest = JSON.parse(buffer.subarray(44, offset));
        change(manifest);
        const body = Buffer.from(JSON.stringify(manifest));
        const header = Buffer.from(buffer.subarray(0, 44));
        header.writeUInt32BE(body.length, 8);
        createHash('sha256').update(body).digest().copy(header, 12);
        return new Blob([header, body, buffer.subarray(offset)]);
    };
    for (const change of [
        m => m.version++, m => m.resources[0].path = '../file', m => m.resources[0].size++,
        m => m.resources.push(m.resources[0]), m => m.resources.pop(), m => m.resources[0].type = 'text/html',
        m => m.graph.nodes[0].imageImportAssetKey = 'legacy:elsewhere'
    ]) await assert.rejects(readWorkflowPackage(malformed(change)));
    await assert.rejects(readWorkflowPackage(file.slice(0, -1)));
    await assert.rejects(readWorkflowPackage(new Blob([file, 'x'])));
    await assert.rejects(readWorkflowPackage({ size: 513 * 1024 * 1024 }), /大小/);
    buffer[offset] ^= 1;
    await assert.rejects(readWorkflowPackage(new Blob([buffer])), /校验/);
    buffer[20] ^= 1;
    await assert.rejects(readWorkflowPackage(new Blob([buffer])), /损坏/);
});

test('a failed upload or interrupted publication releases only the new project staging owner', async () => {
    for (const failed of ['quota', 'interrupted', 'success']) {
        const project = await readWorkflowPackage(file);
        project.graph.workflowId = 'fresh';
        const events = [];
        const action = stageProjectMedia(project, {
            putMediaAsset: async (blob, type, owner) => {
                events.push(['upload', type, owner, key]);
                if (failed === 'quota') throw new DOMException('quota', 'QuotaExceededError');
                return { asset_key: key };
            },
            removeMediaReference: async (...args) => events.push(['release', ...args])
        }, async () => {
            events.push('publish');
            if (failed === 'interrupted') throw Error('interrupted');
            return { ok: true };
        });
        if (failed === 'success') await action;
        else await assert.rejects(action, new RegExp(failed));
        assert.equal(events.includes('publish'), failed !== 'quota');
        assert.match(events[0][2], /^migration:fresh:/);
        assert.deepEqual(events.at(-1), ['release', ...events[0].slice(1)]);
    }
});
