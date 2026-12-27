import test from 'node:test';
import assert from 'node:assert/strict';
import { withAppBrowser, waitForAutosave } from './helpers/app-browser.mjs';

test('subflow blueprints: save group (stripped), copy-on-insert with model degradation & unbound file, atomic undo, decouple on delete, and safe-merge import', { timeout: 60000 }, async () => {
    const config = {
        autoCheckUpdatesOnLoad: false,
        autoRetry: false,
        models: [
            { id: 'm_cur_img', modelId: 'seedream-4', name: '当前可用生图', taskType: 'image', providerIds: ['p_cur'] }
        ],
        providers: [
            { id: 'p_cur', name: '当前供应商', endpoint: 'https://api.example.com/v1', apikey: 'sk-cur' }
        ],
        nodes: [
            { id: 'ext_text', type: 'Text', customTitle: '外部文案', text: '外部提示词', x: 20, y: 120 },
            {
                id: 'g_file',
                type: 'ImageImport',
                customTitle: '原图占位',
                x: 240,
                y: 120,
                importMode: 'original',
                fileImport: { id: 'abcdef0123456789abcdef0123456789', name: 'ref.png', kind: 'image', mime: 'image/png', size: 128 }
            },
            {
                id: 'g_gen',
                type: 'ImageGenerate',
                customTitle: '精修出图',
                x: 560,
                y: 120,
                prompt: '保留光影细节',
                apiConfigId: 'm_missing_old',
                providerId: 'p_missing_old',
                executionMode: 'freeze',
                isSucceeded: true,
                image: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0XQAAAAASUVORK5CYII='
            },
            {
                id: 'g_resize',
                type: 'ImageResize',
                customTitle: '缩放节点',
                x: 900,
                y: 120,
                executionMode: 'bypass'
            }
        ],
        connections: [
            { id: 'c_ext', from: { nodeId: 'ext_text', port: 'text' }, to: { nodeId: 'g_gen', port: 'prompt' }, type: 'text' },
            { id: 'c_in1', from: { nodeId: 'g_file', port: 'image' }, to: { nodeId: 'g_gen', port: 'referenceImages' }, type: 'image', order: 0 },
            { id: 'c_in2', from: { nodeId: 'g_gen', port: 'image' }, to: { nodeId: 'g_resize', port: 'image' }, type: 'image' }
        ],
        groups: [
            {
                id: 'grp_src',
                title: '精修子流程',
                color: 'teal',
                x: 210,
                y: 60,
                width: 960,
                height: 360,
                collapsed: false,
                nodeIds: ['g_file', 'g_gen', 'g_resize'],
                noteIds: ['note_src']
            }
        ],
        notes: [
            { id: 'note_src', title: '内部说明', content: '跟随片段保存', color: 'amber', x: 260, y: 280, width: 220, height: 120, shareWithAgent: true }
        ]
    };

    await withAppBrowser(config, async app => {
        await app.waitFor("document.querySelectorAll('#groups-layer .canvas-group').length === 1");

        // 1. Save group as Subflow Blueprint via group right-click menu
        await app.evaluate(`(() => {
            const g = document.getElementById('grp_src'), r = g.getBoundingClientRect();
            g.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 20, clientY: r.top + 14 }));
            document.querySelector('#context-menu [data-org-action="save-group-blueprint"]').click();
        })()`);
        await app.waitFor("!document.getElementById('blueprint-library-modal').classList.contains('hidden') && !document.getElementById('blueprint-editor').classList.contains('hidden')");
        await app.evaluate(`(() => {
            document.getElementById('blueprint-name-input').value = '电商精修片段';
            document.getElementById('blueprint-desc-input').value = '带原图占位与缩放';
            document.getElementById('blueprint-tags-input').value = '电商, 精修';
            document.getElementById('btn-save-blueprint-editor').click();
        })()`);
        await app.waitFor("document.querySelectorAll('#blueprint-library-grid .blueprint-card').length === 1");

        // Verify stored blueprint is sanitized (no inline image, no external wire, freeze -> active, bypass preserved)
        const listRes = await app.evaluate("fetch('/api/subflow-blueprints').then(r => r.json())");
        assert.equal(listRes.total, 1);
        const bpId = listRes.blueprints[0].id;
        assert.equal(listRes.blueprints[0].summary.nodeCount, 3);
        assert.equal(listRes.blueprints[0].summary.connectionCount, 2);
        assert.equal(listRes.blueprints[0].summary.hasGroup, true);
        assert.equal(listRes.blueprints[0].summary.hasNotes, true);
        assert.equal(listRes.blueprints[0].summary.hasUnboundFileImports, true);

        const detailRes = await app.evaluate(`fetch('/api/subflow-blueprints/' + encodeURIComponent(${JSON.stringify(bpId)})).then(r => r.json())`);
        const detailJson = JSON.stringify(detailRes.blueprint);
        assert.equal(detailJson.includes('data:image/'), false);
        assert.equal(detailJson.includes('abcdef0123456789abcdef0123456789'), false);
        assert.equal(detailRes.blueprint.graph.nodes.find(n => n.type === 'ImageGenerate').executionMode, 'active');
        assert.equal(detailRes.blueprint.graph.nodes.find(n => n.type === 'ImageResize').executionMode, 'bypass');

        // 2. Insert blueprint from library modal -> Copy-on-Insert + non-blocking model degradation badge + atomic undo
        await app.evaluate("document.querySelector('#blueprint-library-grid [data-blueprint-action=\"insert\"]').click()");
        await app.waitFor("document.querySelectorAll('#groups-layer .canvas-group').length === 2 && document.querySelectorAll('#nodes-layer .node').length === 7 && document.querySelectorAll('#notes-layer .canvas-note').length === 2");
        const inserted = await app.evaluate("document.querySelector('.blueprint-model-warning-badge').closest('.node').id");
        assert.deepEqual(await app.evaluate(`['apiconfig','provider'].map(field=>document.getElementById('${inserted}-'+field).value)`),
            ['m_missing_old', 'p_missing_old']);
        assert.equal(await app.evaluate("document.querySelectorAll('#nodes-layer .node.selected').length"), 3);
        await app.waitFor("document.getElementById('toast-container').textContent.includes('已插入')");

        // Single atomic Ctrl+Z undoes the entire blueprint insertion (nodes + group + note)
        await app.evaluate("document.getElementById('canvas-container').dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }))");
        await app.waitFor("document.querySelectorAll('#groups-layer .canvas-group').length === 1 && document.querySelectorAll('#nodes-layer .node').length === 4 && document.querySelectorAll('#notes-layer .canvas-note').length === 1");
        await waitForAutosave(app);

        // 3. Insert again via empty canvas right-click, then export + safe-merge import + delete original blueprint (canvas nodes decoupled!)
        await app.evaluate(`(() => {
            document.getElementById('canvas-container').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 600, clientY: 500 }));
            document.querySelector('[data-submenu-target="context-menu-fragments"]').click();
            document.querySelector('#context-menu-fragments [data-org-action="insert-blueprint"]').click();
        })()`);
        await app.waitFor("document.querySelectorAll('#groups-layer .canvas-group').length === 2 && document.querySelectorAll('#nodes-layer .node').length === 7");

        // Export & safe-merge import via API
        const bundle = await app.evaluate(`fetch('/api/subflow-blueprints/export', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: [${JSON.stringify(bpId)}] }) }).then(r => r.json())`);
        assert.equal(bundle.format, 'cainflow-subflow-blueprints');
        assert.equal(bundle.version, 1);
        const merged = await app.evaluate(`fetch('/api/subflow-blueprints/import', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(${JSON.stringify(bundle)}) }).then(r => r.json())`);
        assert.equal(merged.added.length, 1);
        assert.equal(merged.renamedCount, 1);
        assert.equal(merged.added[0].name, '电商精修片段 (导入)');

        // Deleting the blueprint from library does NOT affect already-inserted canvas nodes
        await app.evaluate("document.getElementById('btn-blueprint-library').click()");
        await app.waitFor("document.querySelectorAll('#blueprint-library-grid .blueprint-card').length === 2");
        const remove = `document.querySelector('[data-blueprint-id="${bpId}"] [data-blueprint-action="delete"]')`;
        await app.evaluate(`${remove}.click()`);
        assert.match(await app.evaluate("document.querySelector('#app-action-dialog:not(.hidden)').textContent"), /电商精修片段.*不会受影响/s);
        await app.evaluate("document.querySelector('#app-action-dialog .btn-secondary').click()");
        await app.evaluate(`${remove}.click()`);
        await app.evaluate("document.querySelector('#app-action-dialog .btn-danger').click()");
        await app.waitFor(`!${remove}`);
        assert.equal(await app.evaluate("document.querySelectorAll('#nodes-layer .node').length"), 7);
        assert.equal(await app.evaluate("document.querySelectorAll('#groups-layer .canvas-group').length"), 2);
    });
});
