import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { testWorkspace } from '../scripts/test-workspace.mjs';
import { startChromium } from './helpers/browser-theme-fixture.mjs';

const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
    '.mp3': 'audio/mpeg', '.json': 'application/json' };

async function withBuiltSite(files, prefix, run) {
    const missed = [];
    const server = createServer((request, response) => {
        const path = new URL(request.url, 'http://localhost').pathname;
        const name = path.slice(prefix.length) || 'index.html';
        if (!path.startsWith(prefix) || !files.has(name)) {
            missed.push(path);
            return response.writeHead(404).end();
        }
        response.writeHead(200, { 'Cache-Control': name === 'index.html' ? 'no-store' : 'max-age=300', 'Content-Type': types[extname(name)] }).end(files.get(name));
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
        await run({ browser, evaluate, url });
        assert.deepEqual(missed, []);
    } finally {
        server.close();
        server.closeAllConnections();
        await browser?.stop();
    }
}

async function checkSite(files, prefix, release) {
    await withBuiltSite(files, prefix, async ({ browser, evaluate, url }) => {
        await browser.send('Page.navigate', { url });
        for (let i = 0; i < 150 && !await evaluate('window.__cainflowAppReady'); i++) await delay(100);
        assert.ok(await evaluate('window.__cainflowAppReady && document.querySelector("#canvas-container") && document.styleSheets.length > 0'),
            await evaluate('window.__cainflowBootstrapError'));
        await evaluate('window.release = ' +JSON.stringify(release));
        assert.deepEqual(await evaluate(String.raw`(async () => {
            const run = (path, input) => new Promise((resolve, reject) => {
                const worker = new Worker(release + path, { type: 'module' });
                worker.onerror = reject;
                worker.onmessage = ({ data }) => { worker.terminate(); resolve(data); };
                worker.postMessage(input);
            });
            const { body } = await run('./js/services/json-body-worker.js', { id: 1, json: '{}' });
            const { archive } = await run('./js/core/zip-archive-worker.js', []);
            const audio = new Audio(release + 'sounds/Sweet_Resolution_notice.mp3');
            await new Promise((resolve, reject) => { audio.onloadedmetadata = resolve; audio.onerror = reject; });
            const registration = await navigator.serviceWorker.register(release + './js/services/notification-sw.js');
            await registration.unregister();
            return [await body.text(), archive.size > 0, audio.duration > 0, registration.scope, await caches.keys()];
        })()`), ['{}', true, true, url + release + 'js/services/', []]);
    });
}

function buildSite(cwd = process.cwd()) {
    const site = join(mkdtempSync(join(testWorkspace(), 'site-')), 'out');
    execFileSync(process.execPath, ['scripts/build-web.mjs', site], { cwd });
    const files = new Map();
    const [directory] = readdirSync(join(site, 'releases'));
    assert.match(directory, /^[a-f0-9]{24}$/);
    const release = 'releases/' + directory + '/';
    for (const entry of readdirSync(site, { recursive: true, withFileTypes: true })) {
        if (entry.isDirectory()) continue;
        assert.ok(entry.isFile());
        const path = join(entry.parentPath, entry.name);
        const name = path.slice(site.length + 1).replaceAll('\\', '/');
        if (name !== 'index.html') assert.ok(name.startsWith(release), name);
        const relative = name === 'index.html' ? name : name.slice(release.length);
        assert.match(relative, /^(?:index\.html|canvas\.html|js\/[\w/.-]+\.js|js\/features\/model-api\/protocols\/[\w/-]+\.json|css\/[\w/-]+\.css|sounds\/Sweet_Resolution_notice\.mp3|js\/vendor\/tokenizer\.LICENSE|LICENSE|NOTICE)$/);
        assert.doesNotMatch(relative, /^(?:js\/app\/bootstrap|js\/services\/(?:desktop-bridge|browser-storage-migration))\.js$/);
        files.set(name, readFileSync(path));
    }
    assert.doesNotMatch(files.get(release + 'canvas.html').toString(), /<script|\/api\/|__cainflowRuntime/i);
    return { files, release };
}

test('standalone Web build serves only site resources at root and under a prefix', async () => {
    const { files, release } = buildSite();
    for (const prefix of ['/', '/preview/sub/']) await checkSite(files, prefix, release);
});

// Build a future, data-compatible schema in isolation. A routine asset update
// must never advance the production database version just to exercise upgrades.
function buildNextSchema() {
    const cwd = mkdtempSync(join(testWorkspace(), 'future-site-'));
    for (const name of ['scripts/build-web.mjs', 'web.html', 'index.html', 'js', 'css', 'sounds', 'LICENSE', 'NOTICE']) {
        cpSync(name, join(cwd, name), { recursive: true });
    }
    const module = join(cwd, 'js/services/web-documents.js');
    writeFileSync(module, readFileSync(module, 'utf8').replace(/const databaseVersion = (\d+);/,
        (_, version) => 'const databaseVersion = ' + (Number(version) + 1) + ';'));
    return buildSite(cwd);
}

test('Web upgrade waits for edits, survives interruption and prevents an older release overwriting data', async () => {
    const old = buildSite();
    const next = buildNextSchema();
    assert.notEqual(old.release, next.release);
    const files = new Map([...old.files, ...next.files]);
    files.set('harness.html', '<link rel="icon" href="data:,"><body></body>');
    await withBuiltSite(files, '/preview/', async ({ browser, evaluate, url }) => {
        const wait = async expression => {
            for (let i = 0; i < 180; i++) {
                if (await evaluate(expression)) return;
                await delay(100);
            }
            const pages = await evaluate(`[...document.querySelectorAll("iframe")].map(frame => ({
                error: frame.contentWindow.__cainflowBootstrapError,
                ready: frame.contentWindow.__cainflowAppReady,
                status: frame.contentDocument.querySelector('#startup-status')?.textContent
            }))`);
            assert.fail(expression + ' ' + JSON.stringify(pages));
        };
        const interrupt = `<script>
            const openDb = IDBFactory.prototype.open;
            IDBFactory.prototype.open = function(...args) {
                const request = openDb.apply(this, args);
                request.addEventListener('upgradeneeded', () => {
                    window.interrupted = true;
                    request.transaction.abort();
                });
                return request;
            };
        </script>`;
        await browser.send('Page.navigate', { url: url + 'harness.html' });
        await wait('document.body && location.pathname.endsWith("harness.html")');
        async function visit(id, version, query = '') {
            const entry = version.files.get('index.html').toString();
            files.set('index.html', query ? entry.replace('<head>', '<head>' + interrupt) : entry);
            await evaluate(`(() => {
                const frame = document.createElement('iframe');
                frame.width = 1200;
                frame.height = 760;
                frame.src = './${query}';
                document.body.append(frame);
                window.${id} = frame.contentWindow;
            })()`);
            await wait(id + '.document.getElementById("web-startup")');
        }
        const text = 'document.querySelector(".text-node-editor")';
        await visit('first', old);
        await wait('first.__cainflowAppReady');
        await evaluate('first.document.querySelector("#canvas-add-first-node").click()');
        await wait('first.document.querySelector(".node-picker-result[data-type=Text]")');
        await evaluate('first.document.querySelector(".node-picker-result[data-type=Text]").click()');
        await wait('first.' + text);
        // Hold back the first save until the new page is waiting for the editor.
        await evaluate(`(() => {
            const store = first.IDBObjectStore.prototype;
            const put = store.put;
            store.put = function(...args) {
                if (args[1] === 'session') {
                    first.pending = true;
                    throw new first.DOMException('test quota', 'QuotaExceededError');
                }
                return put.apply(this, args);
            };
            window.save = () => {
                store.put = function(...args) {
                    if (args[1] === 'session' && JSON.stringify(args[0]).includes('latest edit')) {
                        this.transaction.addEventListener('complete', () => first.saved = true);
                    }
                    return put.apply(this, args);
                };
            };
            window.edit = value => {
                const editor = first.${text};
                editor.value = value;
                editor.dispatchEvent(new first.Event('input', { bubbles: true }));
            };
            edit('pending edit');
        })()`);
        await wait('first.pending');
        await visit('upgrading', next, '?interrupt');
        await wait('upgrading.document.getElementById("startup-status").innerText.includes("等待站点升级")');
        await wait('first.document.body.innerText.includes("请确认修改已保存")');
        assert.equal(await evaluate('first.' + text + '.value'), 'pending edit');
        await evaluate('save(); edit("latest edit")');
        await wait('first.saved');
        assert.equal(await evaluate('!!upgrading.__cainflowAppReady'), false);
        await evaluate('first.frameElement.remove()');
        await wait('upgrading.interrupted && upgrading.__cainflowAppReady === false');
        assert.match(await evaluate('upgrading.document.body.innerText'), /中断.*重试/);
        await evaluate('upgrading.frameElement.remove()');

        async function reopen(version) {
            await visit('editor', version);
            await wait('editor.__cainflowAppReady');
            assert.equal(await evaluate('editor.' + text + '.value'), 'latest edit');
            const requests = await evaluate('editor.performance.getEntriesByType("resource").map(r => r.name).filter(n => n.startsWith("http"))');
            assert.ok(requests.length > 10);
            assert.deepEqual(requests.filter(path => !path.startsWith(url + version.release)), []);
            await evaluate('editor.frameElement.remove()');
        }
        await reopen(old);
        await reopen(next);
        await visit('rollback', old);
        await wait('rollback.__cainflowAppReady === false');
        assert.match(await evaluate('rollback.document.body.innerText'), /数据版本过新.*新版站点/);
        await evaluate('rollback.frameElement.remove()');
        await reopen(next);
    });
});
