import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { migrateLegacyWorkflowData } from '../js/features/persistence/legacy-node-migration.js';
import { appendMappedConnectionSnapshots } from '../js/canvas/connection-copy-utils.js';
import {
    createContextMenuControllerApi,
    disconnectReferenceImageConnections
} from '../js/features/ui/context-menu-controller.js';
import { serializeConnection } from '../js/canvas/connection-snapshot.js';
import { appendReferenceImages } from '../js/features/execution/execution-data-utils.js';
import { hasRunningEndpoint } from '../js/features/media/utils/ui-state-helpers.js';
import {
    getNextInputConnectionOrder,
    getReferenceImageInputPorts,
    migrateReferenceImageConnections,
    orderInputConnections
} from '../js/nodes/reference-image-ports.js';
import { resolveGenerationInputProjection } from '../js/nodes/generation-input-projection.js';
import { RelayVideoProtocol } from '../js/features/execution/protocols/api6789-video.js';
import { createReferenceImageCatalog } from '../js/features/media/reference-image-catalog.js';
import { createCanvasImageSourceId } from '../js/features/media/reference-image-identity.js';
import { registerPromptImageMention, resolvePromptImageMentions } from '../js/nodes/prompt-image-mentions.js';
import { buildOpenAiVideoRequest, getImageInputKeys } from '../js/features/execution/provider-request-utils.js';

const runnerSource = await readFile(new URL('../js/features/execution/workflow-runner.js', import.meta.url), 'utf8');
const contextMenuSource = await readFile(new URL('../js/features/ui/context-menu-controller.js', import.meta.url), 'utf8');
const indexSource = await readFile(new URL('../index.html', import.meta.url), 'utf8');

test('retired experiments keep saved images in isolated previews without publishing them downstream', () => {
    const original = { nodes: [
        { id: 'empty', type: 'BatchSweep' },
        { id: 'done', type: 'BatchSweep', mediaAssetKeys: ['media:a', 'media:b'] },
        { id: 'out', type: 'ImagePreview' }
    ], groups: [{ nodeIds: ['empty', 'done'] }],
    connections: [{ from: { nodeId: 'done', port: 'image' }, to: { nodeId: 'out', port: 'image' } }] };
    const migrated = migrateLegacyWorkflowData(original);
    assert.deepEqual(migrated.nodes.map(node => node.type), ['ImagePreview', 'ImagePreview']);
    assert.deepEqual(migrated.nodes[0].mediaAssetKeys, ['media:a', 'media:b']);
    assert.equal(migrated.nodes[0].executionMode, 'freeze');
    assert.deepEqual(migrated.groups[0].nodeIds, ['done']);
    assert.equal(migrated.connections.length, 0);
    assert.deepEqual(migrateLegacyWorkflowData(migrated), migrated);
    assert.equal(original.nodes[1].type, 'BatchSweep');
});

test('reference image nodes expose one ordered multi-connection input', () => {
    assert.deepEqual(getReferenceImageInputPorts({}, 'ImageGenerate'), [
        { name: 'referenceImages', type: 'image', label: '参考图', multiple: true }
    ]);
    assert.deepEqual(getReferenceImageInputPorts({}, 'TextChat'), [
        { name: 'referenceImages', type: 'image', label: '参考图', multiple: true }
    ]);
    assert.deepEqual(getReferenceImageInputPorts({}, 'VideoGenerate'), [
        { name: 'image_1', type: 'image', label: '首帧' },
        { name: 'image_2', type: 'image', label: '尾帧' },
        { name: 'referenceImages', type: 'image', label: '参考图', multiple: true }
    ]);
});

test('multi-connection inputs retain order when other input ports are interleaved', () => {
    const connections = [
        { id: 'late', to: { port: 'referenceImages' }, order: 1 },
        { id: 'prompt', to: { port: 'prompt' } },
        { id: 'early', to: { port: 'referenceImages' }, order: 0 }
    ];

    assert.deepEqual(
        orderInputConnections('ImageGenerate', connections).map((connection) => connection.id),
        ['early', 'late', 'prompt']
    );
});

test('next multi-connection order is scoped to one target input', () => {
    const connections = [
        { to: { nodeId: 'target', port: 'referenceImages' }, order: 3 },
        { to: { nodeId: 'other', port: 'referenceImages' }, order: 20 },
        { to: { nodeId: 'target', port: 'prompt' }, order: 30 },
        { to: { nodeId: 'target', port: 'referenceImages' }, order: 7 }
    ];

    assert.equal(getNextInputConnectionOrder(connections, {
        nodeId: 'target',
        port: 'referenceImages'
    }), 8);
});

test('copying a commerce source and target keeps each wired style image assigned to its shot', () => {
    const source = { id: 'newSource', el: { querySelectorAll: () => [{ dataset: { port: 'image' } }] } };
    const target = { id: 'newTarget', type: 'ECommerceImageSet', el: { querySelectorAll: () => [{ dataset: { port: 'styleReferenceImages' } }] },
        data: { commerceImageSet: { styleReferenceTypes: { 'source:old%3Asource:image:0': 'main', 'source:other:image:1': 'feature' } } } };
    const state = { nodes: new Map([[source.id, source], [target.id, target]]), connections: [] };
    const result = appendMappedConnectionSnapshots({ state, idMap: new Map([['old:source', source.id], ['oldTarget', target.id]]),
        internalConnections: [{ id: 'oldWire', from: { nodeId: 'old:source', port: 'image' },
            to: { nodeId: 'oldTarget', port: 'styleReferenceImages' }, type: 'image' }] });
    assert.equal(result.added, 1);
    assert.deepEqual(target.data.commerceImageSet.styleReferenceTypes, { 'source:newSource:image:0': 'main', 'source:other:image:1': 'feature' });
});

test('pasted multi-connections append after the target order while retaining group order', () => {
    const portElement = (port, direction, multiple = false) => ({
        dataset: { port, direction, ...(multiple ? { multiple: 'true' } : {}) }
    });
    const nodeElement = (ports) => ({
        querySelectorAll: (selector) => ports.filter((port) => selector.includes(port.dataset.direction)),
        querySelector: (selector) => ports.find((port) => (
            selector.includes(`data-port="${port.dataset.port}"`) &&
            selector.includes(`data-direction="${port.dataset.direction}"`)
        )) || null,
        classList: { contains: () => false }
    });
    const state = {
        connections: [{
            id: 'existing',
            from: { nodeId: 'existing-source', port: 'image' },
            to: { nodeId: 'target', port: 'referenceImages' },
            type: 'image',
            order: 4
        }],
        nodes: new Map([
            ['new-a', { type: 'ImageImport', el: nodeElement([portElement('image', 'output')]) }],
            ['new-b', { type: 'ImageImport', el: nodeElement([portElement('image', 'output')]) }],
            ['target', { type: 'ImageGenerate', el: nodeElement([portElement('referenceImages', 'input', true)]) }]
        ]),
        runningNodeIds: new Set()
    };

    const result = appendMappedConnectionSnapshots({
        state,
        idMap: new Map([['old-a', 'new-a'], ['old-b', 'new-b'], ['old-target', 'target']]),
        internalConnections: [
            { from: { nodeId: 'old-b', port: 'image' }, to: { nodeId: 'old-target', port: 'referenceImages' }, type: 'image', order: 1 },
            { from: { nodeId: 'old-a', port: 'image' }, to: { nodeId: 'old-target', port: 'referenceImages' }, type: 'image', order: 0 }
        ]
    });

    assert.equal(result.added, 2);
    assert.deepEqual(
        state.connections.slice(1).map((connection) => [connection.from.nodeId, connection.order]),
        [['new-a', 5], ['new-b', 6]]
    );
});

test('reordering reference images preserves the image bound to an existing prompt mention', async () => {
    const images = ['data:image/png;base64,AAAA', 'data:image/png;base64,AAAB'];
    const sources = images.map((image, index) => ({ id: `source-${index}`, type: 'ImageImport', data: { image } }));
    const target = { id: 'target', type: 'ImageGenerate', data: {} };
    const state = {
        nodes: new Map([...sources, target].map(node => [node.id, node])),
        connections: sources.map(({ id }, order) => ({ id: `edge-${id}`, type: 'image', order,
            from: { nodeId: id, port: 'image' }, to: { nodeId: target.id, port: 'referenceImages' } }))
    };
    const catalog = createReferenceImageCatalog({ state });
    const getUpstream = () => catalog.getUpstream(target.id);
    const oldToken = registerPromptImageMention(target, getUpstream()[1], '@', { start: 0, end: 1 });
    assert.equal(oldToken, '@图片2');

    state.connections[0].order = 1;
    state.connections[1].order = 0;
    const prefix = `${oldToken} 和 `;
    const newToken = registerPromptImageMention(target, getUpstream()[1], `${prefix}@`, { start: prefix.length, end: prefix.length + 1 });
    assert.equal(newToken, '@图片(2#2)');
    const result = await resolvePromptImageMentions({ node: target, inputs: { referenceImages: [images[1], images[0]] },
        prompts: [`${prefix}${newToken}`, `旧标记 ${oldToken}#2`], getUpstream });
    assert.deepEqual(result.prompts, ['参考图 1 和 参考图 2', '旧标记 参考图 1#2']);
});

test('pasting nodes into another workflow rebinds copied image mentions to the exact copied source and edge', async () => {
    const image = 'data:image/png;base64,AAAA';
    const node = (id, type, port, direction) => ({ id, type, data: {}, el: {
        dataset: {},
        querySelectorAll: selector => selector.includes(direction) ? [{ dataset: { port } }] : [], classList: { contains: () => false }
    } });
    const source = node('source', 'ImageImport', 'image', 'output');
    source.data.image = image;
    const target = node('target', 'ImageGenerate', 'referenceImages', 'input');
    const connection = { id: 'source-edge', from: { nodeId: source.id, port: 'image' }, to: { nodeId: target.id, port: 'referenceImages' }, type: 'image' };
    const original = { nodes: new Map([[source.id, source], [target.id, target]]), connections: [connection] };
    const catalog = createReferenceImageCatalog({ state: original });
    const range = { start: 0, end: 1 };
    const sceneToken = registerPromptImageMention(target, { ...catalog.getCanvas()[0], workflowId: 'before' }, '@', range);
    const upstreamToken = registerPromptImageMention(target, { ...catalog.getUpstream(target.id)[0], workflowId: 'before' }, '@', range);

    const copiedSource = { ...source, id: 'copied-source' };
    const copiedTarget = { ...target, id: 'copied-target', data: structuredClone(target.data) };
    const copied = { nodes: new Map([[copiedSource.id, copiedSource], [copiedTarget.id, copiedTarget]]), connections: [] };
    const idMap = new Map([[source.id, copiedSource.id], [target.id, copiedTarget.id]]);
    appendMappedConnectionSnapshots({ state: copied, idMap, internalConnections: [connection],
        remapPromptMentions: { fromWorkflowId: 'before', toWorkflowId: 'after' } });
    const copiedCatalog = createReferenceImageCatalog({ state: copied });
    const [scene, upstream] = copiedTarget.data.imagePromptMentions;
    assert.equal(scene.source.workflowId, 'after');
    assert.equal(scene.source.sourceId, createCanvasImageSourceId(copiedSource.id, 'image', 0, scene.source.imageFingerprint));
    assert.equal(scene.source.sourceId, copiedCatalog.getCanvas()[0].id);
    assert.equal(upstream.source.connectionId, copied.connections[0].id);
    assert.equal(target.data.imagePromptMentions[1].source.connectionId, connection.id);
    const resolved = await resolvePromptImageMentions({ node: copiedTarget, workflowId: 'after', inputs: { referenceImages: [image] },
        prompts: [`${sceneToken} 和 ${upstreamToken}`], getUpstream: () => copiedCatalog.getUpstream(copiedTarget.id) });
    assert.deepEqual(resolved, { inputs: { referenceImages: [image] }, prompts: ['参考图 1 和 参考图 1'] });
});

test('pasted multi-connections retain one explicit order across internal and external snapshots', () => {
    const portElement = (port, direction, multiple = false) => ({
        dataset: { port, direction, ...(multiple ? { multiple: 'true' } : {}) }
    });
    const nodeElement = (ports) => ({
        querySelectorAll: (selector) => ports.filter((port) => selector.includes(port.dataset.direction)),
        classList: { contains: () => false }
    });
    const state = {
        connections: [],
        nodes: new Map([
            ['external-source', { type: 'ImageImport', el: nodeElement([portElement('image', 'output')]) }],
            ['new-source', { type: 'ImageImport', el: nodeElement([portElement('image', 'output')]) }],
            ['new-target', { type: 'ImageGenerate', el: nodeElement([portElement('referenceImages', 'input', true)]) }]
        ]),
        runningNodeIds: new Set()
    };

    const result = appendMappedConnectionSnapshots({
        state,
        idMap: new Map([['old-source', 'new-source'], ['old-target', 'new-target']]),
        internalConnections: [{
            from: { nodeId: 'old-source', port: 'image' },
            to: { nodeId: 'old-target', port: 'referenceImages' },
            type: 'image',
            order: 1
        }],
        externalConnections: [{
            from: { nodeId: 'external-source', port: 'image' },
            to: { nodeId: 'old-target', port: 'referenceImages' },
            type: 'image',
            order: 0
        }],
        includeExternalConnections: true
    });

    assert.equal(result.added, 2);
    assert.deepEqual(
        state.connections.map((connection) => [connection.from.nodeId, connection.order]),
        [['external-source', 0], ['new-source', 1]]
    );
});

test('pasting cannot exceed the legacy limit on an unmigrated multi-connection input', () => {
    const portElement = (port, direction, multiple = false) => ({
        dataset: { port, direction, ...(multiple ? { multiple: 'true' } : {}) }
    });
    const nodeElement = (ports) => ({
        querySelectorAll: (selector) => ports.filter((port) => selector.includes(port.dataset.direction)),
        classList: { contains: () => false }
    });
    const existingConnections = Array.from({ length: 64 }, (_, order) => ({
        id: `existing-${order}`,
        from: { nodeId: `existing-source-${order}`, port: 'image' },
        to: { nodeId: 'target', port: 'referenceImages' },
        type: 'image',
        order
    }));
    const state = {
        connections: existingConnections,
        nodes: new Map([
            ['new-source', { type: 'ImageImport', el: nodeElement([portElement('image', 'output')]) }],
            ['target', { type: 'TextChat', el: nodeElement([portElement('referenceImages', 'input', true)]) }]
        ]),
        runningNodeIds: new Set()
    };

    const result = appendMappedConnectionSnapshots({
        state,
        idMap: new Map([['old-source', 'new-source'], ['old-target', 'target']]),
        internalConnections: [{
            from: { nodeId: 'old-source', port: 'image' },
            to: { nodeId: 'old-target', port: 'referenceImages' },
            type: 'image',
            order: 64
        }]
    });

    assert.deepEqual(result, {
        added: 0,
        skipped: 1,
        internalAdded: 0,
        externalAdded: 0,
        internalSkipped: 1,
        externalSkipped: 0
    });
    assert.equal(state.connections.length, 64);
});

test('pasting obeys the active video generation input projection limit', () => {
    const portElement = (port, direction, multiple = false) => ({
        dataset: { port, direction, ...(multiple ? { multiple: 'true' } : {}) }
    });
    const nodeElement = (ports) => ({
        querySelectorAll: (selector) => ports.filter((port) => selector.includes(port.dataset.direction)),
        classList: { contains: () => false }
    });
    const existingConnections = Array.from({ length: 5 }, (_, order) => ({
        id: `existing-${order}`,
        from: { nodeId: `existing-source-${order}`, port: 'image' },
        to: { nodeId: 'target', port: 'referenceImages' },
        type: 'image', order
    }));
    const state = {
        connections: existingConnections,
        nodes: new Map([
            ['new-source', { type: 'ImageImport', el: nodeElement([portElement('image', 'output')]) }],
            ['target', {
                type: 'VideoGenerate',
                generationInputProjection: resolveGenerationInputProjection({
                    protocol: RelayVideoProtocol, modelId: 'kling-o3', taskType: 'video'
                }),
                el: nodeElement([portElement('referenceImages', 'input', true)])
            }]
        ]),
        runningNodeIds: new Set()
    };

    const result = appendMappedConnectionSnapshots({
        state,
        idMap: new Map([['old-source', 'new-source'], ['old-target', 'target']]),
        internalConnections: [{
            from: { nodeId: 'old-source', port: 'image' },
            to: { nodeId: 'old-target', port: 'referenceImages' },
            type: 'image', order: 5
        }]
    });

    assert.equal(result.added, 0);
    assert.equal(result.skipped, 1);
    assert.equal(state.connections.length, 5);
});

test('disconnect-all is blocked while the target runs and records history before mutation', () => {
    const connection = { id: 'ref', to: { nodeId: 'target', port: 'referenceImages' } };
    const state = {
        connections: [connection],
        nodes: new Map([['target', { el: { classList: { contains: () => false } } }]]),
        runningNodeIds: new Set(['target'])
    };
    const events = [];

    assert.deepEqual(disconnectReferenceImageConnections({ state, nodeId: 'target', pushHistory: () => events.push('history') }), {
        disconnected: 0,
        blocked: true
    });
    assert.deepEqual(state.connections, [connection]);
    assert.deepEqual(events, []);

    state.runningNodeIds.clear();
    assert.deepEqual(disconnectReferenceImageConnections({ state, nodeId: 'target', pushHistory: () => events.push('history') }), {
        disconnected: 1,
        blocked: false
    });
    assert.deepEqual(state.connections, []);
    assert.deepEqual(events, ['history']);
});

test('disconnect-all is blocked while any reference image source runs', () => {
    const connection = {
        id: 'ref',
        from: { nodeId: 'source', port: 'image' },
        to: { nodeId: 'target', port: 'referenceImages' }
    };
    const state = {
        connections: [connection],
        nodes: new Map([
            ['source', { el: { classList: { contains: () => false } } }],
            ['target', { el: { classList: { contains: () => false } } }]
        ]),
        runningNodeIds: new Set(['source'])
    };
    const events = [];

    assert.deepEqual(disconnectReferenceImageConnections({
        state,
        nodeId: 'target',
        pushHistory: () => events.push('history')
    }), { disconnected: 0, blocked: true });
    assert.deepEqual(state.connections, [connection]);
    assert.deepEqual(events, []);
});

test('running endpoint detection covers state and rendered node status', () => {
    const connection = {
        from: { nodeId: 'source' },
        to: { nodeId: 'target' }
    };
    const nodes = new Map([
        ['source', { el: { classList: { contains: () => false } } }],
        ['target', { el: { classList: { contains: (name) => name === 'running' } } }]
    ]);
    const state = { runningNodeIds: new Set() };

    assert.equal(hasRunningEndpoint(connection, state, (nodeId) => nodes.get(nodeId)), true);
    nodes.get('target').el.classList.contains = () => false;
    state.runningNodeIds.add('source');
    assert.equal(hasRunningEndpoint(connection, state, (nodeId) => nodes.get(nodeId)), true);
    state.runningNodeIds.clear();
    assert.equal(hasRunningEndpoint(connection, state, (nodeId) => nodes.get(nodeId)), false);
});

test('disconnect-all reports removed topology without requesting a full connection refresh', async () => {
    const menuHandlers = {};
    const contextMenu = {
        addEventListener: (type, handler) => { menuHandlers[type] = handler; },
        classList: { add: () => {} },
        contains: (element) => Boolean(element),
        setAttribute() {},
        querySelectorAll: () => []
    };
    const state = {
        contextMenuNodeId: 'target',
        connections: [{
            id: 'ref',
            from: { nodeId: 'source', port: 'image' },
            to: { nodeId: 'target', port: 'referenceImages' }
        }],
        nodes: new Map([
            ['source', { el: { classList: { contains: () => false } } }],
            ['target', { el: { classList: { contains: () => false } } }]
        ]),
        runningNodeIds: new Set(),
        selectedNodes: new Set()
    };
    const topologyChanges = [];
    let fullRefreshes = 0;
    const api = createContextMenuControllerApi({
        state,
        canvasContainer: { addEventListener: () => {} },
        contextMenu,
        viewportApi: {},
        addNode: () => {},
        runWorkflow: () => {},
        createNodeFromConnectionCandidate: () => {},
        updateAllConnections: () => { fullRefreshes += 1; },
        connectionProjection: {
            topologyChanged: (change) => topologyChanges.push(change),
            nodeGeometryChanged: () => {}
        },
        confirmDisconnect: async options => {
            assert.equal(options.danger, true);
            assert.match(options.message, /断开 1 条参考图连接/);
            return true;
        },
        documentRef: {
            addEventListener: () => {},
            getElementById: () => null,
            querySelectorAll: () => []
        }
    });
    api.initContextMenu();
    const item = {
        id: 'context-menu-disconnect-reference-images',
        dataset: {},
        classList: { contains: () => false },
        getAttribute: () => null
    };

    const disconnect = () => menuHandlers.click({
        target: { closest: () => item },
        button: 0,
        preventDefault: () => {},
        stopPropagation: () => {}
    });

    const pending = disconnect();
    state.connections[0] = { ...state.connections[0] };
    await pending;
    assert.equal(state.connections.length, 1);
    assert.deepEqual(topologyChanges, []);
    await disconnect();
    assert.deepEqual(state.connections, []);
    assert.deepEqual(topologyChanges, [{ nodeIds: ['source', 'target'], connectionIds: ['ref'] }]);
    assert.equal(fullRefreshes, 0);
});

test('connection snapshots preserve valid multi-connection order only', () => {
    const connection = {
        id: 'ref',
        from: { nodeId: 'source', port: 'image' },
        to: { nodeId: 'target', port: 'referenceImages' },
        type: 'image',
        order: '3'
    };
    assert.deepEqual(serializeConnection(connection), { ...connection, order: 3 });
    assert.deepEqual(serializeConnection({ ...connection, order: 'invalid' }), {
        id: 'ref', from: connection.from, to: connection.to, type: 'image'
    });
});

test('reference image accumulation normalizes existing and incoming values in order', () => {
    assert.deepEqual(
        appendReferenceImages(['first'], { images: ['second', 'third'] }, 64),
        ['first', 'second', 'third']
    );
});

test('reference image accumulation rejects values beyond the connection limit', () => {
    assert.throws(
        () => appendReferenceImages(Array.from({ length: 64 }, (_, index) => `image-${index}`), 'overflow', 64),
        /一个参考图接口最多接收 64 张图片/
    );
});

test('legacy numbered reference inputs migrate in order and deduplicate the same source', () => {
    const migrated = migrateLegacyWorkflowData({
        nodes: [
            { id: 'image', type: 'ImageGenerate' },
            { id: 'video', type: 'VideoGenerate' },
            { id: 'a', type: 'ImageImport' },
            { id: 'b', type: 'ImageImport' }
        ],
        connections: [
            { id: 'i2', from: { nodeId: 'b', port: 'image' }, to: { nodeId: 'image', port: 'image_2' }, type: 'image' },
            { id: 'i1', from: { nodeId: 'a', port: 'image' }, to: { nodeId: 'image', port: 'image_1' }, type: 'image' },
            { id: 'dup', from: { nodeId: 'a', port: 'image' }, to: { nodeId: 'image', port: 'image_3' }, type: 'image' },
            { id: 'first', from: { nodeId: 'a', port: 'image' }, to: { nodeId: 'video', port: 'image_1' }, type: 'image' },
            { id: 'ref', from: { nodeId: 'b', port: 'image' }, to: { nodeId: 'video', port: 'image_3' }, type: 'image' }
        ]
    });

    assert.deepEqual(
        migrated.connections.filter((connection) => connection.to.nodeId === 'image').map((connection) => [connection.id, connection.to.port, connection.order]),
        [['i2', 'referenceImages', 1], ['i1', 'referenceImages', 0]]
    );
    assert.equal(migrated.connections.find((connection) => connection.id === 'first').to.port, 'image_1');
    assert.deepEqual(
        migrated.connections.find((connection) => connection.id === 'ref'),
        { id: 'ref', from: { nodeId: 'b', port: 'image' }, to: { nodeId: 'video', port: 'referenceImages' }, type: 'image', order: 0 }
    );
});

test('mixed legacy and canonical references preserve every explicit order and all connection metadata during port migration', () => {
    const connections = [
        { id: 'legacy-ten', from: { nodeId: 'a', port: 'image', slot: { original: 2 } }, to: { nodeId: 'target', port: 'image_10', label: 'ten' }, type: 'image', order: 12, extension: { purpose: 'first source', values: [9, 3] } },
        { id: 'legacy-seven', from: { nodeId: 'b', port: 'image', sourceInfo: ['batch', 1] }, to: { nodeId: 'target', port: 'image_7', data: { keep: true } }, type: 'image', order: 1, extension: { purpose: 'second source' } },
        { id: 'canonical', from: { nodeId: 'c', port: 'image' }, to: { nodeId: 'target', port: 'referenceImages', custom: [4, 5] }, type: 'image', order: 44, extension: { keep: null } }
    ];
    const before = structuredClone(connections);
    const migrated = migrateReferenceImageConnections([{ id: 'target', type: 'ImageGenerate' }], connections);
    assert.deepEqual(migrated.map(edge => [edge.id, edge.to.port, edge.order]), [
        ['legacy-ten', 'referenceImages', 12], ['legacy-seven', 'referenceImages', 1], ['canonical', 'referenceImages', 44]
    ]);
    assert.deepEqual(migrated, before.map(edge => ({ ...edge, to: { ...edge.to, port: 'referenceImages' } })));
    assert.deepEqual(connections, before, 'migration does not mutate the caller-owned graph');
});

test('null and undefined orders retain legacy numbered-port ranking instead of becoming explicit zero orders', () => {
    const migrated = migrateReferenceImageConnections([{ id: 'target', type: 'ImageGenerate' }], [
        { id: 'ten', from: { nodeId: 'a', port: 'image' }, to: { nodeId: 'target', port: 'image_10' }, order: null },
        { id: 'seven', from: { nodeId: 'b', port: 'image' }, to: { nodeId: 'target', port: 'image_7' }, order: undefined },
        { id: 'canonical', from: { nodeId: 'c', port: 'image' }, to: { nodeId: 'target', port: 'referenceImages' }, order: 5 }
    ]);
    assert.deepEqual(migrated.map(edge => [edge.id, edge.order]), [['ten', 2], ['seven', 1], ['canonical', 0]]);
});

test('execution retains multiple reference image sources', () => {
    assert.match(runnerSource, /isMultiConnectionInput\(node\?\.type, connection\.to\.port\)[\s\S]*?appendReferenceImages\([\s\S]*?outputValue/);
    const inputs = { referenceImages: [['first'], 'second'], image_1: 'frame' };
    assert.deepEqual(getImageInputKeys(inputs), ['image_1', 'referenceImages']);
    const body = buildOpenAiVideoRequest({ modelCfg: { modelId: 'example' }, inputs });
    assert.deepEqual(body.Ingredients_images, ['first', 'second']);
    assert.deepEqual(body.image, ['frame']);
});

test('the obsolete port-count menu is replaced by disconnect-all', () => {
    assert.doesNotMatch(indexSource, /context-menu-reference-image-count/);
    assert.match(indexSource, /context-menu-disconnect-reference-images/);
    assert.match(contextMenuSource, /确认断开 \$\{referenceConnections\.length\} 条参考图连接/);
});
