import test from 'node:test';
import assert from 'node:assert/strict';
import { withAppBrowser, reloadAppBrowser } from './helpers/app-browser.mjs';

const baseSession = {
    autoCheckUpdatesOnLoad: false,
    models: [
        { id: 'chat', modelId: 'chat', name: '受控对话', protocol: 'openai', taskType: 'chat', providerIds: ['p'] }
    ],
    providers: [{ id: 'p', name: '受控供应商', endpoint: 'https://controlled.test/v1', apikey: 'test' }]
};

test('Ctrl+G grouping, 6-color semantic tokens, sticky notes, undo/redo and persistence across reload', { timeout: 60000 }, async () => {
    await withAppBrowser({
        ...baseSession,
        nodes: [
            { id: 'n1', type: 'Text', x: 100, y: 120, text: 'hello' },
            { id: 'n2', type: 'Text', x: 420, y: 120, text: 'world' }
        ],
        connections: [
            { id: 'c1', from: { nodeId: 'n1', port: 'text' }, to: { nodeId: 'n2', port: 'text' }, type: 'text' }
        ]
    }, async app => {
        // Multi-select n1 and n2, press Ctrl+G -> creates group
        await app.evaluate(`(() => {
            const a = document.getElementById('n1'), ra = a.getBoundingClientRect();
            a.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, clientX: ra.left + 15, clientY: ra.top + 15 }));
            window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
            const b = document.getElementById('n2'), rb = b.getBoundingClientRect();
            b.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, ctrlKey: true, clientX: rb.left + 15, clientY: rb.top + 15 }));
            window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
        })()`);
        await app.waitFor("document.querySelectorAll('#nodes-layer .node.selected').length === 2");

        await app.evaluate("document.getElementById('canvas-container').dispatchEvent(new KeyboardEvent('keydown', { key: 'g', ctrlKey: true, bubbles: true, cancelable: true }))");
        await app.waitFor("document.querySelectorAll('#groups-layer .canvas-group').length === 1");
        assert.equal(await app.evaluate("document.querySelector('#groups-layer .canvas-group').dataset.orgColor"), 'neutral');

        // Switch group color to 'teal' via group context menu
        await app.evaluate(`(() => {
            const g = document.querySelector('#groups-layer .canvas-group'), r = g.getBoundingClientRect();
            g.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 20, clientY: r.top + 16 }));
            document.querySelector('#context-menu [data-org-action="set-group-color"][data-org-color="teal"]').click();
        })()`);
        await app.waitFor("document.querySelector('#groups-layer .canvas-group').dataset.orgColor === 'teal'");

        // Undo reverts color back to neutral; Redo restores teal
        await app.evaluate("document.getElementById('canvas-container').dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }))");
        await app.waitFor("document.querySelector('#groups-layer .canvas-group')?.dataset.orgColor === 'neutral' && [...document.querySelectorAll('.toast')].some(t => t.textContent.includes('已撤回上一步操作'))");
        await app.evaluate("document.getElementById('canvas-container').dispatchEvent(new KeyboardEvent('keydown', { key: 'y', ctrlKey: true, bubbles: true, cancelable: true }))");
        await app.waitFor("document.querySelector('#groups-layer .canvas-group')?.dataset.orgColor === 'teal' && [...document.querySelectorAll('.toast')].some(t => t.textContent.includes('已重做上一步操作'))");

        // Create sticky note on canvas blank space and edit title + multiline plain text
        await app.evaluate(`(() => {
            const c = document.getElementById('canvas-container');
            c.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 600, clientY: 500 }));
            document.querySelector('#context-menu [data-org-action="create-note"]').click();
        })()`);
        await app.waitFor("document.querySelectorAll('#notes-layer .canvas-note').length === 1");

        await app.evaluate(`(() => {
            const note = document.querySelector('#notes-layer .canvas-note');
            const title = note.querySelector('.canvas-note-title');
            const body = note.querySelector('.canvas-note-body');
            title.value = '阶段备注';
            title.dispatchEvent(new Event('input', { bubbles: true }));
            body.value = '第一行意图\\n第二行说明';
            body.dispatchEvent(new Event('input', { bubbles: true }));
        })()`);

        // Wait for autosave to persist top-level groups and notes (no hardcoded HEX)
        await app.waitFor(`(async () => {
            const s = await fetch('/api/storage/documents/session').then(r => r.json());
            const g = s.value?.groups?.[0];
            const n = s.value?.notes?.[0];
            return g?.color === 'teal'
                && Array.isArray(g?.nodeIds) && g.nodeIds.length === 2
                && n?.title === '阶段备注'
                && n?.content === '第一行意图\\n第二行说明'
                && n?.color === 'amber'
                && !s.value?.nodes?.some(item => item.id === g.id || item.id === n.id);
        })().catch(() => false)`);

        await reloadAppBrowser(app);
        await app.waitFor("document.querySelectorAll('#groups-layer .canvas-group').length === 1 && document.querySelectorAll('#notes-layer .canvas-note').length === 1");
        assert.equal(await app.evaluate("document.querySelector('#groups-layer .canvas-group').dataset.orgColor"), 'teal');
        assert.equal(await app.evaluate("document.querySelector('#notes-layer .canvas-note-title').value"), '阶段备注');
        assert.equal(await app.evaluate("document.querySelector('#notes-layer .canvas-note-body').value"), '第一行意图\n第二行说明');
    });
});

test('collapse read-only boundary wires, copy semantics, ungroup vs confirm delete, and run-group-only', { timeout: 60000 }, async () => {
    await withAppBrowser({
        ...baseSession,
        nodes: [
            { id: 'ext_text', type: 'Text', x: 40, y: 120, text: 'EXT_OK' },
            { id: 'ext_empty_chat', type: 'TextChat', x: 40, y: 380, prompt: 'never ran', apiConfigId: 'chat', providerId: 'p' },
            { id: 'g_a', type: 'Text', x: 360, y: 120, text: 'IN_A' },
            { id: 'g_merge', type: 'TextMerge', x: 660, y: 120 },
            { id: 'g_frozen', type: 'TextChat', x: 660, y: 320, executionMode: 'freeze', isSucceeded: true, lastText: 'FROZEN_VAL', apiConfigId: 'chat', providerId: 'p', prompt: 'p' },
            { id: 'g_need_ext', type: 'TextMerge', x: 360, y: 380 }
        ],
        connections: [
            { id: 'c_ext_to_g', from: { nodeId: 'ext_text', port: 'text' }, to: { nodeId: 'g_merge', port: 'text_1' }, type: 'text' },
            { id: 'c_internal', from: { nodeId: 'g_a', port: 'text' }, to: { nodeId: 'g_merge', port: 'text_2' }, type: 'text' },
            { id: 'c_missing_ext', from: { nodeId: 'ext_empty_chat', port: 'text' }, to: { nodeId: 'g_need_ext', port: 'text_1' }, type: 'text' }
        ],
        groups: [
            {
                id: 'grp_main',
                title: '主处理组',
                color: 'blue',
                x: 320,
                y: 60,
                width: 660,
                height: 440,
                collapsed: false,
                nodeIds: ['g_a', 'g_merge', 'g_frozen'],
                noteIds: ['note_in']
            },
            {
                id: 'grp_missing',
                title: '缺上游组',
                color: 'rose',
                x: 320,
                y: 340,
                width: 320,
                height: 200,
                collapsed: false,
                nodeIds: ['g_need_ext'],
                noteIds: []
            }
        ],
        notes: [
            { id: 'note_in', title: '组内说明', content: '跟着分组走', color: 'amber', x: 380, y: 260, width: 220, height: 120 }
        ]
    }, async app => {
        await app.waitFor("document.querySelectorAll('#groups-layer .canvas-group').length === 2");

        // 1. Collapse grp_main -> hides internal nodes/notes/connections, routes boundary wire read-only
        await app.evaluate("document.querySelector('#grp_main [data-group-action=\"toggle-collapse\"]').click()");
        await app.waitFor("document.getElementById('grp_main').classList.contains('is-collapsed')");
        assert.equal(await app.evaluate("document.getElementById('g_a').classList.contains('group-member-hidden')"), true);
        assert.equal(await app.evaluate("document.getElementById('note_in').classList.contains('group-member-hidden')"), true);
        assert.equal(await app.evaluate("document.querySelector('#connections-group path[data-conn-id=\"c_internal\"]')?.getAttribute('d') || ''"), '');
        assert.equal(await app.evaluate("Boolean(document.querySelector('#connections-group path[data-conn-id=\"c_ext_to_g\"]')?.getAttribute('d'))"), true);
        assert.equal(await app.evaluate("document.querySelector('#connections-group path[data-conn-id=\"c_ext_to_g\"]').classList.contains('collapsed-boundary-connection')"), true);

        // Double-clicking collapsed boundary connection must NOT delete it (read-only)
        await app.evaluate("document.querySelector('#connections-group path[data-conn-id=\"c_ext_to_g\"]').dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }))");
        assert.equal(await app.evaluate("Boolean(document.querySelector('#connections-group path[data-conn-id=\"c_ext_to_g\"]'))"), true);

        // Expand grp_main again
        await app.evaluate("document.querySelector('#grp_main [data-group-action=\"toggle-collapse\"]').click()");
        await app.waitFor("!document.getElementById('grp_main').classList.contains('is-collapsed')");

        // 2. Copy whole group -> pastes new group with members, internal connection, note, and freeze reset to active
        await app.evaluate(`(() => {
            const g = document.getElementById('grp_main'), r = g.getBoundingClientRect();
            g.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 20, clientY: r.top + 14 }));
            document.querySelector('#context-menu [data-org-action="copy-group"]').click();
            document.getElementById('canvas-container').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 900, clientY: 500 }));
            document.getElementById('context-menu-paste-nodes').click();
        })()`);
        await app.waitFor("document.querySelectorAll('#groups-layer .canvas-group').length === 3");
        assert.equal(await app.evaluate("document.querySelectorAll('#notes-layer .canvas-note').length"), 2);
        const copiedChatModes = await app.evaluate(`(() => {
            return [...document.querySelectorAll('#nodes-layer .node')]
                .filter(el => el.id !== 'g_frozen' && el.id !== 'ext_empty_chat' && el.dataset.nodeType === 'TextChat')
                .map(el => el.dataset.executionMode);
        })()`);
        // Fallback check using node count and freeze reset
        const totalNodesAfterGroupPaste = await app.evaluate("document.querySelectorAll('#nodes-layer .node').length");
        assert.equal(totalNodesAfterGroupPaste, 9);
        const frozenCount = await app.evaluate("[...document.querySelectorAll('#nodes-layer .node')].filter(el => el.dataset.executionMode === 'freeze').length");
        assert.equal(frozenCount, 1, 'copied frozen member must reset to active');

        // 3. Run grp_missing -> external upstream ext_empty_chat has no result -> explicit error on g_need_ext without running ext_empty_chat
        await app.evaluate("document.querySelector('#grp_missing [data-group-action=\"run\"]').click()");
        await app.waitFor("document.getElementById('modal-error')?.classList.contains('active') && document.getElementById('error-modal-msg')?.textContent.includes('组外上游')", 15000);
        assert.equal(await app.evaluate("document.getElementById('ext_empty_chat').classList.contains('running')"), false);
        // Close error modal so canvas shortcuts are active again
        await app.evaluate("document.querySelector('#modal-error .modal-close')?.click()");
        await app.waitFor("!document.getElementById('modal-error')?.classList.contains('active')");

        // 4. Select grp_missing and press Delete -> defaults to UNGROUP only (node g_need_ext preserved!)
        await app.evaluate(`(() => {
            const g = document.getElementById('grp_missing'), r = g.getBoundingClientRect();
            g.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: r.left + 20, clientY: r.top + 14 }));
            window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, button: 0 }));
            document.getElementById('canvas-container').dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }));
        })()`);
        await app.waitFor("!document.getElementById('grp_missing')");
        assert.equal(await app.evaluate("Boolean(document.getElementById('g_need_ext'))"), true, 'Delete on group must preserve member nodes by default');

        // 5. Explicit delete group WITH members requires confirmation dialog
        const countBeforeDeleteWithMembers = await app.evaluate("document.querySelectorAll('#nodes-layer .node').length");
        await app.evaluate(`(() => {
            const g = document.getElementById('grp_main'), r = g.getBoundingClientRect();
            g.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 20, clientY: r.top + 14 }));
            document.querySelector('#context-menu [data-org-action="delete-group-with-members"]').click();
        })()`);
        await app.waitFor("[...document.querySelectorAll('button')].some(b => b.textContent.trim() === '确认删除' && b.offsetParent !== null)");
        await app.evaluate("[...document.querySelectorAll('button')].find(b => b.textContent.trim() === '确认删除' && b.offsetParent !== null).click()");
        await app.waitFor("!document.getElementById('grp_main')");
        const countAfterDeleteWithMembers = await app.evaluate("document.querySelectorAll('#nodes-layer .node').length");
        assert.equal(countAfterDeleteWithMembers, countBeforeDeleteWithMembers - 3);
        assert.equal(await app.evaluate("Boolean(document.getElementById('note_in'))"), false);
    });
});
