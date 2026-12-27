import test from 'node:test';
import assert from 'node:assert/strict';
import { createCanvasContext } from '../js/features/prompt-agent/prompt-agent-canvas-context.js';
import { createPromptAgentInput } from '../js/features/prompt-agent/prompt-agent-input.js';
import { normalizeCanvasPlan, describeCanvasPlan } from '../js/features/prompt-agent/prompt-agent-canvas-plan.js';
import { canApplyAdditiveCanvasPlan, setAgentCanvasApplicationMode } from '../js/features/prompt-agent/prompt-agent-model.js';
import { createSavedCanvasDocument } from '../js/features/canvas-mcp/saved-canvas-document.js';
import { planSavedWorkflowExecution } from '../js/features/canvas-mcp/saved-canvas-execution.js';
import { createCainflowAppActions, resolveCanvasRunInput } from '../js/features/canvas-mcp/cainflow-app-actions.js';
import { parseAgentAppRequest, runAgentAppRequest } from '../js/features/prompt-agent/prompt-agent-app-actions.js';

function makeBaseCanvas({ notes = [], groups = [] } = {}) {
    return createCanvasContext({
        workflowId: 'wf-notes-1',
        nodes: [
            { id: 'n1', type: 'Text', customTitle: '提示词', text: 'hello', x: 100, y: 100, width: 240, height: 140, enabled: true },
            { id: 'n2', type: 'Text', customTitle: '自由节点', text: 'world', x: 500, y: 100, width: 240, height: 140, enabled: true }
        ],
        connections: [],
        groups,
        notes
    });
}

test('unshared sticky notes never leak into Prompt Agent input, while shareWithAgent notes inject live', () => {
    const privateNote = {
        id: 'note_priv',
        title: '私密过程备注',
        content: 'SECRET_PRIVATE_NOTE_TEXT_999',
        color: 'amber',
        x: 120,
        y: 260,
        width: 240,
        height: 160,
        shareWithAgent: false
    };
    const sharedNote = {
        id: 'note_shared',
        title: '风格硬约束',
        content: '必须保留冷色调胶片颗粒感',
        color: 'teal',
        x: 380,
        y: 260,
        width: 240,
        height: 160,
        shareWithAgent: true
    };
    const groups = [
        { id: 'grp_1', title: '精修阶段', color: 'blue', x: 80, y: 80, width: 520, height: 360, collapsed: false, nodeIds: ['n1'], noteIds: ['note_shared'] }
    ];

    const canvasContext = makeBaseCanvas({ notes: [privateNote, sharedNote], groups });
    const { messages } = createPromptAgentInput({
        message: '帮我优化提示词',
        canvasContext,
        conversation: { messages: [], memory: '既有记忆', contextSummary: '' }
    });
    const lastContent = messages.at(-1).content;
    const payload = JSON.parse(lastContent);

    // Private note text AND metadata must never enter Prompt Agent request payload
    assert.equal(lastContent.includes('SECRET_PRIVATE_NOTE_TEXT_999'), false);
    assert.equal(lastContent.includes('私密过程备注'), false);
    assert.equal(lastContent.includes('note_priv'), false);
    assert.deepEqual(payload.canvas.notes.map(n => n.id), ['note_shared']);
    assert.equal(payload.canvas.page.notes, undefined);

    // Shared note is injected live as explicit creative reference
    assert.equal(Array.isArray(payload.sharedCanvasNotes), true);
    assert.equal(payload.sharedCanvasNotes.length, 1);
    assert.deepEqual(payload.sharedCanvasNotes[0], {
        id: 'note_shared',
        title: '风格硬约束',
        content: '必须保留冷色调胶片颗粒感',
        groupId: 'grp_1'
    });
    // Workflow memory remains untouched
    assert.equal(payload.workflowMemory, '既有记忆');

    // Turning off shareWithAgent immediately removes it on next turn
    const turnedOffContext = makeBaseCanvas({
        notes: [privateNote, { ...sharedNote, shareWithAgent: false }],
        groups
    });
    const nextPayload = JSON.parse(createPromptAgentInput({
        message: '下一轮',
        canvasContext: turnedOffContext,
        conversation: { messages: [], memory: '既有记忆', contextSummary: '' }
    }).messages.at(-1).content);
    assert.equal(nextPayload.sharedCanvasNotes, undefined);
    assert.equal(JSON.stringify(nextPayload).includes('必须保留冷色调胶片颗粒感'), false);

    // Deleting the note also leaves zero trace
    const deletedContext = makeBaseCanvas({ notes: [privateNote], groups: [{ ...groups[0], noteIds: [] }] });
    const afterDelete = createPromptAgentInput({
        message: '删除后再问',
        canvasContext: deletedContext,
        conversation: { messages: [], memory: '既有记忆', contextSummary: '' }
    }).messages.at(-1).content;
    assert.equal(afterDelete.includes('必须保留冷色调胶片颗粒感'), false);
});

test('shared notes send full text once even with repeated canvas reads', () => {
    const notes = [
        { id: 'note_1', title: '长标题'.repeat(60), content: '  ' + '正文'.repeat(11000) + '尾部  ', shareWithAgent: true },
        { id: 'note_2', title: '第二张', content: '另一个要求', shareWithAgent: true }
    ];
    const canvasContext = makeBaseCanvas({ notes: [...notes, { id: 'blank', content: '  ', shareWithAgent: true }] });
    const page = canvasContext.read({ redactUnsharedNotes: true });
    const text = createPromptAgentInput({
        message: '参考便签', canvasContext, canvasReads: [page, page]
    }).messages.at(-1).content;
    const payload = JSON.parse(text);
    assert.deepEqual(payload.sharedCanvasNotes, notes.map(({ id, title, content }) => ({ id, title, content })));
    for (const { title, content } of notes) {
        assert.equal(text.split(title).length, 2);
        assert.equal(text.split(content).length, 2);
    }
    assert.ok(payload.canvasReads.every(read => !Object.hasOwn(read, 'notes')));
    assert.equal(canvasContext.read().notes[0].content, notes[0].content);
});

test('read_canvas exposes top-level groups, notes and read-only node groupId', async () => {
    const doc = {
        workflowId: 'wf-mcp-org-1',
        nodes: [
            { id: 'n1', type: 'Text', customTitle: '文案', text: 'hello', x: 100, y: 100, width: 220, height: 140, enabled: true },
            { id: 'n2', type: 'Text', customTitle: '自由', text: 'free', x: 500, y: 100, width: 220, height: 140, enabled: true }
        ],
        connections: [],
        groups: [
            { id: 'grp_1', title: '文案组', color: 'blue', x: 60, y: 60, width: 320, height: 260, collapsed: false, nodeIds: ['n1'], noteIds: ['note_1'] }
        ],
        notes: [
            { id: 'note_1', title: '说明', content: '给人的备注', color: 'amber', x: 120, y: 260, width: 220, height: 140, shareWithAgent: false }
        ]
    };
    const saved = createSavedCanvasDocument({ document: doc, revision: 'rev-1' });
    const { result } = await saved.dispatch('read_canvas', { workflowId: 'wf-mcp-org-1' });

    assert.equal(result.nodes.find(n => n.id === 'n1').groupId, 'grp_1');
    assert.equal(result.nodes.find(n => n.id === 'n2').groupId, null);
    assert.equal(result.groups.length, 1);
    assert.equal(result.groups[0].id, 'grp_1');
    assert.deepEqual(result.groups[0].nodeIds, ['n1']);
    assert.deepEqual(result.groups[0].noteIds, ['note_1']);
    assert.equal(result.notes.length, 1);
    assert.equal(result.notes[0].id, 'note_1');
    assert.equal(result.notes[0].title, '说明');
    assert.equal(result.notes[0].content, '给人的备注');
    assert.equal(result.notes[0].groupId, 'grp_1');
    assert.equal(result.notes[0].shareWithAgent, false);
});

test('shared CanvasPlan validates and applies group/note create, update, member move, ungroup and delete', async () => {
    const doc = {
        workflowId: 'wf-mcp-org-2',
        nodes: [
            { id: 'n1', type: 'Text', customTitle: '节点A', text: 'A', x: 100, y: 100, width: 220, height: 140, enabled: true },
            { id: 'n2', type: 'Text', customTitle: '节点B', text: 'B', x: 420, y: 100, width: 220, height: 140, enabled: true }
        ],
        connections: [],
        groups: [],
        notes: []
    };
    const saved = createSavedCanvasDocument({ document: doc, revision: 'rev-1' });

    // Invalid color enum must be rejected
    await assert.rejects(
        () => saved.dispatch('edit_canvas', {
            workflowId: 'wf-mcp-org-2',
            revision: 'rev-1',
            plan: {
                version: 1,
                steps: [],
                groupOperations: [{ id: 'g_bad', action: 'create', title: '坏色', color: '#ff0000', nodeIds: ['n1'] }]
            }
        }),
        /颜色/
    );

    // Create group + note in one plan without dummy node steps
    const created = await saved.dispatch('edit_canvas', {
        workflowId: 'wf-mcp-org-2',
        revision: 'rev-1',
        plan: {
            version: 1,
            steps: [],
            groupOperations: [
                { id: 'g_new', action: 'create', title: '阶段一', color: 'teal', nodeIds: ['n1'] }
            ],
            noteOperations: [
                { id: 'note_new', action: 'create', title: '注意事项', content: '保持高对比度', color: 'rose', groupId: 'g_new', shareWithAgent: true }
            ]
        }
    });
    const createdGroupId = created.result.bindings.g_new;
    const createdNoteId = created.result.bindings.note_new;
    assert.ok(createdGroupId);
    assert.ok(createdNoteId);
    assert.equal(created.document.groups.length, 1);
    assert.equal(created.document.groups[0].title, '阶段一');
    assert.equal(created.document.groups[0].color, 'teal');
    assert.deepEqual(created.document.groups[0].nodeIds, ['n1']);
    assert.deepEqual(created.document.groups[0].noteIds, [createdNoteId]);
    assert.equal(created.document.notes.length, 1);
    assert.equal(created.document.notes[0].shareWithAgent, true);

    // Update group members & note content/shareWithAgent
    const updated = await saved.dispatch('edit_canvas', {
        workflowId: 'wf-mcp-org-2',
        revision: 'rev-1',
        plan: {
            version: 1,
            steps: [],
            groupOperations: [
                { action: 'update', groupId: createdGroupId, title: '阶段一改', color: 'violet', collapsed: true, addNodeIds: ['n2'], removeNodeIds: ['n1'] }
            ],
            noteOperations: [
                { action: 'update', noteId: createdNoteId, title: '题'.repeat(150), content: '文'.repeat(21000), shareWithAgent: false }
            ]
        }
    });
    assert.equal(updated.document.groups[0].title, '阶段一改');
    assert.equal(updated.document.groups[0].color, 'violet');
    assert.equal(updated.document.groups[0].collapsed, true);
    assert.deepEqual(updated.document.groups[0].nodeIds, ['n2']);
    assert.equal(updated.document.notes[0].title, '题'.repeat(150));
    assert.equal(updated.document.notes[0].content, '文'.repeat(21000));
    assert.equal(updated.document.notes[0].shareWithAgent, false);

    // Ungroup keeps member nodes and notes; delete note removes note
    const ungrouped = await saved.dispatch('edit_canvas', {
        workflowId: 'wf-mcp-org-2',
        revision: 'rev-1',
        plan: {
            version: 1,
            steps: [],
            groupOperations: [{ action: 'ungroup', groupId: createdGroupId }],
            noteOperations: [{ action: 'delete', noteId: createdNoteId }]
        }
    });
    assert.equal(ungrouped.document.groups.length, 0);
    assert.equal(ungrouped.document.notes.length, 0);
    assert.equal(ungrouped.document.nodes.length, 2);

    // describeCanvasPlan describes group & note operations clearly
    const ctx = createCanvasContext({ workflowId: 'wf-desc', nodes: doc.nodes, connections: [], groups: [], notes: [] });
    const plan = normalizeCanvasPlan({
        version: 1,
        steps: [],
        groupOperations: [{ id: 'g1', action: 'create', title: '构图组', color: 'blue', nodeIds: ['n1'] }],
        noteOperations: [{ id: 'nt1', action: 'create', title: '提示', content: '正文', color: 'amber', groupId: 'g1' }]
    }, ctx, { explicitInputChanges: true });
    const lines = describeCanvasPlan(plan, ctx, { changesOnly: true });
    assert.ok(lines.some(line => line.includes('构图组')));
    assert.ok(lines.some(line => line.includes('提示')));
});

test('built-in Agent confirmation boundary: pure create group/note is additive, update/ungroup/delete requires preview confirmation', () => {
    const ctx = makeBaseCanvas({
        groups: [{ id: 'grp_1', title: '旧组', color: 'blue', x: 60, y: 60, width: 320, height: 240, collapsed: false, nodeIds: ['n1'], noteIds: [] }],
        notes: [{ id: 'note_1', title: '旧便签', content: '内容', color: 'amber', x: 100, y: 200, width: 220, height: 140, shareWithAgent: false }]
    });

    const pureCreate = normalizeCanvasPlan({
        version: 1,
        steps: [],
        groupOperations: [{ id: 'g_add', action: 'create', title: '新组', color: 'teal', nodeIds: ['n2'] }],
        noteOperations: [{ id: 'nt_add', action: 'create', title: '新便签', content: '说明', color: 'amber', groupId: 'g_add' }]
    }, ctx, { explicitInputChanges: true });
    assert.equal(canApplyAdditiveCanvasPlan(pureCreate, ctx, '直接把自由节点新建一个分组和便签', []), true);
    // Referencing an unmentioned node or stealing from an existing group is NOT additive
    assert.equal(canApplyAdditiveCanvasPlan(pureCreate, ctx, '直接新建一个分组和便签', []), false);
    const stealsMember = normalizeCanvasPlan({
        version: 1,
        steps: [],
        groupOperations: [{ id: 'g_steal', action: 'create', title: '抢占组', color: 'teal', nodeIds: ['n1'] }]
    }, ctx, { explicitInputChanges: true });
    assert.equal(canApplyAdditiveCanvasPlan(stealsMember, ctx, '直接把提示词新建一个分组', []), false);

    const mutateGroup = setAgentCanvasApplicationMode(normalizeCanvasPlan({
        version: 1,
        steps: [],
        groupOperations: [{ action: 'ungroup', groupId: 'grp_1' }]
    }, ctx, { explicitInputChanges: true }), '解散旧组');
    assert.equal(mutateGroup.applyInPlace, true);
    assert.equal(canApplyAdditiveCanvasPlan(mutateGroup, ctx, '直接解散旧组', []), false);

    const mutateNote = setAgentCanvasApplicationMode(normalizeCanvasPlan({
        version: 1,
        steps: [],
        noteOperations: [{ action: 'update', noteId: 'note_1', content: '改写后' }]
    }, ctx, { explicitInputChanges: true }), '直接改写旧便签');
    assert.equal(mutateNote.applyInPlace, true);
    assert.equal(canApplyAdditiveCanvasPlan(mutateNote, ctx, '直接改写旧便签', []), false);
});

test('run_canvas and run_workflow accept mutually exclusive node, target and group scopes', async () => {
    const groups = [
        { id: 'grp_1', title: '精修组', color: 'blue', x: 60, y: 60, width: 320, height: 240, collapsed: false, nodeIds: ['n1'], noteIds: ['note_1'] }
    ];
    const notes = [
        { id: 'note_1', title: '备注', content: '忽略我', color: 'amber', x: 80, y: 80, width: 200, height: 120, shareWithAgent: false }
    ];
    const ctx = makeBaseCanvas({ groups, notes });

    // resolveCanvasRunInput accepts valid groupId
    assert.deepEqual(resolveCanvasRunInput(ctx, { groupId: 'grp_1' }), { mode: 'selected-only', groupId: 'grp_1' });

    assert.throws(() => resolveCanvasRunInput(ctx, { groupId: 'grp_missing' }), /分组/);
    const scopes = [{ groupId: 'grp_1' }, { nodeIds: ['n1'] }, { targetNodeId: 'n1' }, { targetNodeIds: ['n1', 'n2'] }];
    for (const [i, scope] of scopes.entries()) {
        for (const other of scopes.slice(i + 1)) assert.throws(() => resolveCanvasRunInput(ctx, { ...scope, ...other }), /只能指定一种/);
    }

    // Built-in Agent app action supports run_canvas with groupId and natural language parsing
    const calls = [];
    const appActions = createCainflowAppActions({
        runCanvas: async (input) => { calls.push(input); return true; }
    });
    const parsed = parseAgentAppRequest('只运行分组「精修组」');
    assert.deepEqual(parsed, { method: 'run_canvas', args: { group: '精修组' } });
    const reply = await runAgentAppRequest(parsed, appActions, { context: ctx });
    assert.match(reply, /已启动/);
    assert.deepEqual(calls, [{ mode: 'selected-only', groupId: 'grp_1' }]);

    // Saved canvas execution planner resolves groupId via shared scheduler
    const doc = {
        workflowId: 'wf-group-run',
        nodes: [
            { id: 'n1', type: 'Text', customTitle: '组内文本', text: 'in-group', x: 100, y: 100, enabled: true },
            { id: 'n2', type: 'Text', customTitle: '组外文本', text: 'out-group', x: 500, y: 100, enabled: true }
        ],
        connections: [],
        groups,
        notes
    };
    const planned = planSavedWorkflowExecution({ document: doc, groupId: 'grp_1' });
    assert.deepEqual(planned.enabledNodeIds, ['n1']);
    assert.throws(() => planSavedWorkflowExecution({ document: doc, groupId: 'grp_1', nodeIds: ['n1'] }));
    assert.throws(() => planSavedWorkflowExecution({ document: doc, groupId: 'grp_1', targetNodeId: 'n1' }));
    assert.deepEqual(planSavedWorkflowExecution({ document: doc, targetNodeIds: ['n1', 'n2'] }).enabledNodeIds, ['n1', 'n2']);
    for (const targetNodeIds of [[], ['n1', 'n1'], ['n1', 'missing']]) {
        assert.throws(() => resolveCanvasRunInput(ctx, { targetNodeIds }));
        assert.throws(() => planSavedWorkflowExecution({ document: doc, targetNodeIds }));
    }
});
