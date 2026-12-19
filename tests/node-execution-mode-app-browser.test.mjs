import test from 'node:test';
import assert from 'node:assert/strict';
import { withAppBrowser, reloadAppBrowser } from './helpers/app-browser.mjs';
import { runWorkflowShortcut } from './helpers/workflow-run-shortcut.mjs';

const baseSession = {
    autoCheckUpdatesOnLoad: false,
    models: [
        { id: 'chat', modelId: 'chat', name: '受控对话', protocol: 'openai', taskType: 'chat', providerIds: ['p'] },
        { id: 'image', modelId: 'gpt-image-1', name: '受控图片', protocol: 'openai', taskType: 'image', providerIds: ['p'] }
    ],
    providers: [{ id: 'p', name: '受控供应商', endpoint: 'https://controlled.test/v1', apikey: 'test' }]
};

test('freeze becomes clickable when a fresh result completes', { timeout: 45000 }, async () => {
    await withAppBrowser({
        ...baseSession,
        nodes: [
            { id: 'source', type: 'Text', x: 120, y: 200, text: '雨夜里的霓虹街道' },
            { id: 'merged', type: 'TextMerge', x: 560, y: 200 }
        ],
        connections: [{ id: 'wire', from: { nodeId: 'source', port: 'text' }, to: { nodeId: 'merged', port: 'text_1' }, type: 'text' }]
    }, async app => {
        const lock = "document.querySelector('#merged .node-mode-freeze-btn')";
        assert.equal(await app.evaluate(lock + '.disabled'), true);
        await app.evaluate(runWorkflowShortcut);
        await app.waitFor("document.querySelector('#merged.completed:not(.running-locked)')");
        assert.equal(await app.evaluate(lock + '.disabled'), false);
        await app.evaluate(lock + '.click()');
        await app.waitFor("document.getElementById('merged').dataset.executionMode === 'freeze'");
        await app.waitFor(`(async () => {
            const session = await fetch('/api/storage/documents/session').then(r => r.json());
            const node = session.value?.nodes?.find(n => n.id === 'merged');
            return node?.executionMode === 'freeze' && node.texts?.[0] === '雨夜里的霓虹街道';
        })()`);
        await reloadAppBrowser(app);
        await app.evaluate(lock + '.click()');
        await app.waitFor("document.getElementById('merged').dataset.executionMode === 'active'");
        assert.equal(await app.evaluate(lock + '.disabled'), false);
    });
});

test('legacy enabled:false and TextChat.fixed:true migrate to executionMode and persist across reload', { timeout: 45000 }, async () => {
    await withAppBrowser({
        ...baseSession,
        nodes: [
            { id: 'n_disabled', type: 'Text', x: 60, y: 120, enabled: false, text: 'off' },
            { id: 'n_chat', type: 'TextChat', x: 380, y: 120, fixed: true, isSucceeded: true, lastText: 'cached reply', apiConfigId: 'chat', providerId: 'p' },
            { id: 'n_resize', type: 'ImageResize', x: 700, y: 120 }
        ],
        connections: []
    }, async app => {
        assert.equal(await app.evaluate("document.getElementById('n_disabled').dataset.executionMode"), 'disabled');
        assert.equal(await app.evaluate("document.getElementById('n_chat').dataset.executionMode"), 'freeze');
        assert.equal(await app.evaluate("document.getElementById('n_resize').dataset.executionMode"), 'active');

        // Toggle bypass on ImageResize via header button -> persists and supports single undo
        await app.evaluate("document.querySelector('#n_resize .node-mode-bypass-btn').click()");
        await app.waitFor("document.getElementById('n_resize').dataset.executionMode === 'bypass'");

        // Undo restores active; Redo restores bypass
        await app.evaluate("document.getElementById('canvas-container').dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }))");
        await app.waitFor("document.getElementById('n_resize')?.dataset.executionMode === 'active' && [...document.querySelectorAll('.toast')].some(t => t.textContent.includes('已撤回上一步操作'))");
        await app.evaluate("document.getElementById('canvas-container').dispatchEvent(new KeyboardEvent('keydown', { key: 'y', ctrlKey: true, bubbles: true, cancelable: true }))");
        await app.waitFor("document.getElementById('n_resize')?.dataset.executionMode === 'bypass' && [...document.querySelectorAll('.toast')].some(t => t.textContent.includes('已重做上一步操作'))");

        // Wait for autosave to persist executionMode and enabled compat field
        await app.waitFor(`(async () => {
            const s = await fetch('/api/storage/documents/session').then(r => r.json());
            const r = s.value?.nodes?.find(n => n.id === 'n_resize');
            const d = s.value?.nodes?.find(n => n.id === 'n_disabled');
            return r?.executionMode === 'bypass' && r?.enabled === true && d?.executionMode === 'disabled' && d?.enabled === false;
        })().catch(() => false)`);

        await reloadAppBrowser(app);
        await app.waitFor("document.getElementById('n_resize')?.dataset.executionMode === 'bypass'");
        assert.equal(await app.evaluate("document.getElementById('n_chat').dataset.executionMode"), 'freeze');
        assert.equal(await app.evaluate("document.getElementById('n_disabled').dataset.executionMode"), 'disabled');
    });
});

test('B/L shortcuts, batch skip summary, copy semantics, freeze single-run guard and chained bypass passthrough', { timeout: 45000 }, async () => {
    await withAppBrowser({
        ...baseSession,
        nodes: [
            { id: 'src', type: 'ImageImport', x: 60, y: 120 },
            { id: 't1', type: 'Text', x: 60, y: 420, text: 'ORIGIN_TEXT' },
            { id: 't2', type: 'Text', x: 380, y: 420, text: 'SHOULD_BE_BYPASSED' },
            { id: 't3', type: 'Text', x: 700, y: 420, text: '' },
            { id: 'frozen_chat', type: 'TextChat', x: 700, y: 120, executionMode: 'freeze', isSucceeded: true, lastText: 'LOCKED_REPLY', apiConfigId: 'chat', providerId: 'p', prompt: 'initial' }
        ],
        connections: [
            { id: 'c1', from: { nodeId: 't1', port: 'text' }, to: { nodeId: 't2', port: 'text' }, type: 'text' },
            { id: 'c2', from: { nodeId: 't2', port: 'text' }, to: { nodeId: 't3', port: 'text' }, type: 'text' }
        ]
    }, async app => {
        // Unsupported bypass button on ImageImport is disabled
        assert.equal(await app.evaluate("document.querySelector('#src .node-mode-bypass-btn').disabled"), true);

        // Multi-select ImageImport (unsupported bypass) + t2 (supported) and press B -> t2 bypassed, src skipped with toast
        await app.evaluate(`(() => {
            const a = document.getElementById('src'), ra = a.getBoundingClientRect();
            a.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, clientX: ra.left + 15, clientY: ra.top + 15 }));
            window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
            const b = document.getElementById('t2'), rb = b.getBoundingClientRect();
            b.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, ctrlKey: true, clientX: rb.left + 15, clientY: rb.top + 15 }));
            window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
        })()`);
        await app.waitFor("document.querySelectorAll('#nodes-layer .node.selected').length === 2");
        await app.evaluate("document.getElementById('canvas-container').focus()");
        await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'b', code: 'KeyB' });
        await app.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'b', code: 'KeyB' });
        await app.waitFor("document.getElementById('t2').dataset.executionMode === 'bypass'");
        assert.equal(await app.evaluate("document.getElementById('src').dataset.executionMode"), 'active');
        assert.ok(await app.evaluate("[...document.querySelectorAll('.toast')].some(t => t.textContent.includes('跳过 1 个'))"));

        // Editing parameter on frozen node does NOT auto-unlock it
        await app.evaluate(`(() => {
            const p = document.getElementById('frozen_chat-prompt');
            if (p) { p.value = 'edited prompt'; p.dispatchEvent(new Event('input', { bubbles: true })); }
        })()`);
        assert.equal(await app.evaluate("document.getElementById('frozen_chat').dataset.executionMode"), 'freeze');

        // Single-running frozen node via context menu is intercepted with warning toast
        await app.evaluate(`(() => {
            const el = document.getElementById('frozen_chat'), r = el.getBoundingClientRect();
            el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 20, clientY: r.top + 20 }));
            document.getElementById('context-menu-run-to-here').click();
        })()`);
        await app.waitFor("[...document.querySelectorAll('.toast')].some(t => t.textContent.includes('已锁定结果，请先解除锁定'))");

        // Copy semantics: copy bypassed t2 + frozen_chat, paste -> bypass retained, freeze reset to active
        await app.evaluate(`(() => {
            const a = document.getElementById('t2'), ra = a.getBoundingClientRect();
            a.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, clientX: ra.left + 15, clientY: ra.top + 15 }));
            window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
            const b = document.getElementById('frozen_chat'), rb = b.getBoundingClientRect();
            b.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, ctrlKey: true, clientX: rb.left + 15, clientY: rb.top + 15 }));
            window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
            b.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: rb.left + 20, clientY: rb.top + 20 }));
            document.getElementById('context-menu-copy-nodes').click();
            document.getElementById('canvas-container').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 500, clientY: 600 }));
            document.getElementById('context-menu-paste-nodes').click();
        })()`);
        await app.waitFor("document.querySelectorAll('#nodes-layer .node').length === 7");
        const pastedModes = await app.evaluate(`(() => {
            const originals = new Set(['src', 't1', 't2', 't3', 'frozen_chat']);
            return [...document.querySelectorAll('#nodes-layer .node')]
                .filter(n => !originals.has(n.id))
                .map(n => ({ isChat: n.classList.contains('node-chat'), mode: n.dataset.executionMode }));
        })()`);
        assert.equal(pastedModes.find(m => !m.isChat)?.mode, 'bypass', 'copied bypass node retains bypass');
        assert.equal(pastedModes.find(m => m.isChat)?.mode, 'active', 'copied freeze node resets to active');

        // Run to t3: bypassed t2 passes ORIGIN_TEXT through to t3 without running t2
        await app.evaluate(`(() => {
            const el = document.getElementById('t3'), r = el.getBoundingClientRect();
            el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 20, clientY: r.top + 20 }));
            document.getElementById('context-menu-run-to-here').click();
        })()`);
        await app.waitFor("document.querySelector('#t3')?.classList.contains('completed')");
        const mergedText = await app.evaluate("document.getElementById('t3-text')?.value || ''");
        assert.equal(mergedText, 'ORIGIN_TEXT', 'bypassed t2 passes ORIGIN_TEXT directly to downstream t3');
    });
});
