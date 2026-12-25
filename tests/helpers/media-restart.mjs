import assert from 'node:assert/strict';
import { waitForAutosave } from './app-browser.mjs';

// Drop both the renderer's delivery cache and the gateway process, retaining only disk state.
export async function restartMediaApp(app) {
    await waitForAutosave(app);
    const { pid, dataDir, workflowsDir } = app.server;
    await app.send('Page.navigate', { url: 'about:blank' });
    await app.waitFor("location.href === 'about:blank'");
    const restarted = await app.server.restart();
    assert.notEqual(restarted.pid, pid);
    assert.equal(restarted.dataDir, dataDir);
    assert.equal(restarted.workflowsDir, workflowsDir);
    await app.send('Page.navigate', { url: app.server.baseUrl });
    await app.waitFor('window.__cainflowAppReady === true');
}
