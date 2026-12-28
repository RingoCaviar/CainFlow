import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { testWorkspace } from '../scripts/test-workspace.mjs';
import { startChromium } from './helpers/browser-theme-fixture.mjs';

const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
    '.mp3': 'audio/mpeg', '.json': 'application/json' };

async function checkSite(files, prefix) {
    const missed = [];
    const server = createServer((request, response) => {
        const path = new URL(request.url, 'http://localhost').pathname;
        const name = path.slice(prefix.length) || 'index.html';
        if (!path.startsWith(prefix) || !files.has(name)) {
            missed.push(path);
            return response.writeHead(404).end();
        }
        response.writeHead(200, { 'Content-Type': types[extname(name)] }).end(files.get(name));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    let browser;
    try {
        browser = await startChromium('web-build-', 'about:blank', { args: ['--no-proxy-server'] });
        const url = 'http://127.0.0.1:' + server.address().port + prefix;
        const evaluate = async expression => {
            const result = await browser.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
            assert.ifError(result.exceptionDetails?.exception?.description);
            return result.result.value;
        };
        await browser.send('Page.navigate', { url });
        for (let i = 0; i < 150 && !await evaluate('window.__cainflowAppReady'); i++) await delay(100);
        assert.deepEqual(missed, []);
        assert.ok(await evaluate('window.__cainflowAppReady && document.querySelector("#canvas-container") && document.styleSheets.length > 0'),
            await evaluate('window.__cainflowBootstrapError'));
        assert.deepEqual(await evaluate(String.raw`(async () => {
            const run = (path, input) => new Promise((resolve, reject) => {
                const worker = new Worker(path, { type: 'module' });
                worker.onerror = reject;
                worker.onmessage = ({ data }) => { worker.terminate(); resolve(data); };
                worker.postMessage(input);
            });
            const { body } = await run('./js/services/json-body-worker.js', { id: 1, json: '{}' });
            const { archive } = await run('./js/core/zip-archive-worker.js', []);
            const audio = new Audio('sounds/Sweet_Resolution_notice.mp3');
            await new Promise((resolve, reject) => { audio.onloadedmetadata = resolve; audio.onerror = reject; });
            const registration = await navigator.serviceWorker.register('./js/services/notification-sw.js');
            await registration.unregister();
            return [await body.text(), archive.size > 0, audio.duration > 0, registration.scope, await caches.keys()];
        })()`), ['{}', true, true, url + 'js/services/', []]);
        assert.deepEqual(missed, []);
    } finally {
        server.close();
        server.closeAllConnections();
        await browser?.stop();
    }
}

test('standalone Web build serves only site resources at root and under a prefix', async () => {
    const site = join(mkdtempSync(join(testWorkspace(), 'site-')), 'out');
    execFileSync(process.execPath, ['scripts/build-web.mjs', site]);
    const files = new Map();
    for (const entry of readdirSync(site, { recursive: true, withFileTypes: true })) {
        if (entry.isDirectory()) continue;
        assert.ok(entry.isFile());
        const path = join(entry.parentPath, entry.name);
        const name = path.slice(site.length + 1).replaceAll('\\', '/');
        assert.match(name, /^(?:index\.html|canvas\.html|js\/[\w/.-]+\.js|js\/features\/model-api\/protocols\/[\w/-]+\.json|css\/[\w/-]+\.css|sounds\/Sweet_Resolution_notice\.mp3|js\/vendor\/tokenizer\.LICENSE|LICENSE|NOTICE)$/);
        assert.doesNotMatch(name, /^(?:js\/app\/bootstrap|js\/services\/(?:desktop-bridge|browser-storage-migration))\.js$/);
        files.set(name, readFileSync(path));
    }
    assert.doesNotMatch(files.get('canvas.html').toString(), /<script|\/api\/|__cainflowRuntime/i);
    for (const prefix of ['/', '/preview/sub/']) await checkSite(files, prefix);
});
