import test from 'node:test';
import assert from 'node:assert/strict';
import { withAppBrowser, reloadAppBrowser } from './helpers/model-browser.mjs';

const baseSession = {
    autoCheckUpdatesOnLoad: false,
    models: [
        { id: 'chat', modelId: 'chat', name: '受控对话', protocol: 'openai', taskType: 'chat', providerIds: ['p'] }
    ],
    providers: [{ id: 'p', name: '受控供应商', endpoint: 'https://controlled.test/v1', apikey: 'test' }]
};

test('sticky note body fills the available height', async () => {
    await withAppBrowser({
        ...baseSession,
        nodes: [{ id: 't1', type: 'Text', x: 500, y: 100 }],
        connections: [],
        notes: [{ id: 'note_height', x: 100, y: 100, width: 260, height: 400, content: '一行文字\n'.repeat(40) }]
    }, async app => {
        await app.waitFor("Boolean(document.querySelector('#note_height .canvas-note-body'))");
        const measurements = await app.evaluate(`(() => {
            const note = document.querySelector('#note_height');
            const body = note.querySelector('.canvas-note-body');
            return [400, 110, 280].map(height => {
                note.style.height = height + 'px';
                body.scrollTop = body.scrollHeight;
                return {
                    gap: note.clientHeight - body.offsetTop - body.offsetHeight,
                    scrollable: body.scrollTop > 0
                };
            });
        })()`);
        for (const { gap, scrollable } of measurements) {
            assert.ok(Math.abs(gap) <= 1, `Unused height: ${gap}px`);
            assert.ok(scrollable);
        }
    });
});

test('sticky note selects and drags from either field, edits only on double click', async () => {
    await withAppBrowser({
        ...baseSession,
        nodes: [{ id: 't1', type: 'Text', x: 600, y: 100 }],
        connections: [],
        notes: [{ id: 'note_drag', x: 150, y: 170, width: 280, height: 200,
            title: '拖动标题测试内容', content: '拖动正文测试内容' }]
    }, async app => {
        await app.waitFor("Boolean(document.querySelector('#note_drag .canvas-note-body'))");
        const note = "document.querySelector('#note_drag')";
        const gesture = async (selector, count, dx = 0) => {
            const { x, y } = await app.evaluate(selector + '.getBoundingClientRect().toJSON()');
            const mouse = (type, offset) => app.send('Input.dispatchMouseEvent', {
                type, x: x + 14 + offset, y: y + 11, button: 'left',
                buttons: type === 'mouseReleased' ? 0 : 1, clickCount: count
            });
            await mouse('mousePressed', 0);
            if (dx) await mouse('mouseMoved', dx);
            await mouse('mouseReleased', dx);
        };
        for (const part of ['title', 'body']) {
            const field = note + `.querySelector('.canvas-note-${part}')`;
            const left = () => app.evaluate(note + '.getBoundingClientRect().left');
            const before = await left();
            await gesture(field, 1);
            assert.ok(await app.evaluate(note + ".classList.contains('is-selected')"));
            assert.ok(await app.evaluate(`${field}.readOnly && document.activeElement !== ${field}`));
            await gesture(field, 1, 50);
            const moved = await left();
            assert.ok(moved > before + 45);
            assert.ok(await app.evaluate(field + '.readOnly'));
            await gesture(field, 1);
            await gesture(field, 2);
            assert.ok(await app.evaluate(`!${field}.readOnly && document.activeElement === ${field}`));
            await gesture(field, 1, 38);
            assert.equal(await left(), moved);
            assert.ok(await app.evaluate(`${field}.selectionEnd > ${field}.selectionStart`));
            await app.send('Input.insertText', { text: '新内容' });
            assert.ok(await app.evaluate(field + ".value.includes('新内容')"));
            if (part === 'title') {
                await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
                await app.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
            } else {
                await gesture(note + ".querySelector('.canvas-note-title')", 1);
            }
            assert.ok(await app.evaluate(field + '.readOnly'));
        }
        const width = () => app.evaluate(note + '.getBoundingClientRect().width');
        const original = await width();
        await gesture(note + ".querySelector('.canvas-note-resize-handle')", 1, 40);
        assert.ok(await width() > original + 35);
    });
});

test('group resize previews center crossings and commits membership in one undo step', { timeout: 45000 }, async () => {
    await withAppBrowser({
        ...baseSession,
        nodes: [
            { id: 'left', type: 'Text', x: 140, y: 215, text: '海报标题' },
            { id: 'right', type: 'Text', x: 505, y: 215, text: '海报文案' }
        ],
        connections: [],
        groups: [{ id: 'poster', title: '海报创作', x: 90, y: 100, width: 760, height: 430, nodeIds: ['left', 'right'], noteIds: [], color: 'teal' }]
    }, async app => {
        const count = "document.querySelector('.canvas-group-meta')?.textContent";
        const handle = "document.querySelector('.canvas-group-resize-handle').getBoundingClientRect().toJSON()";
        const { x, y } = await app.evaluate(handle);
        const mouse = (type, dx) => app.send('Input.dispatchMouseEvent', {
            type, x: x + 6 + dx, y: y + 6, buttons: type === 'mouseReleased' ? 0 : 1, button: 'left', clickCount: 1
        });
        await mouse('mousePressed', 0);
        await mouse('mouseMoved', -125);
        assert.equal(await app.evaluate("document.querySelector('.group-resize-badge')"), null);
        await mouse('mouseMoved', -285);
        await app.waitFor("document.querySelector('#right .group-resize-badge')?.dataset.action === 'leave'");
        assert.equal(await app.evaluate(count), '2 节点');
        await mouse('mouseReleased', -285);
        await app.waitFor(count + " === '1 节点'");
        await mouse('mousePressed', -285);
        await mouse('mouseMoved', 0);
        await app.waitFor("document.querySelector('#right .group-resize-badge')?.dataset.action === 'join'");
        await mouse('mouseReleased', 0);
        await app.waitFor(count + " === '2 节点'");
        await app.evaluate("document.getElementById('canvas-container').dispatchEvent(new KeyboardEvent('keydown',{key:'z',ctrlKey:true,bubbles:true,cancelable:true}))");
        await app.waitFor(count + " === '1 节点'");
        assert.equal((await app.evaluate(handle)).x, x - 285);
        await mouse('mousePressed', -285);
        await mouse('mouseMoved', 0);
        await app.waitFor("document.querySelector('.group-resize-badge')?.dataset.action === 'join'");
        await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
        await mouse('mouseReleased', 0);
        assert.equal(await app.evaluate(count), '1 节点');
        assert.equal((await app.evaluate(handle)).x, x - 285);
        assert.equal(await app.evaluate("document.querySelector('.group-resize-badge')"), null);
    });
});

test('node crossings preview membership before release and clear on return', { timeout: 45000 }, async () => {
    await withAppBrowser({
        ...baseSession,
        nodes: [{ id: 'member', type: 'Text', x: 150, y: 240, text: '海报文案' }],
        connections: [],
        groups: [
            { id: 'first', title: '海报创作', x: 70, y: 110, width: 370, height: 420, nodeIds: ['member'], noteIds: [], color: 'teal' },
            { id: 'second', title: '定稿', x: 710, y: 110, width: 340, height: 420, nodeIds: [], noteIds: [], color: 'blue' }
        ]
    }, async app => {
        const { x, y } = await app.evaluate("document.getElementById('member').getBoundingClientRect().toJSON()");
        const mouse = (type, dx) => app.send('Input.dispatchMouseEvent', {
            type, x: x + 32 + dx, y: y + 16, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1
        });
        const label = "document.querySelector('#member .group-drag-badge')?.textContent";
        const counts = "Array.from(document.querySelectorAll('.canvas-group-meta'), el => el.textContent)";
        const clear = "!document.querySelector('.group-drag-badge, .is-drop-source, .is-drop-target')";
        await mouse('mousePressed', 0);
        await mouse('mouseMoved', 300);
        await app.waitFor(label + " === '松开移出「海报创作」' && document.querySelector('.is-drop-source')");
        await mouse('mouseMoved', 20);
        await app.waitFor(clear);
        await mouse('mouseMoved', 600);
        await app.waitFor(label + " === '松开转入「定稿」' && document.querySelector('.is-drop-target')");
        assert.deepEqual(await app.evaluate(counts), ['1 节点', '0 节点']);
        await mouse('mouseReleased', 600);
        await app.waitFor(clear);
        assert.deepEqual(await app.evaluate(counts), ['0 节点', '1 节点']);
        await mouse('mousePressed', 600);
        await mouse('mouseMoved', 300);
        await mouse('mouseReleased', 300);
        assert.deepEqual(await app.evaluate(counts), ['0 节点', '0 节点']);
        await mouse('mousePressed', 300);
        await mouse('mouseMoved', 50);
        await app.waitFor(label + " === '松开加入「海报创作」'");
        await mouse('mouseReleased', 50);
        await app.waitFor(clear);
        assert.deepEqual(await app.evaluate(counts), ['1 节点', '0 节点']);
    });
});

test('group grows on drop to uncover its resize handle and undo restores both bounds and node', { timeout: 45000 }, async () => {
    await withAppBrowser({
        ...baseSession,
        nodes: [
            { id: 'headline', type: 'Text', x: 145, y: 225, text: '夏日海报 · 标题' },
            { id: 'copy', type: 'Text', x: 450, y: 225, text: '夏日海报 · 正文' }
        ],
        connections: [],
        groups: [{ id: 'poster', title: '海报创作', x: 90, y: 100, width: 680, height: 430,
            nodeIds: ['headline', 'copy'], noteIds: [], color: 'teal' }]
    }, async app => {
        const group = "document.querySelector('.canvas-group').getBoundingClientRect()";
        const member = "document.getElementById('copy').getBoundingClientRect()";
        const initial = await app.evaluate(group + '.toJSON()');
        const { x, y } = await app.evaluate(member + '.toJSON()');
        const mouse = (type, dx, dy) => app.send('Input.dispatchMouseEvent', {
            type, x: x + 32 + dx, y: y + 16 + dy, buttons: type === 'mouseReleased' ? 0 : 1, button: 'left', clickCount: 1
        });
        await mouse('mousePressed', 0, 0);
        await mouse('mouseMoved', 155, 165);
        await app.waitFor(member + '.x > ' + (x + 130));
        assert.equal(await app.evaluate(group + '.width'), initial.width);
        await mouse('mouseReleased', 155, 165);
        const grown = await app.evaluate(group + '.toJSON()');
        const moved = await app.evaluate(member + '.toJSON()');
        assert.ok(grown.right >= moved.right + 20 && grown.bottom >= moved.bottom + 20);
        assert.equal(grown.left, initial.left);
        assert.equal(grown.top, initial.top);
        assert.equal(await app.evaluate("document.querySelector('.canvas-group-meta').textContent"), '2 节点');
        await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'z', code: 'KeyZ', modifiers: 2, windowsVirtualKeyCode: 90 });
        await app.waitFor(member + '.x === ' + x);
        assert.deepEqual(await app.evaluate(group + '.toJSON()'), initial);
    });
});

test('undersized saved groups fit on load and follow member resizing across reload', { timeout: 45000 }, async () => {
    await withAppBrowser({
        ...baseSession,
        nodes: [{ id: 'member', type: 'Text', x: 200, y: 220, text: '海报文案' }],
        connections: [],
        groups: [{ id: 'group', title: '海报创作', x: 195, y: 200, width: 220, height: 150, nodeIds: ['member'], noteIds: [], color: 'teal' }]
    }, async app => {
        const group = "document.querySelector('.canvas-group').getBoundingClientRect()";
        const member = "document.getElementById('member').getBoundingClientRect()";
        const bounds = await app.evaluate(group + '.toJSON()');
        const original = await app.evaluate(member + '.toJSON()');
        assert.ok(bounds.left < original.left && bounds.top < original.top - 50);
        assert.ok(bounds.right > original.right && bounds.bottom > original.bottom);
        const handle = await app.evaluate("document.querySelector('#member .node-resize-handle--bottom-right').getBoundingClientRect().toJSON()");
        const x = handle.x + handle.width / 2, y = handle.y + handle.height / 2;
        await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
        await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x + 100, y: y + 80, buttons: 1 });
        await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x + 100, y: y + 80, button: 'left', clickCount: 1 });
        await app.waitFor(group + '.right > ' + (bounds.right + 60));
        const grown = await app.evaluate(group + '.toJSON()');
        assert.ok(grown.bottom > bounds.bottom + 40);
        await reloadAppBrowser(app);
        await app.waitFor("document.querySelector('.canvas-group')");
        assert.deepEqual(await app.evaluate(group + '.toJSON()'), grown);
    });
});

test('dragging a member keeps the group fill stable', { timeout: 45000 }, async () => {
    await withAppBrowser({
        ...baseSession,
        nodes: [{ id: 'member', type: 'Text', x: 200, y: 220, text: '海报文案' }],
        connections: [],
        groups: [{ id: 'group', title: '海报创作', x: 90, y: 100, width: 780, height: 520, nodeIds: ['member'], noteIds: [], color: 'teal' }]
    }, async app => {
        const group = "document.querySelector('.canvas-group')";
        const fill = 'getComputedStyle(' + group + ').backgroundColor';
        const initial = await app.evaluate(fill);
        const { x, y } = await app.evaluate("document.getElementById('member').getBoundingClientRect().toJSON()");
        await app.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: x + 32, y: y + 16, button: 'left', clickCount: 1 });
        assert.equal(await app.evaluate(fill), initial);
        await app.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x + 120, y: y + 60, buttons: 1, button: 'left' });
        await app.waitFor(`document.getElementById('member').getBoundingClientRect().x > ${x + 20}`);
        assert.equal(await app.evaluate(group + ".classList.contains('is-drop-target')"), false);
        assert.equal(await app.evaluate(fill), initial);
        await app.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x + 120, y: y + 60, button: 'left', clickCount: 1 });
        assert.equal(await app.evaluate(fill), initial);
    });
});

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
            if (!title.readOnly || !body.readOnly) throw new Error('New notes must start in selection mode');
            title.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
            title.value = '阶段备注';
            title.dispatchEvent(new Event('input', { bubbles: true }));
            body.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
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
        assert.deepEqual(await app.evaluate(`[...document.querySelectorAll('#grp_main .canvas-group-header button')]
            .map(button => button.dataset.groupAction)`), ['toggle-collapse']);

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
        const totalNodesAfterGroupPaste = await app.evaluate("document.querySelectorAll('#nodes-layer .node').length");
        assert.equal(totalNodesAfterGroupPaste, 9);
        const frozenCount = await app.evaluate("[...document.querySelectorAll('#nodes-layer .node')].filter(el => el.dataset.executionMode === 'freeze').length");
        assert.equal(frozenCount, 1, 'copied frozen member must reset to active');

        // 3. Run grp_missing -> external upstream ext_empty_chat has no result -> explicit error on g_need_ext without running ext_empty_chat
        await app.evaluate(`
            document.querySelector('#grp_missing .canvas-group-header').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, button: 2 }));
            document.querySelector('[data-org-action="run-group"][data-org-group-id="grp_missing"]').click();
        `);
        await app.waitFor("document.querySelector('#g_need_ext.error .node-failure-indicator:not(.hidden)')");
        await app.evaluate("document.querySelector('#g_need_ext .node-failure-indicator').click()");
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

test('sticky note shareWithAgent toggle injects live into Prompt Agent without leaking when off or polluting memory', { timeout: 60000 }, async () => {
    const config = {
        autoCheckUpdatesOnLoad: false,
        autoRetry: false,
        models: [{ id: 'chat', modelId: 'chat', name: '受控对话', protocol: 'openai', taskType: 'chat', providerIds: ['p'] }],
        providers: [{ id: 'p', name: '受控供应商', endpoint: 'https://controlled.test/v1', apikey: 'test' }],
        nodes: [
            { id: 't1', type: 'Text', customTitle: '文案节点', text: '测试文本', x: 120, y: 120 }
        ],
        connections: [],
        groups: [
            { id: 'grp_agent', title: '文案组', color: 'teal', x: 80, y: 80, width: 340, height: 280, collapsed: false, nodeIds: ['t1'], noteIds: ['note_agent'] }
        ],
        notes: [
            { id: 'note_agent', title: '创作方向', content: 'UNIQUE_STICKY_NOTE_SIGNAL_42', color: 'amber', x: 120, y: 240, width: 240, height: 140, shareWithAgent: false }
        ]
    };

    await withAppBrowser(config, async app => {
        await app.send('Page.addScriptToEvaluateOnNewDocument', {
            source: `
                window.agentNoteRequests = [];
                window.agentNoteReply = { intent: 'chat', message: '收到' };
                const origFetch = window.fetch;
                window.fetch = async (url, options = {}) => {
                    if (String(url) === '/proxy' && options.body) {
                        const body = JSON.parse(options.body);
                        if (body.messages) {
                            window.noteStatus = document.querySelector('.prompt-agent-processing-notes')?.textContent || '';
                            window.agentNoteRequests.push(body);
                            return Response.json({ choices: [{ message: { content: JSON.stringify(window.agentNoteReply) } }] });
                        }
                    }
                    return origFetch(url, options);
                };`
        });
        await reloadAppBrowser(app);
        await app.waitFor("Boolean(document.querySelector('#note_agent .canvas-note-agent-toggle'))");

        const sendPrompt = async (text) => {
            const beforeCount = await app.evaluate("window.agentNoteRequests.length");
            await app.evaluate(`(() => {
                if (!document.getElementById('prompt-agent-panel').classList.contains('active')) {
                    document.getElementById('btn-prompt-agent').click();
                }
                const modelBtn = document.querySelector('#prompt-agent-model + button');
                if (modelBtn && !document.querySelector('#prompt-agent-model').value) {
                    modelBtn.click();
                    document.querySelector('#prompt-agent-model-menu [data-model-id=chat][data-provider-id=p]')?.click();
                }
                const input = document.getElementById('prompt-agent-input');
                input.value = ${JSON.stringify(text)};
                input.dispatchEvent(new Event('input', { bubbles: true }));
                document.getElementById('prompt-agent-send').click();
            })()`);
            await app.waitFor(`window.agentNoteRequests.length === ${beforeCount + 1} && document.getElementById('prompt-agent-cancel').hidden`, 15000);
            return app.evaluate(`window.agentNoteRequests[${beforeCount}].messages.at(-1).content`);
        };

        // 1. Default shareWithAgent=false -> private note text must NOT appear in Prompt Agent request
        assert.equal(await app.evaluate("document.querySelector('#note_agent .canvas-note-agent-toggle').getAttribute('aria-pressed')"), 'false');
        assert.match(await app.evaluate("document.querySelector('#note_agent .canvas-note-agent-toggle').title"), /每次发消息/);
        const firstPayloadText = await sendPrompt('第一轮提问');
        assert.equal(await app.evaluate('window.noteStatus'), '');
        assert.equal(firstPayloadText.includes('UNIQUE_STICKY_NOTE_SIGNAL_42'), false);
        const firstPayload = JSON.parse(firstPayloadText);
        assert.equal(firstPayload.sharedCanvasNotes, undefined);
        assert.equal(firstPayload.canvas.groups.length, 1);
        assert.equal(firstPayload.canvas.page.nodes.find(n => n.id === 't1').groupId, 'grp_agent');

        // 2. Toggle shareWithAgent=true -> live-injected in sharedCanvasNotes
        await app.evaluate("document.querySelector('#note_agent .canvas-note-agent-toggle').click()");
        await app.waitFor("document.querySelector('#note_agent .canvas-note-agent-toggle').getAttribute('aria-pressed') === 'true'");
        const secondPayloadText = await sendPrompt('第二轮提问');
        assert.equal(await app.evaluate('window.noteStatus'), '正在使用 1 张便签');
        assert.equal(secondPayloadText.split('UNIQUE_STICKY_NOTE_SIGNAL_42').length, 2);
        assert.equal(await app.evaluate("Boolean(document.querySelector('.prompt-agent-processing-notes'))"), false);
        const secondPayload = JSON.parse(secondPayloadText);
        assert.equal(Array.isArray(secondPayload.sharedCanvasNotes), true);
        assert.equal(secondPayload.sharedCanvasNotes.length, 1);
        assert.equal(secondPayload.sharedCanvasNotes[0].content, 'UNIQUE_STICKY_NOTE_SIGNAL_42');
        assert.equal(secondPayload.sharedCanvasNotes[0].groupId, 'grp_agent');
        assert.equal(secondPayload.workflowMemory.includes('UNIQUE_STICKY_NOTE_SIGNAL_42'), false);

        // 3. Toggle shareWithAgent=false -> immediately exits context with no memory residue
        await app.evaluate("document.querySelector('#note_agent .canvas-note-agent-toggle').click()");
        await app.waitFor("document.querySelector('#note_agent .canvas-note-agent-toggle').getAttribute('aria-pressed') === 'false'");
        const thirdPayloadText = await sendPrompt('第三轮提问');
        assert.equal(await app.evaluate('window.noteStatus'), '');
        assert.equal(thirdPayloadText.includes('UNIQUE_STICKY_NOTE_SIGNAL_42'), false);
        const thirdPayload = JSON.parse(thirdPayloadText);
        assert.equal(thirdPayload.sharedCanvasNotes, undefined);
        assert.equal(thirdPayload.workflowMemory.includes('UNIQUE_STICKY_NOTE_SIGNAL_42'), false);

        // 4. Built-in Agent CanvasPlan applies groupOperations + noteOperations atomically and undoes in one step
        await app.evaluate(`window.agentNoteReply = {
            intent: 'generate',
            message: '已准备新建分组与便签方案',
            canvasPlan: {
                version: 1,
                steps: [],
                groupOperations: [{ id: 'g_plan', action: 'create', title: 'Agent 新建组', color: 'violet' }],
                noteOperations: [{ id: 'n_plan', action: 'create', title: 'Agent 便签', content: '方案说明', color: 'blue', groupId: 'g_plan', shareWithAgent: true }]
            }
        }`);
        await sendPrompt('先预览帮我新建一个分组和便签');
        await app.waitFor("document.querySelectorAll('.prompt-agent-canvas-plan').length === 1", 15000);
        await app.evaluate("[...document.querySelectorAll('.prompt-agent-canvas-plan .prompt-agent-canvas-actions button')].find(b => b.textContent.includes('仅应用') || b.textContent.includes('应用')).click()");
        await app.waitFor("document.querySelectorAll('#groups-layer .canvas-group').length === 2 && document.querySelectorAll('#notes-layer .canvas-note').length === 2 && document.querySelector('.prompt-agent-canvas-plan [role=status]')?.textContent?.includes('已应用并保存')", 15000);
        await app.evaluate("[...document.querySelectorAll('.prompt-agent-canvas-plan .prompt-agent-canvas-actions button')].find(b => b.textContent.includes('撤销') && !b.disabled).click()");
        await app.waitFor("document.querySelectorAll('#groups-layer .canvas-group').length === 1 && document.querySelectorAll('#notes-layer .canvas-note').length === 1", 15000);
    });
});
