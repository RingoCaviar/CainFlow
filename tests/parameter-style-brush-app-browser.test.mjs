import test from 'node:test';
import assert from 'node:assert/strict';
import { withAppBrowser } from './helpers/app-browser.mjs';
import { bindFixtureModels } from './fixtures/model-api/consumer.mjs';

const baseSession = bindFixtureModels({
    autoCheckUpdatesOnLoad: false,
    models: [
        { id: 'img-a', modelId: 'gpt-image-1', name: '模型 A', protocol: 'openai', taskType: 'image', providerIds: ['p'] },
        { id: 'img-b', modelId: 'gpt-image-2', name: '模型 B', protocol: 'openai', taskType: 'image', providerIds: ['p'] }
    ],
    providers: [{ id: 'p', name: '受控供应商', endpoint: 'https://controlled.test/v1', apikey: 'test' }],
    nodes: [
        { id: 'gen_src', type: 'ImageGenerate', x: 60, y: 120, customTitle: '源生图', prompt: '源提示词', apiConfigId: 'img-b', providerId: 'p', quality: 'high', generationCount: 2 },
        { id: 'gen_dst1', type: 'ImageGenerate', x: 440, y: 120, customTitle: '目标生图1', prompt: '保留提示词1', apiConfigId: 'img-a', providerId: 'p', quality: 'low', generationCount: 1 },
        { id: 'gen_dst2', type: 'ImageGenerate', x: 820, y: 120, customTitle: '锁定生图2', prompt: '保留提示词2', apiConfigId: 'img-a', providerId: 'p', quality: 'low', generationCount: 1, executionMode: 'freeze', isSucceeded: true, mediaAssetKeys: ['media:locked'] },
        { id: 'txt_other', type: 'Text', x: 60, y: 500, text: '其他类型文本' },
        { id: 'ecom_excluded', type: 'ECommerceImageSet', x: 440, y: 500 }
    ],
    connections: []
});

test('parameter style copy/paste syncs whitelisted fields, preserves prompts/freeze, skips incompatible types, and uses single atomic undo', { timeout: 45000 }, async () => {
    await withAppBrowser(baseSession, async app => {
        // ECommerceImageSet does NOT show copy parameter style in context menu
        await app.evaluate(`(() => {
            const el = document.getElementById('ecom_excluded'), r = el.getBoundingClientRect();
            el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 20, clientY: r.top + 20 }));
        })()`);
        assert.equal(await app.evaluate("getComputedStyle(document.getElementById('context-menu-copy-param-style')).display"), 'none');
        await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });

        // Copy style from gen_src via context menu
        await app.evaluate(`(() => {
            const el = document.getElementById('gen_src'), r = el.getBoundingClientRect();
            el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 20, clientY: r.top + 20 }));
            document.getElementById('context-menu-copy-param-style').click();
        })()`);
        await app.waitFor("[...document.querySelectorAll('.toast')].some(t => t.textContent.includes('已复制「源生图」的参数样式'))");

        // Multi-select gen_dst1 + gen_dst2 (frozen) + txt_other (wrong type) and paste via Ctrl+Alt+V
        await app.evaluate(`(() => {
            for (const [idx, id] of ['gen_dst1', 'gen_dst2', 'txt_other'].entries()) {
                const el = document.getElementById(id), r = el.getBoundingClientRect();
                el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, ctrlKey: idx > 0, clientX: r.left + 15, clientY: r.top + 15 }));
                window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
            }
            document.getElementById('canvas-container').focus();
        })()`);
        await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'v', code: 'KeyV', modifiers: 3 });
        await app.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'v', code: 'KeyV', modifiers: 3 });

        await app.waitFor("document.getElementById('gen_dst1-apiconfig')?.value === 'img-b' && document.getElementById('gen_dst2-apiconfig')?.value === 'img-b'");
        // Prompts & Freeze mode MUST be preserved!
        assert.equal(await app.evaluate("document.getElementById('gen_dst1-prompt').value"), '保留提示词1');
        assert.equal(await app.evaluate("document.getElementById('gen_dst2-prompt').value"), '保留提示词2');
        assert.equal(await app.evaluate("document.getElementById('gen_dst2').dataset.executionMode"), 'freeze');
        assert.ok(await app.evaluate("[...document.querySelectorAll('.toast')].some(t => t.textContent.includes('跳过 1 个'))"));

        // Single atomic Undo reverts BOTH gen_dst1 and gen_dst2 back to img-a
        await app.evaluate("document.getElementById('canvas-container').dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }))");
        await app.waitFor("document.getElementById('gen_dst1-apiconfig')?.value === 'img-a' && document.getElementById('gen_dst2-apiconfig')?.value === 'img-a'");
    });
});

test('continuous parameter brush mode shows floating banner, applies per-click independent undo, and exits on Esc', { timeout: 45000 }, async () => {
    await withAppBrowser(baseSession, async app => {
        // Start brush mode from gen_src via context menu
        await app.evaluate(`(() => {
            const el = document.getElementById('gen_src'), r = el.getBoundingClientRect();
            el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 20, clientY: r.top + 20 }));
            document.getElementById('context-menu-start-param-brush').click();
        })()`);
        await app.waitFor("Boolean(document.querySelector('.parameter-brush-mode-notice'))");
        assert.match(await app.evaluate("document.querySelector('.parameter-brush-mode-notice').textContent"), /参数样式刷 · 源生图/);

        // Click source node itself -> silently ignored (still 0 applied)
        await app.evaluate(`(() => {
            const el = document.getElementById('gen_src'), r = el.getBoundingClientRect();
            el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, clientX: r.left + 20, clientY: r.top + 20 }));
        })()`);
        assert.equal(await app.evaluate("document.querySelector('.parameter-brush-mode-notice').textContent.includes('已应用')"), false);

        // Click gen_dst1 -> applies and updates banner count to 1
        await app.evaluate(`(() => {
            const el = document.getElementById('gen_dst1'), r = el.getBoundingClientRect();
            el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, clientX: r.left + 20, clientY: r.top + 20 }));
        })()`);
        await app.waitFor("document.getElementById('gen_dst1-apiconfig')?.value === 'img-b'");
        assert.match(await app.evaluate("document.querySelector('.parameter-brush-mode-notice').textContent"), /已应用 1 个/);

        // Click gen_dst2 -> applies and updates banner count to 2
        await app.evaluate(`(() => {
            const el = document.getElementById('gen_dst2'), r = el.getBoundingClientRect();
            el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, clientX: r.left + 20, clientY: r.top + 20 }));
        })()`);
        await app.waitFor("document.getElementById('gen_dst2-apiconfig')?.value === 'img-b'");
        assert.match(await app.evaluate("document.querySelector('.parameter-brush-mode-notice').textContent"), /已应用 2 个/);

        // Escape exits brush mode and hides banner
        await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
        await app.waitFor("!document.querySelector('.parameter-brush-mode-notice')");

        // Independent Undo reverts ONLY gen_dst2 while gen_dst1 stays img-b
        await app.evaluate("document.getElementById('canvas-container').dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }))");
        await app.waitFor("document.getElementById('gen_dst2-apiconfig')?.value === 'img-a'");
        assert.equal(await app.evaluate("document.getElementById('gen_dst1-apiconfig')?.value"), 'img-b');

        // Start brush mode again and exit via right-click without opening context menu
        await app.evaluate(`(() => {
            const el = document.getElementById('gen_src'), r = el.getBoundingClientRect();
            el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 20, clientY: r.top + 20 }));
            document.getElementById('context-menu-start-param-brush').click();
        })()`);
        await app.waitFor("Boolean(document.querySelector('.parameter-brush-mode-notice'))");
        await app.evaluate(`(() => {
            const canvas = document.getElementById('canvas-container');
            canvas.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 2, clientX: 500, clientY: 600 }));
            canvas.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 500, clientY: 600 }));
        })()`);
        await app.waitFor("!document.querySelector('.parameter-brush-mode-notice')");
        assert.equal(await app.evaluate("document.getElementById('context-menu').classList.contains('hidden')"), true, 'right-click exit must not open context menu');
    });
});

test('inline carrier (TextSplit) syncs delimiter & outputCount while preserving text content via Ctrl+K command palette', { timeout: 45000 }, async () => {
    await withAppBrowser({
        ...baseSession,
        nodes: [
            { id: 'split_src', type: 'TextSplit', x: 60, y: 120, text: '源文本', delimiter: '---', outputCount: 4 },
            { id: 'split_dst', type: 'TextSplit', x: 460, y: 120, text: '目标保留文本', delimiter: ',', outputCount: 2 }
        ]
    }, async app => {
        // Select split_src and copy parameter style via Ctrl+K
        await app.evaluate(`(() => {
            const el = document.getElementById('split_src'), r = el.getBoundingClientRect();
            el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, clientX: r.left + 15, clientY: r.top + 15 }));
            window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
        })()`);
        await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'k', code: 'KeyK', modifiers: 2 });
        await app.waitFor("Boolean(document.querySelector('.command-palette-item[data-command-id=\"ctx:param-style-copy\"]'))");
        await app.evaluate("document.querySelector('.command-palette-item[data-command-id=\"ctx:param-style-copy\"]').click()");

        // Select split_dst and paste parameter style via Ctrl+K
        await app.evaluate(`(() => {
            const el = document.getElementById('split_dst'), r = el.getBoundingClientRect();
            el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, clientX: r.left + 15, clientY: r.top + 15 }));
            window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
        })()`);
        await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'k', code: 'KeyK', modifiers: 2 });
        await app.waitFor("Boolean(document.querySelector('.command-palette-item[data-command-id=\"ctx:param-style-paste\"]'))");
        await app.evaluate("document.querySelector('.command-palette-item[data-command-id=\"ctx:param-style-paste\"]').click()");

        await app.waitFor("document.getElementById('split_dst-delimiter')?.value === '---' && document.getElementById('split_dst-output-count')?.value === '4'");
        assert.equal(await app.evaluate("document.getElementById('split_dst')?.textContent?.includes('源文本')"), false, 'source TextSplit text must not overwrite target');
    });
});
