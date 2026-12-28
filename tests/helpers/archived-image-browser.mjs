import assert from 'node:assert/strict';
import { withAppBrowser, reloadAppBrowser, waitForAutosave } from './app-browser.mjs';
import { bindFixtureModels } from '../fixtures/model-api/consumer.mjs';
import { runWorkflowShortcut } from './workflow-run-shortcut.mjs';

export async function storePng(baseUrl, owner, bytes) {
    const response = await fetch(baseUrl + '/api/storage/media-assets', {
        method: 'PUT', body: bytes, headers: { 'Content-Type': 'image/png',
            'X-CainFlow-Media-Owner-Type': 'test-fixture', 'X-CainFlow-Media-Owner-Id': owner }
    });
    if (!response.ok) throw Error(await response.text());
    return (await response.json()).asset.asset_key;
}

export async function archivedMembers(baseUrl, members) {
    const mediaAssetKeys = [];
    for (const { asset } of members) {
        const bytes = Buffer.from(asset.slice('media:'.length), 'base64');
        mediaAssetKeys.push(await storePng(baseUrl, 'member-' + mediaAssetKeys.length, bytes));
    }
    return { mediaAssetKeys, imageCount: members.length, seedreamResults: members.map(item => item.metadata) };
}

export function withArchivedImages(seed, task) {
    // Remember any attempt across reloads, including the old proxy and the current gateway.
    const initScript = `const archiveFetch = window.fetch;
        window.fetch = (url, options) => {
            const path = new URL(url.url || url, location.href).pathname;
            if (path === '/proxy' || path === '/api/model/bridge' || path.startsWith('/v1/')) {
                sessionStorage.setItem('archiveRequest', path);
                throw Error('Unexpected request from archived workflow');
            }
            return archiveFetch(url, options);
        };`;
    // Startup release checks also use /proxy. Keep the request trap strict and
    // disable that unrelated background traffic in this offline model fixture.
    return withAppBrowser(async baseUrl => bindFixtureModels({
        ...await seed(baseUrl), autoCheckUpdatesOnLoad: false
    }), async app => {
        await task(app);
        assert.equal(await app.evaluate("sessionStorage.getItem('archiveRequest')"), null);
    }, { initScript });
}

export const savedSession = "fetch('/api/storage/documents/session').then(r=>r.json()).then(d=>d.value)";

export async function editAndReopen(app, id) {
    // Force a real workflow save so reading back the unmodified seed cannot pass.
    await app.evaluate(`(() => {
        const field = document.getElementById(${JSON.stringify(id + '-prompt')});
        field.value += '（已编辑）';
        field.dispatchEvent(new Event('input', { bubbles: true }));
        field.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await waitForAutosave(app);
    const file = "fetch('/api/workflows/'+encodeURIComponent(document.getElementById('toolbar-workflow-name').textContent.trim())).then(r=>r.json())";
    await app.waitFor(`${file}.then(d=>d.nodes?.find(n=>n.id===${JSON.stringify(id)})?.prompt?.endsWith('（已编辑）'))`);
    const saved = await app.evaluate(file);
    await reloadAppBrowser(app);
    return saved;
}

export async function runWithoutProtocol(app) {
    await app.evaluate(runWorkflowShortcut);
    await app.waitFor("document.body.innerText.includes('请为该模型补充生图协议')");
    await reloadAppBrowser(app);
}
