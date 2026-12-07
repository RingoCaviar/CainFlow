import test from 'node:test';
import assert from 'node:assert/strict';
import { createReferenceImageCatalog } from '../js/features/media/reference-image-catalog.js';
import { createDiskStorageApi } from '../js/services/storage-disk.js';
import { createPromptAgentReferenceSource } from '../js/features/prompt-agent/prompt-agent-reference-source.js';
import { startHistoryImageDrag } from '../js/features/history/history-reference.js';
import { registerPromptImageMention, resolvePromptImageMentions } from '../js/nodes/prompt-image-mentions.js';
import { createPromptAgentNodeAdapter } from '../js/features/prompt-agent/prompt-agent-node-adapter.js';

const red = 'data:image/png;base64,cmVk';
const blue = 'data:image/png;base64,Ymx1ZQ==';
const yellow = 'data:image/png;base64,eWVsbG93';
const remote = 'https://example.invalid/reference.png';
const stateFor = (nodes, connections = []) => ({ nodes: new Map(nodes.map(node => [node.id, node])), connections });
const edge = (id, from, to, port, order) => ({ id, from: { nodeId: from, port: 'image' }, to: { nodeId: to, port }, order });

test('dragging a history card carries the displayed version even when its path now contains a new image', async () => {
    const state = stateFor([]), fields = new Map();
    const event = { dataTransfer: { setData: (name, value) => fields.set(name, value) } };
    const getEntry = async () => ({ fileVersion: 'new', image: blue });
    startHistoryImageDrag(event, state, { dataset: { id: '42', fileVersion: 'old' } }, getEntry);
    assert.equal(await state.draggedHistoryImage.readImage(), '');
    const candidate = { historyId: fields.get('application/x-cainflow-history-image'),
        historyVersion: fields.get('application/x-cainflow-history-version') };
    assert.deepEqual(candidate, { historyId: '42', historyVersion: 'old' });
    const agent = createPromptAgentReferenceSource({ state, getHistoryEntry: getEntry });
    await assert.rejects(agent.importReference(candidate, { isCurrent: () => true }), /重新选择/);
});

for (const change of ['replaced', 'deleted']) {
    test(`canvas and Agent reject a history image ${change} during original conversion`, async t => {
        const original = { id: 7, fileUrl: '/api/storage/library/7/file', mediaType: 'image', fileVersion: '3:10:original' };
        let current = original;
        const readers = [];
        let ready;
        const converting = new Promise(resolve => { ready = resolve; });
        const previous = globalThis.FileReader;
        t.after(() => { if (previous) globalThis.FileReader = previous; else delete globalThis.FileReader; });
        globalThis.FileReader = class {
            readAsDataURL() {
                readers.push(() => { this.result = red; this.onload(); });
                if (readers.length === 2) ready();
            }
        };
        t.mock.method(globalThis, 'fetch', async (url, options) => {
            if (url.endsWith('/file')) {
                assert.equal(options.headers['X-Media-Version'], original.fileVersion);
                return new Response(new Blob(['red'], { type: 'image/png' }));
            }
            // During a stamp collision ordinary metadata still describes the old file.
            const verified = options.headers?.['X-Media-Version'] === original.fileVersion;
            const item = verified ? current : original;
            return Response.json({ item }, { status: item ? 200 : 404 });
        });
        const deps = { state: stateFor([]), getHistoryMetadata: async () => [original], getHistoryEntry: createDiskStorageApi(() => ({})).getHistoryEntry };
        const canvas = createReferenceImageCatalog(deps), agent = createPromptAgentReferenceSource(deps);
        const [mention] = await canvas.getScene(), [attachment] = await agent.listHistory();
        assert.equal(mention.id, attachment.referenceId);
        const reading = Promise.all([canvas.readImage(mention).then(value => assert.equal(value, '')),
            assert.rejects(agent.readHistory(attachment), /重新选择/)]);
        await converting;
        current = change === 'deleted' ? null : { ...original, fileVersion: '3:10:replacement' };
        readers.forEach(finish => finish());
        await reading;
    });
}

function originalReaders() {
    const node = { id: 'local', type: 'ImageImport', fileImport: { id: 'a'.repeat(32), kind: 'image', name: 'image.png' },
        originalImagePreviewUrl: '/api/storage/file-imports/content?workflowId=w&nodeId=local&referenceId=' + 'a'.repeat(32) + '&v=1' };
    const state = { ...stateFor([node]), activeWorkflowId: 'w' };
    const catalog = createReferenceImageCatalog({ state });
    const agent = createPromptAgentNodeAdapter({ state, documentRef: { getElementById: () => null } });
    const [mention] = catalog.getCanvas();
    const [reference] = agent.getSceneReferenceImages();
    assert.equal(mention.sourceId, reference.referenceId);
    return { node, state, catalog, agent, canvasRead: () => catalog.readImage(mention), agentRead: () => agent.readSceneReferenceImage(reference) };
}

test('both original readers reject a rebound file while its previous preview is still mounted', async t => {
    const { node, catalog, agent, canvasRead, agentRead } = originalReaders();
    const [selected] = catalog.getCanvas();
    node.fileImport = { ...node.fileImport, id: 'b'.repeat(32) };
    const fetch = t.mock.method(globalThis, 'fetch', () => { throw Error('unexpected fetch'); });
    assert.deepEqual(catalog.getCanvas(), []);
    assert.deepEqual(agent.getSceneReferenceImages(), []);
    assert.equal(await catalog.readThumbnail(selected), '');
    assert.equal(await canvasRead(), '');
    await assert.rejects(agentRead(), /重新选择/);
    assert.equal(fetch.mock.callCount(), 0);
});

test('both original readers discard in-flight bytes from a replaced same-ID node and allow a later read', async t => {
    const { node, state, canvasRead, agentRead } = originalReaders();
    const pending = [];
    t.mock.method(globalThis, 'fetch', url => url.includes('/info?') ? Promise.resolve(Response.json({ version: '1' }))
        : new Promise(resolve => pending.push(() => resolve(new Response('image')))));
    const previous = globalThis.FileReader;
    t.after(() => { if (previous) globalThis.FileReader = previous; else delete globalThis.FileReader; });
    globalThis.FileReader = class { readAsDataURL() { this.result = red; this.onload(); } };
    const stale = [canvasRead(), agentRead()];
    state.nodes.set(node.id, { ...node });
    assert.equal(pending.length, 2);
    pending.splice(0).forEach(resolve => resolve());
    await Promise.all([stale[0].then(value => assert.equal(value, '')), assert.rejects(stale[1], /重新选择/)]);
    const current = [canvasRead(), agentRead()];
    pending.splice(0).forEach(resolve => resolve());
    assert.equal(await current[0], red);
    assert.equal((await current[1]).dataUrl, red);
    const rebound = [canvasRead(), agentRead()];
    state.nodes.get(node.id).fileImport = { ...node.fileImport, id: 'b'.repeat(32) };
    pending.splice(0).forEach(resolve => resolve());
    await Promise.all([rebound[0].then(value => assert.equal(value, '')), assert.rejects(rebound[1], /重新选择/)]);
});

test('canvas and Agent recheck the original file after decoding and before the preview watcher refreshes', async t => {
    const { canvasRead, agentRead } = originalReaders();
    let current;
    const versions = [];
    t.mock.method(globalThis, 'fetch', async url => {
        if (url.includes('/content?')) return new Response('old pixels');
        versions.push(new URLSearchParams(url.split('?')[1]).get('v'));
        return Response.json({ version: current });
    });
    const previous = globalThis.FileReader;
    t.after(() => { if (previous) globalThis.FileReader = previous; else delete globalThis.FileReader; });
    globalThis.FileReader = class { readAsDataURL() { current = '2'; this.result = red; this.onload(); } };
    current = '1';
    assert.equal(await canvasRead(), '');
    current = '1';
    await assert.rejects(agentRead(), /重新选择/);
    assert.deepEqual(versions, ['1', '1']);
});

test('connected originals and generated images share chat reference numbers in live and saved workflows', async () => {
    const reference = { id: 'b'.repeat(32), kind: 'image', name: 'cover.png' };
    const previewUrl = '/api/storage/file-imports/content?workflowId=w&nodeId=local&referenceId=' + reference.id + '&v=1';
    const local = { id: 'local', type: 'ImageImport', fileImport: reference, originalImagePreviewUrl: previewUrl, fileImportStatus: 'ready' };
    const generated = { id: 'generated', type: 'ImageGenerate', data: { imageList: [red, blue, yellow] } };
    const chat = { id: 'chat', type: 'TextChat' };
    const state = { ...stateFor([local, generated, chat], [
        edge('batch', 'generated', 'chat', 'referenceImages', 2), edge('original', 'local', 'chat', 'referenceImages', 1)
    ]), activeWorkflowId: 'w' };
    const catalog = createReferenceImageCatalog({ state });
    const slots = () => catalog.getUpstream('chat').map(item => [item.sourceNodeId, item.referenceNumber]);
    const expected = [['local', 1], ['generated', 2], ['generated', 3], ['generated', 4]];
    assert.deepEqual(slots(), expected);
    const [first] = catalog.getUpstream('chat');
    assert.equal(first.name, reference.name);
    assert.equal(await catalog.readThumbnail(first), previewUrl);
    delete local.originalImagePreviewUrl;
    local.fileImportStatus = 'missing';
    assert.deepEqual(slots(), [['generated', 1], ['generated', 2], ['generated', 3]]);
    delete local.fileImportStatus;
    assert.deepEqual(slots(), expected, 'a saved run resolves the connected slot without a mounted preview');
});

test('the camera scene candidate uses only its rendered preview, independently of the input photo', async () => {
    const camera = { id: 'camera', type: 'CameraControl', data: { cameraPreviewImage: blue, image: red,
        imageCount: 2, mediaAssetKeys: ['media:input1', 'media:input2'], imagePreviewThumbnail: red } };
    const catalog = createReferenceImageCatalog({ state: stateFor([camera]), getImageAsset: () => assert.fail('camera input read') });
    const [candidate, ...extra] = catalog.getCanvas();
    assert.deepEqual(extra, []);
    assert.equal(await catalog.readImage(candidate), blue);
    assert.equal(await catalog.readThumbnail(candidate), blue);
    camera.data.cameraPreviewImage = '';
    assert.deepEqual(catalog.getCanvas(), []);
});

test('upstream candidates follow connected frame and batch order, excluding missing positions', async () => {
    const frame = { id: 'frame', type: 'ImageImport', importMode: 'url', imageUrl: remote };
    const batch = { id: 'batch', type: 'ImageGenerate', customTitle: '商品图', data: {
        mediaAssetKeys: ['media:a', 'media:b', 'media:c'], imageList: [blue, yellow],
        imagePreviewThumbnail: yellow, mediaIntegrity: { state: 'missing', missingItems: [{ position: 0 }] }
    } };
    const disabled = { id: 'disabled', type: 'ImageImport', enabled: false, data: { image: red } };
    const target = { id: 'target', type: 'VideoGenerate' };
    const state = stateFor([frame, batch, disabled, target], [
        edge('last', 'disabled', 'target', 'referenceImages', 2),
        edge('batch', 'batch', 'target', 'referenceImages', 1),
        edge('first', 'frame', 'target', 'image_1')
    ]);
    const catalog = createReferenceImageCatalog({ state, getImageAsset: async key => key === 'media:b' ? blue : yellow });
    const items = catalog.getUpstream('target');
    assert.deepEqual(items.map(({ connectionId, targetPort, referenceNumber, name, assetKey }) => (
        [connectionId, targetPort, referenceNumber, name, assetKey]
    )), [
        ['first', 'image_1', 1, 'reference.png', undefined],
        ['batch', 'referenceImages', 3, '商品图 · 2', 'media:b'],
        ['batch', 'referenceImages', 4, '商品图 · 3', 'media:c']
    ]);
    assert.equal(items[0].imageUrl, remote);
    assert.equal(await catalog.readImage(items[1]), blue);
    assert.equal(await catalog.readThumbnail(items[1]), blue, 'a batch slot never shows the thumbnail of a different image');
    assert.ok(catalog.getCanvas().some(item => item.id === items[1].sourceId));
});

test('scene candidates include imports, canvas output and directory history without eagerly reading originals', async () => {
    const imported = { id: 'import', type: 'ImageImport', imageImportFileName: 'product.png',
        data: { imageImportAssetKey: 'media:import', imagePreviewThumbnail: red } };
    const derived = { id: 'derived', type: 'ColorReset', colorResetPreviewData: blue };
    const video = { id: 'video', type: 'VideoGenerate', data: { videoAssetKey: 'media:video', mediaAssetKeys: ['media:video'] } };
    const readAssets = [];
    const readHistory = [];
    const catalog = createReferenceImageCatalog({ state: stateFor([imported, derived, video]),
        getHistoryMetadata: async options => {
            assert.equal(options.thumbnailUrls, true);
            return [
                { id: 23, mediaType: 'video', relativePath: 'motion.mp4' },
                { id: 12, mediaType: 'image', relativePath: 'backdrops/studio.png', prompt: '柔和棚拍',
                    thumbUrl: '/api/storage/library/12/thumbnail?v=8:91', fileVersion: '8:91' },
                { id: -8, mediaType: 'image', relativePath: 'old.png', fileUrl: '/api/storage/library/-8/file', fileVersion: '5:20' }
            ];
        },
        getHistoryEntry: async (id, options) => {
            readHistory.push([id, options.fileVersion]);
            return { mediaType: 'image', image: red, fileVersion: id === '12' ? '8:91' : '' };
        },
        getImageAsset: async key => { readAssets.push(key); return red; }
    });
    const [first, second, history, older] = await catalog.getScene();
    assert.deepEqual([first, second, history, older].map(({ kind, name }) => [kind, name]), [
        ['import', 'product.png'], ['canvas', '复位颜色'], ['history', 'studio.png'], ['history', 'old.png']
    ]);
    assert.match(history.searchText, /柔和棚拍/);
    assert.deepEqual(readAssets, []);
    assert.deepEqual(readHistory, []);
    assert.equal(await catalog.readThumbnail(first), red);
    assert.equal(await catalog.readThumbnail(history), '/api/storage/library/12/thumbnail?v=8:91');
    assert.equal(await catalog.readThumbnail(older), '/api/storage/library/-8/file?v=5%3A20');
    assert.deepEqual(readAssets, []);
    assert.deepEqual(readHistory, []);
    assert.equal(await catalog.readImage({ historyId: history.historyId, historyVersion: history.historyVersion }), red);
    assert.deepEqual(readHistory, [['12', '8:91']]);
});

test('reference originals are fenced against replaced files and changed raw node outputs', async () => {
    const raw = { id: 'raw', type: 'ImageGenerate', data: { image: red } };
    const state = stateFor([raw]);
    const catalog = createReferenceImageCatalog({ state,
        getHistoryEntry: async () => ({ mediaType: 'image', image: blue, fileVersion: 'new' }) });
    const [image] = catalog.getCanvas();
    const saved = { sourceNodeId: image.sourceNodeId, sourceImageIndex: image.sourceImageIndex, imageFingerprint: image.imageFingerprint };
    assert.equal(await catalog.readImage(saved), red);
    assert.equal(await catalog.readImage(saved, { state: stateFor([{ ...raw, data: { image: red } }]) }), red);
    raw.data.image = blue;
    assert.equal(await catalog.readImage(saved), '');
    assert.equal(await catalog.readImage(image), '');
    assert.equal(await catalog.readImage({ historyId: '12', historyVersion: 'old' }), '');
});

test('legacy image-list assets resolve the original at each requested position', async () => {
    const node = { id: 'legacy', type: 'ImagePreview', data: { imageAssetKey: 'legacy', imageCount: 2 } };
    const catalog = createReferenceImageCatalog({ state: stateFor([node]), getImageAssetList: async () => [red, blue] });
    assert.equal(await catalog.readImage(catalog.getCanvas()[1]), '');
    const items = await catalog.getScene();
    assert.equal(items.length, 2);
    assert.equal(await catalog.readImage(items[1]), blue);
    assert.equal(await catalog.readImage({ assetKey: items[0].assetKey, legacyAssetIndex: items[0].legacyAssetIndex }), red);
});

test('a legacy batch read discards the returned original if the selected slot changed while loading', async () => {
    const node = { id: 'gen', type: 'ImageGenerate', data: { imageAssetKey: 'batch', imageCount: 2, imageList: [red, blue] } };
    let finish;
    const catalog = createReferenceImageCatalog({ state: stateFor([node]),
        getImageAssetList: () => new Promise(resolve => { finish = resolve; }) });
    const read = catalog.readImage(catalog.getCanvas()[1]);
    node.data.imageList = [blue, red];
    finish([red, blue]);
    assert.equal(await read, '');
});

test('a scene mention of a released legacy batch reuses the matching wired original', async () => {
    const source = { id: 'gen', type: 'ImageGenerate', data: { imageAssetKey: 'batch', imageCount: 2 } };
    const target = { id: 'chat', type: 'TextChat', data: {} };
    const state = stateFor([source, target], [edge('e', 'gen', 'chat', 'referenceImages')]);
    const catalog = createReferenceImageCatalog({ state, getImageAssetList: async () => [red, blue] });
    const selected = (await catalog.getScene())[1];
    const token = registerPromptImageMention(target, selected, '@', { start: 0, end: 1 });
    const result = await resolvePromptImageMentions({ node: target, inputs: { referenceImages: [red, blue] },
        prompts: [token], getUpstream: () => catalog.getUpstream(target.id), readImage: catalog.readImage });
    assert.deepEqual(result.inputs.referenceImages, [red, blue]);
    assert.deepEqual(result.prompts, ['参考图 2']);
});

for (const [change, next] of [['regeneration', [yellow, red]], ['reordering', [blue, red]], ['shortening', [red]]]) {
    test(`legacy batch ${change} rejects the old scene mention and follows the connected position`, async () => {
        const source = { id: 'gen', type: 'ImageGenerate', data: { imageAssetKey: 'batch', imageCount: 2, imageList: [red, blue] } };
        const target = { id: 'chat', type: 'TextChat', data: {} };
        const state = stateFor([source, target], [edge('e', 'gen', 'chat', 'referenceImages')]);
        let stored = [red, blue];
        const catalog = createReferenceImageCatalog({ state, getImageAssetList: async () => stored });
        const upstream = () => catalog.getUpstream(target.id);
        const selected = catalog.getCanvas()[1];
        const range = { start: 0, end: 1 };
        const sceneToken = registerPromptImageMention(target, selected, '@', range);
        const connectedToken = registerPromptImageMention(target, upstream()[1], '@', range);
        const resolve = token => resolvePromptImageMentions({ node: target, inputs: { referenceImages: stored },
            prompts: [token], getUpstream: upstream, readImage: catalog.readImage });
        assert.equal(await catalog.readImage(selected), blue);
        stored = next;
        assert.equal(await catalog.readImage(selected), '', 'stored bytes changed before the live list refreshed');
        await assert.rejects(resolve(sceneToken), /重新选择/);
        Object.assign(source.data, { imageCount: next.length, imageList: next });
        await assert.rejects(resolve(sceneToken), /重新选择/);
        if (next.length === 1) await assert.rejects(resolve(connectedToken), /重新选择/);
        else {
            const result = await resolve(connectedToken);
            assert.equal(result.prompts[0], '参考图 2');
            assert.equal(result.inputs.referenceImages[1], next[1]);
        }
    });
}

test('a history failure keeps canvas resources available and reports that the list is partial', async () => {
    const catalog = createReferenceImageCatalog({ state: stateFor([{ id: 'import', type: 'ImageImport', data: { image: red } }]),
        getHistoryMetadata: async () => { throw new Error('directory unavailable'); } });
    const items = await catalog.getScene();
    assert.equal(items[0].sourceNodeId, 'import');
    assert.match(items.warning, /目录历史读取失败/);
});

test('a saved camera view can be referenced independently of its input image', async () => {
    const camera = { id: 'camera', type: 'CameraControl', data: { image: red, cameraPreviewImage: blue } };
    const catalog = createReferenceImageCatalog({ state: stateFor([camera]) });
    const [image] = catalog.getCanvas();
    assert.equal(image.name, '视角控制 · 视角预览');
    assert.equal(await catalog.readImage(image), blue);
    assert.equal(await catalog.readThumbnail(image), blue);
});

test('a full canvas candidate stops resolving when its node output changes during an asset read', async () => {
    const imported = { id: 'import', type: 'ImageImport', data: { imageImportAssetKey: 'media:before' } };
    let resolveAsset;
    const catalog = createReferenceImageCatalog({ state: stateFor([imported]),
        getImageAsset: () => new Promise(resolve => { resolveAsset = resolve; }) });
    const pending = catalog.readImage(catalog.getCanvas()[0]);
    imported.data.imageImportAssetKey = 'media:after';
    resolveAsset(red);
    assert.equal(await pending, '');
});

test('replaced product reference hides the commerce candidate and prevents reading a prior mention', async () => {
    const photo = { id: 'photo', type: 'ImageImport', data: { mediaAssetKeys: ['media:original'] } };
    const set = { id: 'set', type: 'ECommerceImageSet', data: { mediaAssetKeys: ['media:result'],
        commerceImageSet: { plan: { referenceRevision: 'v1:["media:original"]' } } } };
    const state = stateFor([photo, set], [edge('photo-edge', 'photo', 'set', 'referenceImages', 0)]);
    const catalog = createReferenceImageCatalog({ state, getImageAsset: () => assert.fail('stale result read') });
    const mention = catalog.getCanvas().find(item => item.sourceNodeId === 'set');
    assert.ok(mention);
    photo.data.mediaAssetKeys = ['media:new'];
    assert.equal(catalog.getCanvas().some(item => item.sourceNodeId === 'set'), false);
    assert.equal(await catalog.readImage(mention), '');
    assert.equal(await catalog.readThumbnail({ ...mention, previewUrl: red }), '');
});
