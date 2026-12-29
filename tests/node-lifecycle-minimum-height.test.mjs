import assert from 'node:assert/strict';
import test from 'node:test';

import { createNodeLifecycleApi } from '../js/nodes/node-lifecycle.js';
import { createNodeSerializer } from '../js/nodes/node-serializer.js';
import { imageGenerateNode } from '../js/nodes/types/image-generate.js';

function createClassList(...names) {
    const values = new Set(names);
    return { contains: (name) => values.has(name) };
}

function createStyle(values = {}) {
    return {
        display: 'block',
        visibility: 'visible',
        flexDirection: 'column',
        font: '11px sans-serif',
        fontSize: '11px',
        fontFamily: 'sans-serif',
        ...values,
        getPropertyValue(property) {
            return this[property] ?? this[property.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] ?? '0';
        }
    };
}

function createLayoutFixture() {
    const textarea = {
        tagName: 'TEXTAREA',
        style: { height: '120px' },
        classList: createClassList(),
        children: [],
        offsetParent: {},
        matches: () => false,
        computedStyle: createStyle({ minHeight: '72px', height: '120px' })
    };
    const actions = {
        tagName: 'DIV',
        style: {},
        classList: createClassList('image-node-run-actions'),
        children: [],
        offsetHeight: 48,
        scrollHeight: 48,
        offsetParent: {},
        matches: () => false,
        computedStyle: createStyle()
    };
    const body = {
        tagName: 'DIV',
        style: {},
        classList: createClassList('node-body'),
        children: [textarea, actions],
        offsetParent: {},
        matches: () => false,
        querySelector: () => null,
        querySelectorAll: (selector) => selector === 'textarea, .chat-response-area' ? [textarea] : [],
        get offsetHeight() {
            return Number.parseFloat(textarea.style.height) + 48 + 8 + 18;
        },
        get scrollHeight() {
            return this.offsetHeight;
        },
        computedStyle: createStyle({
            display: 'flex',
            flexDirection: 'column',
            gap: '8px',
            paddingTop: '8px',
            paddingBottom: '10px'
        })
    };
    const element = {
        style: { width: '410px', height: '146px' },
        classList: createClassList('node', 'node-generate'),
        querySelector(selector) {
            if (selector === '.node-body') return body;
            return null;
        }
    };
    return { element, textarea };
}

test('saved textarea height contributes to the generation node minimum height', () => {
    const originalGetComputedStyle = globalThis.getComputedStyle;
    globalThis.getComputedStyle = (element) => element.computedStyle;
    try {
        const { element, textarea } = createLayoutFixture();
        const node = { id: 'image-1', type: 'ImageGenerate', el: element, minHeight: 0 };
        const state = { nodes: new Map([[node.id, node]]) };
        const documentRef = {
            defaultView: { setTimeout, clearTimeout, requestAnimationFrame: (callback) => callback() },
            createElement: () => ({ getContext: () => null })
        };
        const lifecycle = createNodeLifecycleApi({
            state,
            nodeConfigs: {
                ImageGenerate: { defaultWidth: 410, minWidth: 360, minHeight: 60, contentSized: true }
            },
            documentRef
        });

        assert.equal(lifecycle.getNodeMinimumSize(node).minHeight, 194);
        assert.equal(textarea.style.height, '120px');
    } finally {
        globalThis.getComputedStyle = originalGetComputedStyle;
    }
});

test('creating an image generation node completes its initial serialization', () => {
    const children = [];
    const nodesLayer = {
        children,
        appendChild(element) {
            element.parentElement = this;
            children.push(element);
        }
    };
    const documentRef = {
        defaultView: { setTimeout: () => 0, clearTimeout: () => {} },
        createElement: () => ({
            style: {},
            dataset: {},
            classList: { add() {}, remove() {}, contains: () => false, toggle() {} },
            querySelector: () => null,
            querySelectorAll: () => [],
            addEventListener() {},
            remove() {
                const index = children.indexOf(this);
                if (index >= 0) children.splice(index, 1);
            }
        }),
        getElementById: (id) => id === 'nodes-layer' ? nodesLayer : null,
        querySelectorAll: () => []
    };
    const state = {
        nodes: new Map(), connections: [], selectedNodes: new Set(),
        nodeDefaults: {}, canvas: { zoom: 1, x: 0, y: 0 }
    };
    const serializer = createNodeSerializer({ state, documentRef });
    const lifecycle = createNodeLifecycleApi({
        state,
        nodeConfigs: {
            ImageGenerate: { title: '图片生成', cssClass: 'node-generate', defaultWidth: 410, defaultHeight: 320 }
        },
        createNodeMarkup: () => '<div></div>',
        nodesLayer,
        generateId: () => 'image-created',
        getImageAsset: async () => null,
        saveImageAsset: async () => false,
        bindNodeInteractions: () => serializer.serializeNodes(),
        pushHistory: () => {}, scheduleSave: () => {}, showToast: () => {},
        updateAllConnections: () => {}, updatePortStyles: () => {},
        getCacheSidebarActive: () => false, updateCacheUsage: () => {},
        documentRef
    });

    assert.equal(lifecycle.addNode('ImageGenerate', 10, 20), 'image-created');
    assert.equal(state.nodes.has('image-created'), true);
});

test('serializing a previous transient image generation node excludes stale asset keys', () => {
    const node = {
        id: 'current-generate', type: 'ImageGenerate', x: 0, y: 0, enabled: true,
        data: { imageResultPersistence: 'transient', imageAssetKey: 'stale-generate', imageAssetReady: true, imageCount: 1 },
        el: { classList: { contains: () => false } }
    };
    const serializer = createNodeSerializer({
        state: { nodes: new Map([[node.id, node]]), connections: [], canvas: { x: 0, y: 0 } },
        documentRef: { getElementById: () => null, querySelectorAll: () => [] }
    });

    const [serialized] = serializer.serializeNodes();

    assert.equal(serialized.imageResultPersistence, 'transient');
    assert.equal(serialized.imageAssetKey, undefined);
    assert.equal(serialized.imageAssetReady, undefined);
});

test('a generated image keeps its asset reference in the saved workflow for restart', () => {
    const node = {
        id: 'generated', type: 'ImageGenerate', x: 0, y: 0, enabled: true,
        data: {
            imageAssetKey: 'media:generated', mediaAssetKeys: ['media:generated'],
            imageAssetReady: true, imageCount: 1
        },
        el: { classList: { contains: () => false } }
    };
    const serializer = createNodeSerializer({
        state: { nodes: new Map([[node.id, node]]), connections: [], canvas: { x: 0, y: 0 } },
        documentRef: { getElementById: () => null, querySelectorAll: () => [] }
    });

    const [saved] = serializer.serializeNodes();
    assert.deepEqual(saved.mediaAssetKeys, ['media:generated']);
    assert.equal(saved.imageAssetKey, 'media:generated');
    assert.equal(saved.imageAssetReady, true);
});

test('reopening a saved image generation node restores its Media asset batch', async () => {
    const children = [];
    const nodesLayer = { children, appendChild(element) { children.push(element); } };
    const documentRef = {
        defaultView: {
            setTimeout: (callback) => { callback(); return 0; },
            clearTimeout() {}, requestAnimationFrame: (callback) => callback()
        },
        createElement: () => ({
            style: {}, dataset: {},
            classList: { add() {}, remove() {}, contains: () => false, toggle() {} },
            querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, remove() {}
        }),
        getElementById: (id) => id === 'nodes-layer' ? nodesLayer : null,
        querySelectorAll: () => []
    };
    const state = {
        nodes: new Map(), connections: [], selectedNodes: new Set(),
        nodeDefaults: {}, canvas: { zoom: 1, x: 0, y: 0 }
    };
    const fetched = [];
    const lifecycle = createNodeLifecycleApi({
        state, nodeConfigs: { ImageGenerate: imageGenerateNode },
        createNodeMarkup: () => '<div></div>', nodesLayer, generateId: () => 'generated',
        getImageAsset: async (key) => {
            fetched.push(key);
            return key === 'media:first' ? 'data:image/png;base64,AAAA' : 'data:image/png;base64,BBBB';
        },
        getImageAssetList: async () => [], saveImageAsset: async () => true,
        bindNodeInteractions: () => {}, pushHistory: () => {}, scheduleSave: () => {},
        showToast: () => {}, updateAllConnections: () => {}, updatePortStyles: () => {},
        getCacheSidebarActive: () => false, updateCacheUsage: () => {}, documentRef
    });
    lifecycle.addNode('ImageGenerate', 0, 0, {
        id: 'generated', imageAssetKey: 'media:first',
        mediaAssetKeys: ['media:first', 'media:second'], imageAssetReady: true, imageCount: 2
    }, true);
    await lifecycle.waitForImageRestores();

    assert.deepEqual(fetched, ['media:first', 'media:second']);
    assert.deepEqual(state.nodes.get('generated').data.imageList, [
        'data:image/png;base64,AAAA', 'data:image/png;base64,BBBB'
    ]);
});

test('a legacy image generation asset remains restorable after its persistence policy became transient', async () => {
    const children = [];
    const nodesLayer = { children, appendChild(element) { children.push(element); } };
    const documentRef = {
        defaultView: {
            setTimeout: (callback) => { callback(); return 0; },
            clearTimeout() {},
            requestAnimationFrame: (callback) => callback()
        },
        createElement: () => ({
            style: {}, dataset: {},
            classList: { add() {}, remove() {}, contains: () => false, toggle() {} },
            querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, remove() {}
        }),
        getElementById: (id) => id === 'nodes-layer' ? nodesLayer : null,
        querySelectorAll: () => []
    };
    const state = {
        nodes: new Map(), connections: [], selectedNodes: new Set(),
        nodeDefaults: {}, canvas: { zoom: 1, x: 0, y: 0 }
    };
    const restoredKeys = [];
    const lifecycle = createNodeLifecycleApi({
        state,
        nodeConfigs: {
            ImageGenerate: { title: '图片生成', cssClass: 'node-generate', defaultWidth: 410, defaultHeight: 320,
                capabilities: ['imageResult', 'canonicalImages'] }
        },
        createNodeMarkup: () => '<div></div>', nodesLayer, generateId: () => 'legacy-generate',
        getImageAssetList: async (key) => { restoredKeys.push(key); return ['data:image/png;base64,AAAA']; },
        getImageAsset: async () => 'data:image/png;base64,AAAA', saveImageAsset: async () => true,
        saveImageAssetList: async () => true, bindNodeInteractions: () => {}, pushHistory: () => {},
        scheduleSave: () => {}, showToast: () => {}, updateAllConnections: () => {}, updatePortStyles: () => {},
        getCacheSidebarActive: () => false, updateCacheUsage: () => {}, documentRef
    });

    lifecycle.addNode('ImageGenerate', 0, 0, {
        id: 'legacy-generate', imageAssetKey: 'legacy-generate', imageAssetReady: true,
        imageMemoryReleased: true, imageCount: 1
    }, true);
    await lifecycle.waitForImageRestores();

    assert.deepEqual(restoredKeys, ['legacy-generate']);
    assert.deepEqual(state.nodes.get('legacy-generate').data.imageList, ['data:image/png;base64,AAAA']);
    assert.equal(state.nodes.get('legacy-generate').data.imageAssetKey, 'legacy-generate');
});

test('a transient image generation record never restores a stale asset key', async () => {
    const children = [];
    const nodesLayer = { children, appendChild(element) { children.push(element); } };
    const documentRef = {
        defaultView: {
            setTimeout: (callback) => { callback(); return 0; },
            clearTimeout() {}, requestAnimationFrame: (callback) => callback()
        },
        createElement: () => ({
            style: {}, dataset: {},
            classList: { add() {}, remove() {}, contains: () => false, toggle() {} },
            querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, remove() {}
        }),
        getElementById: (id) => id === 'nodes-layer' ? nodesLayer : null,
        querySelectorAll: () => []
    };
    const state = {
        nodes: new Map(), connections: [], selectedNodes: new Set(),
        nodeDefaults: {}, canvas: { zoom: 1, x: 0, y: 0 }
    };
    const restoredKeys = [];
    const lifecycle = createNodeLifecycleApi({
        state,
        nodeConfigs: {
            ImageGenerate: { title: '图片生成', cssClass: 'node-generate', defaultWidth: 410, defaultHeight: 320,
                capabilities: ['imageResult', 'canonicalImages'] }
        },
        createNodeMarkup: () => '<div></div>', nodesLayer, generateId: () => 'transient-generate',
        getImageAssetList: async (key) => { restoredKeys.push(key); return ['data:image/png;base64,AAAA']; },
        getImageAsset: async () => 'data:image/png;base64,AAAA', saveImageAsset: async () => true,
        saveImageAssetList: async () => true, bindNodeInteractions: () => {}, pushHistory: () => {},
        scheduleSave: () => {}, showToast: () => {}, updateAllConnections: () => {}, updatePortStyles: () => {},
        getCacheSidebarActive: () => false, updateCacheUsage: () => {}, documentRef
    });

    lifecycle.addNode('ImageGenerate', 0, 0, {
        id: 'transient-generate', imageResultPersistence: 'transient',
        imageAssetKey: 'stale-generate', imageAssetReady: true, imageCount: 1
    }, true);
    await lifecycle.waitForImageRestores();

    assert.deepEqual(restoredKeys, []);
    assert.equal(state.nodes.get('transient-generate').data.imageAssetKey, undefined);
});

test('restoring a video generation node exposes its local Media asset to connected save nodes', () => {
    const children = [];
    const nodesLayer = {
        children,
        appendChild(element) { children.push(element); }
    };
    const documentRef = {
        defaultView: { setTimeout: () => 0, clearTimeout: () => {} },
        createElement: () => ({
            style: {}, dataset: {},
            classList: { add() {}, remove() {}, contains: () => false, toggle() {} },
            querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, remove() {}
        }),
        getElementById: (id) => id === 'nodes-layer' ? nodesLayer : null,
        querySelectorAll: () => []
    };
    const state = {
        nodes: new Map(), connections: [], selectedNodes: new Set(),
        nodeDefaults: {}, canvas: { zoom: 1, x: 0, y: 0 }
    };
    const lifecycle = createNodeLifecycleApi({
        state,
        nodeConfigs: {
            VideoGenerate: { title: '视频生成', cssClass: 'node-generate', defaultWidth: 410, defaultHeight: 320 }
        },
        createNodeMarkup: () => '<div></div>', nodesLayer, generateId: () => 'video-restored',
        getImageAsset: async () => null, saveImageAsset: async () => false,
        bindNodeInteractions: () => {}, pushHistory: () => {}, scheduleSave: () => {}, showToast: () => {},
        updateAllConnections: () => {}, updatePortStyles: () => {},
        getCacheSidebarActive: () => false, updateCacheUsage: () => {}, documentRef
    });

    lifecycle.addNode('VideoGenerate', 0, 0, {
        id: 'video-restored', videoId: 'result-1', videoAssetKey: 'media:abc', videoStatus: 'completed'
    }, true);

    assert.equal(state.nodes.get('video-restored').data.video.assetKey, 'media:abc');
});

test('deleting restored image batches does not give the undo snapshot disk ownership', async () => {
    const children = [];
    const nodesLayer = { children, appendChild(element) { children.push(element); } };
    const documentRef = {
        defaultView: { setTimeout: () => 0, clearTimeout: () => {} },
        createElement: () => ({
            style: {}, dataset: {},
            classList: { add() {}, remove() {}, contains: () => false, toggle() {} },
            querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, remove() {}
        }),
        getElementById: (id) => id === 'nodes-layer' ? nodesLayer : null,
        querySelectorAll: () => []
    };
    const state = { nodes: new Map(), connections: [], selectedNodes: new Set(), nodeDefaults: {}, canvas: { zoom: 1, x: 0, y: 0 } };
    const released = [];
    const protectedForUndo = [];
    const removedNodeBatches = [];
    const lifecycle = createNodeLifecycleApi({
        state,
        nodeConfigs: { ImageGenerate: { title: '图片生成', cssClass: 'node-generate', defaultWidth: 410, defaultHeight: 320 } },
        createNodeMarkup: () => '<div></div>', nodesLayer, generateId: () => 'batch-restored',
        getImageAsset: async (key) => `data:${key}`, saveImageAsset: async () => false,
        bindNodeInteractions: () => {}, pushHistory: () => 'workflow-1:undo-1', scheduleSave: () => {}, showToast: () => {},
        updateAllConnections: () => {}, updatePortStyles: () => {}, getCacheSidebarActive: () => false, updateCacheUsage: () => {},
        getActiveWorkflowId: () => 'workflow-1',
        referenceMediaAsset: async (...args) => { protectedForUndo.push(args); return true; },
        onNodesRemoved: (ids) => { assert.ok(ids.every((id) => !state.nodes.has(id))); removedNodeBatches.push(ids); },
        removeMediaReference: async (...args) => { released.push(args); return true; },
        documentRef
    });

    lifecycle.addNode('ImageGenerate', 0, 0, {
        id: 'batch-restored', mediaAssetKeys: ['media:first', 'media:second', 'media:first'], imageCount: 3
    }, true);

    assert.deepEqual(state.nodes.get('batch-restored').data.mediaAssetKeys, ['media:first', 'media:second', 'media:first']);
    await lifecycle.removeNode('batch-restored');
    assert.deepEqual(removedNodeBatches, [['batch-restored']]);
    assert.deepEqual(protectedForUndo, []);
    assert.deepEqual(released, []);
});

test('reopening a node restores Missing Media asset state without Node execution failure', () => {
    const children = [];
    const nodesLayer = { children, appendChild(element) { children.push(element); } };
    const documentRef = {
        defaultView: { setTimeout: () => 0, clearTimeout: () => {} },
        createElement: () => ({
            style: {}, dataset: {}, classList: { add() {}, remove() {}, contains: () => false, toggle() {} },
            querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, remove() {}
        }),
        getElementById: (id) => id === 'nodes-layer' ? nodesLayer : null,
        querySelectorAll: () => []
    };
    const state = { nodes: new Map(), connections: [], selectedNodes: new Set(), nodeDefaults: {}, canvas: { zoom: 1, x: 0, y: 0 } };
    const lifecycle = createNodeLifecycleApi({
        state,
        nodeConfigs: { ImageGenerate: { title: '图片生成', cssClass: 'node-generate', defaultWidth: 410, defaultHeight: 320 } },
        createNodeMarkup: () => '<div></div>', nodesLayer, generateId: () => 'reopened',
        getImageAsset: async () => null, saveImageAsset: async () => false,
        bindNodeInteractions: () => {}, pushHistory: () => {}, scheduleSave: () => {}, showToast: () => {},
        updateAllConnections: () => {}, updatePortStyles: () => {}, getCacheSidebarActive: () => false,
        updateCacheUsage: () => {}, documentRef
    });
    const mediaIntegrity = {
        state: 'missing', mediaType: 'image', ownerType: 'workflow-node', itemCount: 2,
        missingItems: [{ position: 1, assetKey: 'media:missing', workflowId: 'wf', nodeId: 'reopened' }]
    };

    lifecycle.addNode('ImageGenerate', 0, 0, {
        id: 'reopened', mediaAssetKeys: ['media:present', 'media:missing'], mediaIntegrity, isFailed: true
    }, true);
    const reopened = state.nodes.get('reopened');
    assert.deepEqual(reopened.data.mediaAssetKeys, ['media:present', 'media:missing']);
    assert.deepEqual(reopened.data.mediaIntegrity, mediaIntegrity);
    assert.equal(reopened.isFailed, false);
});


test('local saves keep only the bounded, sanitized reason and clear it on retry', () => {
    const node = { id: 'failed', type: 'ImageGenerate', data: {}, x: 0, y: 0,
        el: { classList: createClassList() }, isFailed: true,
        executionFailure: { inputPort: 'image', message: '请求失败 token=test-private ' + 'x'.repeat(5000), headers: 'private' } };
    const serializer = createNodeSerializer({ state: { nodes: new Map([[node.id, node]]), connections: [], canvas: {} },
        documentRef: { getElementById: () => null, querySelectorAll: () => [] } });
    const [saved] = serializer.serializeNodes();
    assert.equal(saved.isFailed, true);
    assert.equal(saved.executionFailure.inputPort, 'image');
    assert.match(saved.executionFailure.message, /请求失败/);
    assert.doesNotMatch(JSON.stringify(saved), /test-private|headers/);
    assert.ok(saved.executionFailure.message.length <= 4096);
    node.isFailed = false;
    assert.equal(serializer.serializeNodes()[0].executionFailure, undefined);
});

test('an unmounted image-generation form preserves its effective parameters in the saved workflow', () => {
    const node = { id: 'unmounted', type: 'ImageGenerate', x: 15, y: 30, apiConfigId: 'image', providerId: 'provider',
        data: { apiConfigId: 'image', providerId: 'provider', prompt: 'saved winter scene', aspect: '3:2', resolution: 'custom',
            customWidth: '1536', customHeight: '1024', quality: 'high', moderation: 'low', background: 'transparent',
            search: true, generationCount: 2, advancedExpanded: true, protocolParams: { systemPrompt: 'keep subject', seed: '42' } },
        el: { classList: { contains: () => false } } };
    const serializer = createNodeSerializer({ state: { nodes: new Map([[node.id, node]]), connections: [], canvas: { x: 0, y: 0 } },
        documentRef: { getElementById: () => null, querySelectorAll: () => [] } });
    const [saved] = serializer.serializeNodes();
    assert.deepEqual(Object.fromEntries(['apiConfigId','providerId','prompt','aspect','resolution','customWidth','customHeight',
        'quality','moderation','background','search','generationCount','advancedExpanded','protocolParams'].map(key => [key, saved[key]])), {
        apiConfigId: 'image', providerId: 'provider', prompt: 'saved winter scene', aspect: '3:2', resolution: 'custom',
        customWidth: '1536', customHeight: '1024', quality: 'high', moderation: 'low', background: 'transparent',
        search: true, generationCount: 2, advancedExpanded: true, protocolParams: { systemPrompt: 'keep subject', seed: '42' }
    });
});
