import assert from 'node:assert/strict';
import test from 'node:test';
import { commercePreviewPositions, saveEditedImageOutput } from '../js/features/media/image-painter-output.js';

function fixture(type = 'ImageSave') {
    const keys = ['media:a', 'media:b', 'media:a'];
    const images = ['a', 'b', 'a'];
    const node = { id: 'source', type, data: { mediaAssetKeys: keys, imageList: images, imagePromptList: ['1', '2', '3'] } };
    const calls = [];
    const save = overrides => saveEditedImageOutput({
        node, workflowId: 'workflow', images, keys, index: 2, dataUrl: 'edited',
        isCurrent: () => true,
        pushHistory: () => calls.push(['undo', node.data.mediaAssetKeys]),
        saveWorkflowNodeMediaAsset: async (...args) => {
            calls.push(['save', ...args]);
            return { asset_key: 'media:edit', mediaTemporaryOwnerId: 'owner', mediaOperationId: 'op' };
        },
        cancelWorkflowNodeMediaOperation: async (...args) => calls.push(['cancel', ...args]),
        ...overrides
    });
    return { node, keys, images, save, calls };
}

test('an edit replaces only the selected occurrence and leaves shared inputs and prompts intact', async () => {
    const { node, keys, images, save, calls } = fixture();
    assert.equal(await save(), true);
    assert.deepEqual(calls, [['save', 'edited', 'workflow', 'source'], ['undo', keys]]);
    assert.deepEqual(node.data.mediaAssetKeys, ['media:a', 'media:b', 'media:edit']);
    assert.deepEqual(node.data.imageList, ['a', 'b', 'edited']);
    assert.deepEqual(node.data.imagePromptList, ['1', '2', '3']);
    assert.equal(node.imagePreviewIndex, 2);
    assert.deepEqual(node.data.mediaOwnershipTemporaryOwners, [{ ownerId: 'owner', assetKeys: ['media:edit'] }]);
    assert.deepEqual(keys, ['media:a', 'media:b', 'media:a']);
    assert.deepEqual(images, ['a', 'b', 'a']);
});

test('failed storage or a replaced node leaves the previous result and undo history intact', async () => {
    const { node, save, calls } = fixture();
    const original = structuredClone(node);
    assert.equal(await save({ saveWorkflowNodeMediaAsset: async () => null }), false);
    let current = true;
    assert.equal(await save({ isCurrent: () => current, saveWorkflowNodeMediaAsset: async () => {
        current = false;
        return { asset_key: 'media:edit', mediaOperationId: 'op' };
    } }), false);
    assert.deepEqual(calls, [['cancel', 'workflow', 'source', 'op']]);
    assert.deepEqual(node, original);
});

test('an inline batch persists in order on the first edit and only the edited asset changes next time', async () => {
    const { node, save, calls } = fixture('ImagePreview');
    delete node.data.mediaAssetKeys;
    assert.equal(await save({ keys: [], saveWorkflowNodeMediaAssets: async images => {
        assert.deepEqual(images, ['a', 'b', 'edited']);
        return images.map(image => ({ asset_key: 'media:' + image }));
    } }), true);
    assert.deepEqual(node.data.mediaAssetKeys, ['media:a', 'media:b', 'media:edited']);
    assert.equal(await save({ keys: node.data.mediaAssetKeys, images: node.data.imageList, index: 0 }), true);
    assert.deepEqual(node.data.mediaAssetKeys, ['media:edit', 'media:b', 'media:edited']);
    assert.equal(node.data.imageAssetKey, 'media:edit');
    assert.equal(calls.filter(([action]) => action === 'undo').length, 2);
});

test('processing nodes keep their single-image representation after an edit', async () => {
    for (const type of ['ImageResize', 'ColorReset', 'ImageCompare']) {
        const { node, save } = fixture(type);
        assert.equal(await save({ images: ['a'], keys: ['media:a'], index: 0 }), true);
        assert.equal(node.data.imageList, undefined);
        assert.equal(node.imageData, 'edited');
        assert.equal(node.data.image, 'edited');
        assert.deepEqual(node.data.mediaAssetKeys, ['media:edit']);
        assert.equal(node.editedImageOutput, 'media:edit');
    }
});

test('a compact generation preview keeps the durable positions of missing originals', async () => {
    const { node, save } = fixture('ImageGenerate');
    node.data.imageList = ['b', 'a'];
    node.data.mediaIntegrity = { missingItems: [{ position: 0 }] };
    node.data.concurrentRequestStatus = { requests: [{}, { resultIndex: 0 }, { resultIndex: 1 }] };
    node.imageGenerationRequestImages = ['', 'a', 'b'];
    assert.equal(await save({ images: ['b', 'a'], positions: [1, 2], index: 0 }), true);
    assert.deepEqual(node.data.mediaAssetKeys, ['media:a', 'media:edit', 'media:a']);
    assert.deepEqual(node.imageGenerationRequestImages, ['', 'a', 'edited']);
    assert.equal(node.imagePreviewIndex, 1);
    assert.equal(node.data.imageCount, 3);
    assert.equal(node.data.imageList, undefined);
    assert.deepEqual(node.data.mediaIntegrity.missingItems, [{ position: 0 }]);
});

test('a commerce cover updates its own shot even when it is not the first output', async () => {
    const { node, keys, save } = fixture('ECommerceImageSet');
    node.data.commerceImageSet = { results: [{ assetKey: 'media:a' }, { assetKey: 'media:b' }, { assetKey: 'media:a' }] };
    const images = ['https://local.test/api/storage/assets/media%3Ab'];
    assert.equal(await save({ images, index: 0, positions: commercePreviewPositions(keys, images) }), true);
    assert.deepEqual(node.data.mediaAssetKeys, ['media:a', 'media:edit', 'media:a']);
    assert.deepEqual(node.data.imageList, ['a', 'edited', 'a']);
    assert.equal(node.data.commerceImageSet.results[1].assetKey, 'media:edit');
});
