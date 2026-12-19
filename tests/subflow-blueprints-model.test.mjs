import test from 'node:test';
import assert from 'node:assert/strict';
import {
    BLUEPRINT_EXPORT_FORMAT,
    BLUEPRINT_EXPORT_VERSION,
    extractSubflowBlueprintGraph,
    computeBlueprintSummary,
    expandSubflowBlueprintGraph,
    serializeBlueprintExportBundle,
    parseBlueprintImportBundle,
    mergeImportedBlueprints,
    sanitizeNodeForBlueprint
} from '../js/features/subflow-blueprints/subflow-blueprint-model.js';

test('batch experiment blueprint keeps its matrix while stripping the round and confirmed results', () => {
    const batchSweep = { models: [{ modelId: 'm', providerId: 'p', axes: { count: [1, 2] } }], prompts: ['one'], axes: {}, excluded: [] };
    const batchSweepRound = { id: 'round', selectedResultIds: ['id'], referenceIdentities: [{ assetKey: 'media:reference' }], combinations: [{ id: 'combination', results: [{ assetKey: 'media:result' }] }] };
    const clean = sanitizeNodeForBlueprint({ id: 'matrix', type: 'BatchSweep', batchSweep, batchSweepRound, mediaAssetKeys: ['media:result'], executionMode: 'freeze' });
    assert.deepEqual(clean.batchSweep, batchSweep);
    assert.equal(clean.executionMode, 'active');
    assert.equal('batchSweepRound' in clean, false);
    assert.equal(JSON.stringify(clean).includes('media:'), false);
});

test('extractSubflowBlueprintGraph strips runtime results, external wires, absolute paths and resets freeze to active', () => {
    const nodes = [
        {
            id: 'ext_1',
            type: 'Text',
            customTitle: '外部节点',
            x: 10,
            y: 10,
            text: 'external',
            executionMode: 'active'
        },
        {
            id: 'n_file',
            type: 'ImageImport',
            customTitle: '参考原图',
            x: 200,
            y: 100,
            width: 240,
            height: 200,
            importMode: 'original',
            fileImport: { id: 'abcdef0123456789abcdef0123456789', name: 'hero.png', kind: 'image', mime: 'image/png', size: 1234, absolutePath: 'C:\\Users\\secret\\hero.png' },
            imageData: 'data:image/png;base64,AAAA',
            mediaAssetKeys: ['media:asset_1'],
            executionMode: 'active'
        },
        {
            id: 'n_gen',
            type: 'ImageGenerate',
            customTitle: '精修生图',
            x: 520,
            y: 140,
            width: 300,
            height: 260,
            prompt: '电影感精修',
            apiConfigId: 'model_missing',
            providerId: 'prov_missing',
            apikey: 'sk-secret-leak',
            images: ['data:image/png;base64,BBBB'],
            mediaAssetKeys: ['media:gen_1'],
            isSucceeded: true,
            executionMode: 'freeze'
        },
        {
            id: 'n_resize',
            type: 'ImageResize',
            customTitle: '缩放',
            x: 880,
            y: 140,
            resizeMode: 'scale',
            scalePercent: 50,
            executionMode: 'bypass'
        }
    ];
    const connections = [
        { id: 'c_ext', from: { nodeId: 'ext_1', port: 'text' }, to: { nodeId: 'n_gen', port: 'prompt' }, type: 'text' },
        { id: 'c_in1', from: { nodeId: 'n_file', port: 'image' }, to: { nodeId: 'n_gen', port: 'referenceImages' }, type: 'image', order: 0 },
        { id: 'c_in2', from: { nodeId: 'n_gen', port: 'image' }, to: { nodeId: 'n_resize', port: 'image' }, type: 'image' }
    ];
    const groups = [
        { id: 'grp_1', title: '精修链路', color: 'teal', x: 170, y: 50, width: 800, height: 420, collapsed: true, nodeIds: ['n_file', 'n_gen', 'n_resize'], noteIds: ['note_1'] }
    ];
    const notes = [
        { id: 'note_1', title: '参数说明', content: '保持质感', color: 'amber', x: 220, y: 340, width: 220, height: 120, shareWithAgent: true },
        { id: 'note_free', title: '无关便签', content: '不应包含', color: 'blue', x: 10, y: 400, width: 200, height: 120, shareWithAgent: false }
    ];

    // 1. Group save preserves group shell & in-group note, strips results/external wires/paths/secrets, resets freeze->active
    const groupGraph = extractSubflowBlueprintGraph({
        nodes,
        connections,
        groups,
        notes,
        sourceKind: 'group',
        sourceGroupId: 'grp_1'
    });
    assert.equal(groupGraph.nodes.length, 3);
    assert.equal(groupGraph.connections.length, 2, 'external wire must be stripped');
    assert.equal(groupGraph.groups.length, 1);
    assert.equal(groupGraph.groups[0].title, '精修链路');
    assert.equal(groupGraph.groups[0].color, 'teal');
    assert.equal(groupGraph.notes.length, 1);
    assert.equal(groupGraph.notes[0].shareWithAgent, true);

    const serializedText = JSON.stringify(groupGraph);
    assert.equal(serializedText.includes('data:image/'), false);
    assert.equal(serializedText.includes('media:asset_1'), false);
    assert.equal(serializedText.includes('media:gen_1'), false);
    assert.equal(serializedText.includes('sk-secret-leak'), false);
    assert.equal(serializedText.includes('C:\\\\Users\\\\secret'), false);
    assert.equal(serializedText.includes('abcdef0123456789abcdef0123456789'), false);

    const genNode = groupGraph.nodes.find(n => n.type === 'ImageGenerate');
    assert.equal(genNode.executionMode, 'active', 'freeze must reset to active');
    assert.equal(genNode.prompt, '电影感精修');
    assert.equal(genNode.apiConfigId, 'model_missing');
    const resizeNode = groupGraph.nodes.find(n => n.type === 'ImageResize');
    assert.equal(resizeNode.executionMode, 'bypass', 'bypass must be preserved');
    const fileNode = groupGraph.nodes.find(n => n.type === 'ImageImport');
    assert.equal(fileNode.fileImport.name, 'hero.png');
    assert.equal(fileNode.fileImport.id, undefined);

    const summary = computeBlueprintSummary(groupGraph);
    assert.equal(summary.nodeCount, 3);
    assert.equal(summary.hasGroup, true);
    assert.equal(summary.hasNotes, true);
    assert.equal(summary.hasUnboundFileImports, true);
    assert.equal(summary.nodeTypes.ImageGenerate, 1);

    // 2. Multi-selection save keeps standalone notes inside selection area and does NOT auto-create a group
    const noteInSelection = { id: 'note_in_sel', title: '选区独立便签', content: '区域内备注', color: 'rose', x: 600, y: 160, width: 200, height: 100, shareWithAgent: false };
    const selectionGraph = extractSubflowBlueprintGraph({
        nodes,
        connections,
        groups,
        notes: [...notes, noteInSelection],
        sourceKind: 'selection',
        selectedNodeIds: ['n_gen', 'n_resize']
    });
    assert.equal(selectionGraph.nodes.length, 2);
    assert.equal(selectionGraph.connections.length, 1);
    assert.equal(selectionGraph.groups.length, 0);
    assert.equal(selectionGraph.notes.length, 1);
    assert.equal(selectionGraph.notes[0].title, '选区独立便签');
});

test('expandSubflowBlueprintGraph remaps all IDs, degrades missing models non-blockingly, and preserves unbound file wires', () => {
    const graph = {
        nodes: [
            { id: 'tpl_file', type: 'ImageImport', customTitle: '原图', x: 0, y: 0, width: 240, height: 180, importMode: 'original', fileImport: { name: 'a.png', kind: 'image', mime: 'image/png', size: 100 }, executionMode: 'active' },
            { id: 'tpl_img', type: 'ImageGenerate', customTitle: '生图', x: 320, y: 0, width: 300, height: 240, prompt: 'test', apiConfigId: 'old_img_model', providerId: 'old_prov', executionMode: 'active' },
            { id: 'tpl_vid', type: 'VideoGenerate', customTitle: '视频', x: 660, y: 0, width: 300, height: 240, prompt: 'vid', apiConfigId: 'old_vid_model', providerId: 'old_prov', executionMode: 'active' }
        ],
        connections: [
            { id: 'tpl_c1', from: { nodeId: 'tpl_file', port: 'image' }, to: { nodeId: 'tpl_img', port: 'referenceImages' }, type: 'image', order: 0 }
        ],
        groups: [
            { id: 'tpl_g1', title: '测试组', color: 'blue', x: -20, y: -40, width: 980, height: 340, collapsed: false, nodeIds: ['tpl_file', 'tpl_img', 'tpl_vid'], noteIds: ['tpl_nt1'] }
        ],
        notes: [
            { id: 'tpl_nt1', title: '说明', content: 'hi', color: 'amber', x: 20, y: 200, width: 200, height: 120, shareWithAgent: false }
        ]
    };

    const models = [
        { id: 'cur_img', modelId: 'seedream-4', name: '默认生图', taskType: 'image', providerIds: ['cur_prov'] }
    ];
    const providers = [
        { id: 'cur_prov', name: '可用供应商', endpoint: 'https://api.example.com/v1', apikey: 'sk-ok' }
    ];

    const expanded = expandSubflowBlueprintGraph({
        graph,
        anchor: { x: 400, y: 300 },
        exactAnchor: true,
        models,
        providers
    });

    // All IDs remapped and disjoint from template IDs
    const newNodeIds = new Set(expanded.nodes.map(n => n.id));
    assert.equal(newNodeIds.size, 3);
    assert.equal(newNodeIds.has('tpl_file'), false);
    assert.equal(expanded.groups.length, 1);
    assert.notEqual(expanded.groups[0].id, 'tpl_g1');
    assert.deepEqual(new Set(expanded.groups[0].nodeIds), newNodeIds);
    assert.deepEqual(expanded.groups[0].noteIds, [expanded.notes[0].id]);

    // Downstream connection from unbound file import preserved with remapped IDs
    const fileNode = expanded.nodes.find(n => n.type === 'ImageImport');
    const imgNode = expanded.nodes.find(n => n.type === 'ImageGenerate');
    const vidNode = expanded.nodes.find(n => n.type === 'VideoGenerate');
    assert.equal(fileNode.fileImportStatus, 'unbound');
    assert.deepEqual(expanded.unboundFileNodeIds, [fileNode.id]);
    assert.equal(expanded.connections[0].from.nodeId, fileNode.id);
    assert.equal(expanded.connections[0].to.nodeId, imgNode.id);

    // Missing image model falls back to available same-capability model; missing video model clears to blank
    assert.equal(imgNode.apiConfigId, 'cur_img');
    assert.equal(imgNode.providerId, 'cur_prov');
    assert.equal(vidNode.apiConfigId, '');
    assert.equal(vidNode.providerId, '');
    assert.equal(expanded.degradedNodes.length, 2);
    assert.ok(imgNode.blueprintModelWarning);
    assert.ok(vidNode.blueprintModelWarning);
});

test('versioned sanitized JSON export and safe-merge import never overwrite existing IDs or names', () => {
    const existing = [
        {
            id: 'bp_1',
            name: '精修链',
            description: '原版',
            tags: ['精修'],
            createdAt: '2026-12-18T00:00:00.000Z',
            updatedAt: '2026-12-18T00:00:00.000Z',
            graph: { nodes: [{ id: 'n1', type: 'Text', customTitle: '文案', x: 0, y: 0, text: 'hello', executionMode: 'active' }], connections: [], groups: [], notes: [] }
        }
    ];

    const bundle = serializeBlueprintExportBundle(existing);
    assert.equal(bundle.format, BLUEPRINT_EXPORT_FORMAT);
    assert.equal(bundle.version, BLUEPRINT_EXPORT_VERSION);
    const parsed = parseBlueprintImportBundle(JSON.stringify(bundle));
    assert.equal(parsed.length, 1);

    const { merged, added, renamedCount, idRemappedCount } = mergeImportedBlueprints(existing, parsed);
    assert.equal(merged.length, 2);
    assert.equal(added.length, 1);
    assert.equal(idRemappedCount, 1);
    assert.equal(renamedCount, 1);
    assert.equal(merged[0].id, 'bp_1');
    assert.equal(merged[0].name, '精修链');
    assert.notEqual(added[0].id, 'bp_1');
    assert.equal(added[0].name, '精修链 (导入)');
});
