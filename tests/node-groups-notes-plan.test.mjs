import test from 'node:test';
import assert from 'node:assert/strict';
import {
    CANVAS_ORG_COLORS,
    COLLAPSED_GROUP_CARD_HEIGHT,
    COLLAPSED_GROUP_CARD_WIDTH,
    normalizeOrgColor,
    normalizeGroupsAndNotes,
    findGroupIdForNode,
    findGroupIdForNote,
    assignNodesToGroup,
    assignNotesToGroup,
    removeNodeFromAllGroups,
    removeNoteFromAllGroups,
    computeGroupBoundsFromRects,
    findContainingGroupForPoint,
    getCollapsedGroupAnchorPoint,
    classifyConnectionForCollapsedGroups
} from '../js/features/canvas-organization/group-note-model.js';
import { resolveWorkflowExecutionPlan } from '../js/features/execution/workflow-execution-plan.js';

test('color tokens only allow the 6 semantic tokens without hardcoded hex', () => {
    assert.deepEqual(CANVAS_ORG_COLORS, ['neutral', 'blue', 'teal', 'amber', 'rose', 'violet']);
    for (const token of CANVAS_ORG_COLORS) {
        assert.equal(normalizeOrgColor(token), token);
    }
    assert.equal(normalizeOrgColor('#ff0000', 'neutral'), 'neutral');
    assert.equal(normalizeOrgColor('rgb(1,2,3)', 'amber'), 'amber');
    assert.equal(normalizeOrgColor('', 'blue'), 'blue');
});

test('normalizeGroupsAndNotes enforces flat single-group membership and strips invalid references', () => {
    const validNodeIds = new Set(['n1', 'n2', 'n3']);
    const rawNotes = [
        { id: 'note1', title: '构图意图', content: '主视觉居中\n留白', color: 'amber', x: 120, y: 140 },
        { id: 'note2', title: '', content: '自由便签', color: '#123456', x: 500, y: 200 }
    ];
    const rawGroups = [
        {
            id: 'g1',
            title: '阶段一',
            color: 'blue',
            x: 100,
            y: 100,
            width: 400,
            height: 300,
            collapsed: false,
            nodeIds: ['n1', 'n2', 'n_missing', 'n1'],
            noteIds: ['note1', 'note_missing'],
            groupIds: ['g2']
        },
        {
            id: 'g2',
            title: '阶段二',
            color: '#abcdef',
            x: 600,
            y: 100,
            width: 300,
            height: 240,
            collapsed: true,
            nodeIds: ['n2', 'n3'],
            noteIds: ['note1', 'note2']
        }
    ];

    const { groups, notes } = normalizeGroupsAndNotes(rawGroups, rawNotes, { validNodeIds });
    assert.equal(groups.length, 2);
    assert.equal(notes.length, 2);
    assert.deepEqual(groups[0].nodeIds, ['n1', 'n2']);
    assert.deepEqual(groups[0].noteIds, ['note1']);
    assert.equal('groupIds' in groups[0], false);
    assert.equal(groups[1].color, 'neutral');
    // n2 and note1 already belong to g1, so g2 cannot claim them
    assert.deepEqual(groups[1].nodeIds, ['n3']);
    assert.deepEqual(groups[1].noteIds, ['note2']);
    assert.equal(notes[1].color, 'amber');
    assert.equal(notes[0].shareWithAgent, false);
});

test('explicit membership reassignment and removal keep max-1-group invariant', () => {
    const groups = new Map([
        ['g1', { id: 'g1', title: 'A', color: 'neutral', x: 0, y: 0, width: 300, height: 200, collapsed: false, nodeIds: ['n1', 'n2'], noteIds: ['note1'] }],
        ['g2', { id: 'g2', title: 'B', color: 'teal', x: 400, y: 0, width: 300, height: 200, collapsed: false, nodeIds: ['n3'], noteIds: [] }]
    ]);

    assert.equal(findGroupIdForNode(groups, 'n1'), 'g1');
    assignNodesToGroup(groups, 'g2', ['n1']);
    assert.equal(findGroupIdForNode(groups, 'n1'), 'g2');
    assert.deepEqual(groups.get('g1').nodeIds, ['n2']);
    assert.deepEqual(groups.get('g2').nodeIds, ['n3', 'n1']);

    removeNodeFromAllGroups(groups, 'n1');
    assert.equal(findGroupIdForNode(groups, 'n1'), null);

    assignNotesToGroup(groups, 'g2', ['note1']);
    assert.equal(findGroupIdForNote(groups, 'note1'), 'g2');
    assert.deepEqual(groups.get('g1').noteIds, []);

    removeNoteFromAllGroups(groups, 'note1');
    assert.equal(findGroupIdForNote(groups, 'note1'), null);
});

test('group bounds computation and point containment ignore collapsed groups', () => {
    const bounds = computeGroupBoundsFromRects([
        { x: 100, y: 120, width: 220, height: 140 },
        { x: 380, y: 160, width: 200, height: 180 }
    ]);
    assert.ok(bounds.x < 100);
    assert.ok(bounds.y < 120);
    assert.ok(bounds.x + bounds.width > 580);
    assert.ok(bounds.y + bounds.height > 340);

    const groups = new Map([
        ['g1', { id: 'g1', x: 0, y: 0, width: 300, height: 200, collapsed: false, nodeIds: [], noteIds: [] }],
        ['g2', { id: 'g2', x: 100, y: 50, width: 300, height: 200, collapsed: true, nodeIds: [], noteIds: [] }]
    ]);
    assert.equal(findContainingGroupForPoint(groups, { x: 150, y: 100 })?.id, 'g1');
    assert.equal(findContainingGroupForPoint(groups, { x: 350, y: 100 }), null);
});

test('collapsed group connection classification hides internal wires and routes boundary wires read-only', () => {
    const g1 = { id: 'g1', x: 100, y: 200, width: 400, height: 300, collapsed: true, nodeIds: ['n1', 'n2'], noteIds: [] };
    const g2 = { id: 'g2', x: 700, y: 200, width: 400, height: 300, collapsed: false, nodeIds: ['n3'], noteIds: [] };
    const groups = new Map([['g1', g1], ['g2', g2]]);

    const internal = classifyConnectionForCollapsedGroups({ from: { nodeId: 'n1' }, to: { nodeId: 'n2' } }, groups);
    assert.equal(internal.visibility, 'hidden');
    assert.equal(internal.readOnly, true);

    const outgoing = classifyConnectionForCollapsedGroups({ from: { nodeId: 'n2' }, to: { nodeId: 'n3' } }, groups);
    assert.equal(outgoing.visibility, 'routed');
    assert.equal(outgoing.readOnly, true);
    assert.equal(outgoing.fromCollapsedGroup?.id, 'g1');
    assert.equal(outgoing.toCollapsedGroup, null);

    const incoming = classifyConnectionForCollapsedGroups({ from: { nodeId: 'ext' }, to: { nodeId: 'n1' } }, groups);
    assert.equal(incoming.visibility, 'routed');
    assert.equal(incoming.readOnly, true);
    assert.equal(incoming.fromCollapsedGroup, null);
    assert.equal(incoming.toCollapsedGroup?.id, 'g1');

    const normal = classifyConnectionForCollapsedGroups({ from: { nodeId: 'ext' }, to: { nodeId: 'n3' } }, groups);
    assert.equal(normal.visibility, 'normal');
    assert.equal(normal.readOnly, false);

    assert.deepEqual(getCollapsedGroupAnchorPoint(g1, 'input'), {
        x: 100,
        y: 200 + COLLAPSED_GROUP_CARD_HEIGHT / 2
    });
    assert.deepEqual(getCollapsedGroupAnchorPoint(g1, 'output'), {
        x: 100 + COLLAPSED_GROUP_CARD_WIDTH,
        y: 200 + COLLAPSED_GROUP_CARD_HEIGHT / 2
    });
});

test('resolveWorkflowExecutionPlan supports groupId with selected-only semantics and in-group Freeze pruning', () => {
    const nodes = new Map([
        ['ext', { id: 'ext', type: 'Text', executionMode: 'active', enabled: true }],
        ['a', { id: 'a', type: 'TextChat', executionMode: 'active', enabled: true }],
        ['b', { id: 'b', type: 'ImageGenerate', executionMode: 'freeze', enabled: true, isSucceeded: true, data: { image: 'data:image/png;base64,abc' } }],
        ['c', { id: 'c', type: 'ImageResize', executionMode: 'active', enabled: true }]
    ]);
    const connections = [
        { id: 'c0', from: { nodeId: 'ext', port: 'text' }, to: { nodeId: 'a', port: 'prompt' } },
        { id: 'c1', from: { nodeId: 'a', port: 'text' }, to: { nodeId: 'b', port: 'prompt' } },
        { id: 'c2', from: { nodeId: 'b', port: 'image' }, to: { nodeId: 'c', port: 'image' } }
    ];
    const groups = new Map([
        ['g1', { id: 'g1', title: '精修组', nodeIds: ['a', 'b', 'c'], noteIds: ['note1'] }],
        ['g_empty', { id: 'g_empty', title: '空分组', nodeIds: [], noteIds: ['note1'] }]
    ]);

    const notifications = [];
    const plan = resolveWorkflowExecutionPlan(
        { nodes, connections, groups },
        { mode: 'selected-only', groupId: 'g1' },
        { notify: (msg, level) => notifications.push({ msg, level }) }
    );
    assert.ok(plan);
    assert.equal(plan.mode, 'selected-only');
    assert.equal(plan.groupId, 'g1');
    // ext is outside the group, so never in scope; a only feeds frozen b inside group, so a is pruned!
    assert.equal(plan.scopeNodeSet.has('ext'), false);
    assert.equal(plan.scopeNodeSet.has('a'), false);
    assert.equal(plan.prunedNodeIds.has('a'), true);
    assert.deepEqual(plan.executionOrder, ['b', 'c']);

    const emptyPlan = resolveWorkflowExecutionPlan(
        { nodes, connections, groups },
        { mode: 'selected-only', groupId: 'g_empty' },
        { notify: (msg, level) => notifications.push({ msg, level }) }
    );
    assert.equal(emptyPlan, null);
    assert.ok(notifications.some(n => n.msg.includes('分组')));
});
