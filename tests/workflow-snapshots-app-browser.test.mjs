import test from 'node:test';
import assert from 'node:assert/strict';
import { withAppBrowser } from './helpers/app-browser.mjs';

test('named snapshot restores a canvas and supports undo and an independent workflow copy', { timeout: 60000 }, async () => {
    const graph = { workflowId: 'snapshot-browser', nodes: [{ id: 'snapshot-text', type: 'Text', text: 'First', x: 100, y: 100 }], connections: [] };
    const name = 'Snapshot browser';
    await withAppBrowser({ ...graph, activeWorkflowName: name, activeWorkflowId: graph.workflowId,
        workflowTabs: [{ name, workflowId: graph.workflowId, data: graph }], autoCheckUpdatesOnLoad: false }, async app => {
        await app.evaluate("document.getElementById('btn-workflow-snapshots').click()");
        await app.waitFor("document.getElementById('workflow-snapshot-list').textContent.includes('暂无快照')");
        await app.evaluate("document.getElementById('snapshot-name').value='Milestone'; document.getElementById('btn-create-snapshot').click()");
        await app.waitFor("document.querySelectorAll('#workflow-snapshot-list article').length === 1");
        await app.evaluate("document.getElementById('btn-close-workflow-snapshots').click()");
        await app.evaluate("document.getElementById('snapshot-text-text').value='Second'; document.getElementById('snapshot-text-text').dispatchEvent(new Event('input',{bubbles:true}))");
        await app.evaluate("document.getElementById('btn-workflow-snapshots').click()");
        await app.waitFor("document.getElementById('workflow-snapshot-list').textContent.includes('变更 1')");
        const click = label => app.evaluate(`[...document.querySelectorAll('#workflow-snapshot-list button')].find(button=>button.textContent===${JSON.stringify(label)}).click()`);
        await click('原地恢复');
        await click('确认恢复');
        await app.waitFor("document.getElementById('snapshot-text-text').value === 'First'");
        await app.waitFor("document.getElementById('workflow-snapshot-list').textContent.includes('自动保护')");
        await click('新建副本');
        await app.waitFor("document.getElementById('toast-container').textContent.includes('已新建工作流')");
        await app.evaluate("document.getElementById('btn-close-workflow-snapshots').click()");
        await app.evaluate("document.getElementById('canvas-container').dispatchEvent(new KeyboardEvent('keydown',{key:'z',ctrlKey:true,bubbles:true,cancelable:true}))");
        await app.waitFor("document.getElementById('snapshot-text-text').value === 'Second'");
        assert.equal(await app.evaluate("document.querySelectorAll('#nodes-layer .node').length"), 1);
    });
});
