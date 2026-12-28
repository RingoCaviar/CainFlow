import test from 'node:test';
import assert from 'node:assert/strict';
import { withAppBrowser } from './helpers/app-browser.mjs';

const baseSession = {
    autoCheckUpdatesOnLoad: false,
    models: [
        { id: 'chat', modelId: 'chat', name: '受控对话', protocol: 'openai', taskType: 'chat', providerIds: ['p'] }
    ],
    providers: [{ id: 'p', name: '受控供应商', endpoint: 'https://controlled.test/v1', apikey: 'test' }],
    nodes: [
        { id: 'n_hero', type: 'Text', x: 80, y: 120, customTitle: '主视觉提示词', text: '赛博朋克霓虹雨夜海报' },
        { id: 'n_far', type: 'ImageResize', x: 2400, y: 1800, customTitle: '远端缩放节点' }
    ],
    connections: []
};

async function pressCtrlK(app) {
    await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'k', code: 'KeyK', modifiers: 2 });
    await app.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'k', code: 'KeyK', modifiers: 2 });
}

test('palette opens real panels and workflow file actions', { timeout: 45000 }, async () => {
    await withAppBrowser(baseSession, async app => {
        async function run(command, query) {
            await pressCtrlK(app);
            await app.waitFor("document.activeElement.classList.contains('command-palette-input')");
            await app.send('Input.insertText', { text: query });
            await app.evaluate(`document.querySelector('[data-command-id="action:${command}"]').click()`);
        }
        await app.evaluate(`document.addEventListener('click', e => {
            if (e.target.matches('#import-file, #workflow-package-file, a[download]')) {
                e.preventDefault();
                window.fileAction = e.target.download || e.target.id;
            }
        }, true)`);
        await run('import-package', '导入项目包');
        assert.equal(await app.evaluate('window.fileAction'), 'workflow-package-file');
        await run('export-package', '导出当前项目包');
        await app.waitFor("window.fileAction?.endsWith('.cainflow')");
        await run('import-workflow', '导入工作流');
        assert.equal(await app.evaluate('window.fileAction'), 'import-file');
        await run('export-workflow', '导出当前工作流');
        assert.match(await app.evaluate('window.fileAction'), /^CainFlow_Project_.*\.json$/);
        for (let i = 0; i < 2; i++) {
            await run('open-asset-kit', '素材夹');
            assert.equal(await app.evaluate("document.getElementById('asset-kit-drawer').classList.contains('active')"), true);
        }
        await run('open-history', '生成历史');
        await app.waitFor("document.querySelector('#history-sidebar.active')");
        await run('open-help', '快捷键');
        await app.waitFor("document.querySelector('#help-panel.active')");
        await run('open-agent', 'Agent');
        await app.waitFor("document.querySelector('#prompt-agent-panel.active')");
        await run('open-settings', '设置');
        await app.waitFor("!document.querySelector('#settings-modal').classList.contains('hidden')");
    });
});

test('Ctrl+K opens from canvas and text inputs, toggles closed with focus restore, ignores composition and higher modals', { timeout: 45000 }, async () => {
    await withAppBrowser(baseSession, async app => {
        // 1. Open from inside a node textarea, toggle close restores focus to that textarea
        await app.evaluate("document.getElementById('n_hero-text').focus()");
        assert.equal(await app.evaluate("document.activeElement.id"), 'n_hero-text');
        await pressCtrlK(app);
        await app.waitFor("!document.getElementById('command-palette-overlay').classList.contains('hidden')");
        assert.equal(await app.evaluate("document.activeElement.classList.contains('command-palette-input')"), true);

        // Toggle closed via Ctrl+K -> restores focus to n_hero-text
        await pressCtrlK(app);
        await app.waitFor("document.getElementById('command-palette-overlay').classList.contains('hidden')");
        assert.equal(await app.evaluate("document.activeElement.id"), 'n_hero-text');

        // 2. Escape closes and restores focus
        await pressCtrlK(app);
        await app.waitFor("!document.getElementById('command-palette-overlay').classList.contains('hidden')");
        await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
        await app.waitFor("document.getElementById('command-palette-overlay').classList.contains('hidden')");
        assert.equal(await app.evaluate("document.activeElement.id"), 'n_hero-text');

        // 3. IME composition is ignored
        await app.evaluate("window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, isComposing: true, bubbles: true, cancelable: true }))");
        assert.equal(await app.evaluate("document.getElementById('command-palette-overlay').classList.contains('hidden')"), true);

        // 4. Higher modal (settings) blocks Ctrl+K
        await app.evaluate("document.getElementById('btn-settings').click()");
        await app.waitFor("!document.getElementById('settings-modal').classList.contains('hidden')");
        await pressCtrlK(app);
        assert.equal(await app.evaluate("document.getElementById('command-palette-overlay').classList.contains('hidden')"), true);
    });
});

test('command palette supports selection context convergence, mixed search, node jump zoom/highlight, alias create and narrow viewport scroll', { timeout: 45000 }, async () => {
    await withAppBrowser(baseSession, async app => {
        // 1. Single selection -> single-node context actions shown
        await app.evaluate(`(() => {
            const a = document.getElementById('n_hero'), r = a.getBoundingClientRect();
            a.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, clientX: r.left + 15, clientY: r.top + 15 }));
            window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
        })()`);
        await pressCtrlK(app);
        await app.waitFor("!document.getElementById('command-palette-overlay').classList.contains('hidden')");
        const singleCtx = await app.evaluate("[...document.querySelectorAll('.command-palette-item[data-category=\"context\"]')].map(el => el.dataset.commandId)");
        assert.ok(singleCtx.includes('ctx:rename-single'), 'single selection shows rename');
        assert.ok(singleCtx.includes('ctx:bypass-single'), 'single selection shows bypass');
        await pressCtrlK(app);

        // 2. Multi-selection -> batch context actions shown, single-only rename hidden
        await app.evaluate(`(() => {
            const b = document.getElementById('n_far'), r = b.getBoundingClientRect();
            b.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, ctrlKey: true, clientX: r.left + 15, clientY: r.top + 15 }));
            window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
        })()`);
        await pressCtrlK(app);
        await app.waitFor("!document.getElementById('command-palette-overlay').classList.contains('hidden')");
        const multiCtx = await app.evaluate("[...document.querySelectorAll('.command-palette-item[data-category=\"context\"]')].map(el => el.dataset.commandId)");
        assert.ok(multiCtx.includes('ctx:bypass-batch'), 'multi selection shows batch bypass');
        assert.ok(multiCtx.includes('ctx:run-to-selected'), 'multi selection offers running through all selected endpoints');
        assert.ok(!multiCtx.includes('ctx:rename-single'), 'multi selection hides single-only rename');

        // 3. Multi-word mixed search finds node by prompt snippet + creates node by Chinese alias
        await app.send('Input.insertText', { text: '拼图' });
        const createMatches = await app.evaluate("[...document.querySelectorAll('.command-palette-item')].map(el => el.dataset.commandId)");
        assert.ok(createMatches.includes('create:ImageMerge'), `alias 拼图 should find create:ImageMerge, got ${JSON.stringify(createMatches)}`);
        await app.evaluate("document.querySelector('.command-palette-item[data-command-id=\"create:ImageMerge\"]').click()");
        await app.waitFor("document.querySelectorAll('.node-image-merge').length === 1");

        // 4. Jump to far node while zoomed out (< 0.6) -> raises zoom to 0.85, selects node, highlights briefly
        await app.evaluate(`(() => {
            const zoomOut = document.querySelector('[data-nav="zoom-out"]');
            for (let i = 0; i < 8; i++) zoomOut?.click();
        })()`);
        const beforeZoomText = await app.evaluate("document.querySelector('.canvas-zoom-menu')?.textContent || ''");
        await pressCtrlK(app);
        await app.waitFor("!document.getElementById('command-palette-overlay').classList.contains('hidden')");
        await app.send('Input.insertText', { text: '远端缩放' });
        await app.waitFor("Boolean(document.querySelector('.command-palette-item[data-command-id=\"node:n_far\"]'))");
        await app.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter' });
        await app.waitFor("document.getElementById('command-palette-overlay').classList.contains('hidden')");
        assert.equal(await app.evaluate("document.getElementById('n_far').classList.contains('selected')"), true);
        assert.equal(await app.evaluate("document.getElementById('n_far').classList.contains('command-palette-jump-highlight')"), true);
        if (parseInt(beforeZoomText, 10) < 60) {
            const afterZoom = await app.evaluate("parseInt(document.querySelector('.canvas-zoom-menu')?.textContent || '0', 10)");
            assert.equal(afterZoom, 85, 'zoom < 60% should gently raise to 85% on jump');
        }

        // 4b. Global action "适应画布" executes cleanly without error toast
        await pressCtrlK(app);
        await app.waitFor("!document.getElementById('command-palette-overlay').classList.contains('hidden')");
        await app.evaluate("document.querySelector('.command-palette-item[data-command-id=\"action:zoom-fit\"]').click()");
        await app.waitFor("document.getElementById('command-palette-overlay').classList.contains('hidden')");
        assert.equal(await app.evaluate("[...document.querySelectorAll('.toast')].some(t => t.textContent.includes('执行命令失败'))"), false, 'zoom-fit must succeed without error');

        // 5. Narrow / short viewport keeps palette within viewport with scrollable list
        await app.send('Emulation.setDeviceMetricsOverride', { width: 380, height: 460, deviceScaleFactor: 1, mobile: false });
        await pressCtrlK(app);
        await app.waitFor("!document.getElementById('command-palette-overlay').classList.contains('hidden')");
        const fitsViewport = await app.evaluate(`(() => {
            const d = document.querySelector('.command-palette-dialog').getBoundingClientRect();
            const list = document.querySelector('.command-palette-list');
            return d.left >= 0 && d.right <= innerWidth && d.top >= 0 && d.bottom <= innerHeight
                && getComputedStyle(list).overflowY === 'auto';
        })()`);
        assert.equal(fitsViewport, true, 'palette adapts to narrow/short viewport without overflowing');
    });
});
