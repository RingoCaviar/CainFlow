import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { startChromium } from './helpers/browser-theme-fixture.mjs';

const mime = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json',
    '.css': 'text/css', '.html': 'text/html' };

async function withSite(prefix, run) {
    const unexpected = [];
    const server = createServer(async (request, response) => {
        const path = new URL(request.url, 'http://localhost').pathname;
        const file = path.slice(prefix.length) || 'web.html';
        try {
            if (!path.startsWith(prefix) || !/^(?:web\.html$|index\.html$|js\/|css\/|assets\/)/.test(file)
                || file.includes('browser-storage-migration') || file.includes('desktop-bridge')) {
                throw Error('Unexpected dependency');
            }
            const content = await readFile(file);
            response.setHeader('Content-Type', mime[extname(file)] || 'application/octet-stream');
            response.end(content);
        } catch {
            unexpected.push(path);
            response.writeHead(404).end();
        }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = 'http://127.0.0.1:' + server.address().port + prefix;
    let browser;
    try {
        browser = await startChromium('web-draft-', 'about:blank', { args: ['--no-proxy-server', '--window-size=1450,960'] });
        const { send } = browser;
        const evaluate = async expression => {
            const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
            assert.ifError(result.exceptionDetails?.exception?.description);
            return result.result.value;
        };
        const waitFor = async expression => {
            for (let i = 0; i < 150; i++) {
                if (await evaluate(expression)) return;
                await pause(100);
            }
            assert.fail((await evaluate('window.__cainflowBootstrapError')) || expression);
        };
        const click = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
        const point = selector => evaluate(`(() => {
            const element = document.querySelector(${JSON.stringify(selector)});
            const rect = element.getBoundingClientRect();
            const port = element.closest('.node-port')?.dataset.direction;
            return { x: rect.x + rect.width * (port === 'output' ? .75 : port === 'input' ? .25 : .5),
                y: rect.y + rect.height / 2 };
        })()`);
        const mouse = (type, pos, button = 'left') => send('Input.dispatchMouseEvent', {
            type, ...pos, button, clickCount: 1
        });
        async function drag(from, to) {
            const p = await point(from);
            await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...p });
            await mouse('mousePressed', p);
            for (let i = 1; i <= 6; i++) {
                await send('Input.dispatchMouseEvent', { type: 'mouseMoved', buttons: 1, button: 'left',
                    x: p.x + (to.x - p.x) * i / 6, y: p.y + (to.y - p.y) * i / 6 });
                await pause(24);
            }
            await mouse('mouseReleased', to);
        }
        await send('Page.enable');
        await send('Page.navigate', { url });
        await waitFor('window.__cainflowAppReady');
        await run({ evaluate, waitFor, send, click, point, mouse, drag });
        assert.deepEqual(unexpected, []);
    } finally {
        server.close();
        await browser?.stop();
    }
}

for (const prefix of ['/', '/preview/']) {
    test('static draft edits and restores the shared editor under ' + prefix, async () => {
        await withSite(prefix, async ({ evaluate, waitFor, send, click, point, mouse, drag }) => {
            assert.match(await evaluate('document.body.innerText'), /换域名或设备.*清除站点数据/);
            await click('#canvas-add-first-node');
            await click('.node-picker-result[data-type=Text]');
            await waitFor('document.querySelector(".node-text")?.getBoundingClientRect().width > 0');
            await drag('.node-text', { x: 398, y: 246 });
            await waitFor('parseFloat(document.querySelector(".node-text").style.left) < 400');
            await evaluate(`(() => {
                const input = document.querySelector('.text-node-editor');
                input.value = 'web-note';
                input.dispatchEvent(new Event('input', { bubbles: true }));
            })()`);
            const target = { x: 820, y: 244 };
            await mouse('mousePressed', target, 'right');
            await mouse('mouseReleased', target, 'right');
            await click('.context-menu-item[data-type=TextMerge]');
            await waitFor('document.querySelector(".node-text-merge .node-port.input .port-dot")?.getBoundingClientRect().width > 0');
            await drag('.node-text .node-port.output .port-dot', await point('.node-text-merge .node-port.input .port-dot'));
            await waitFor('document.querySelector("#connections-svg path[data-conn-id]")');
            await click('#btn-theme-toggle');
            await click('.theme-menu-item[data-theme-id=dark]');
            await click('[data-nav=minus]');
            await waitFor('document.querySelector("#zoom-level").textContent !== "100%"');
            await pause(1800);
            const snapshot = `[
                document.querySelector('.text-node-editor').value,
                document.documentElement.dataset.appTheme,
                document.querySelector('#zoom-level').textContent,
                document.querySelector('.node-text').style.left,
                document.querySelector('.node-text').style.top,
                document.querySelector('#connections-svg path[data-conn-id]').dataset.connId
            ]`;
            const before = await evaluate(snapshot);
            assert.deepEqual(before.slice(0, 2), ['web-note', 'dark']);
            assert.deepEqual(await evaluate('Object.values(localStorage).map(value => JSON.parse(value))'),
                [{ themeId: 'dark', globalAnimationEnabled: true }]);
            await evaluate('window.wasOpen = true');
            await send('Page.reload');
            await waitFor('!window.wasOpen && window.__cainflowAppReady');
            await waitFor('document.querySelector("#connections-svg path[data-conn-id]")');
            assert.deepEqual(await evaluate(snapshot), before);
            // Covers the delayed network, proxy, diagnostic and auto-update checks.
            await pause(5500);
        });
    });
}

test('unreadable IndexedDB blocks startup without replacing a saved draft', async () => {
    await withSite('/', async ({ evaluate, waitFor, send, click }) => {
        await click('#canvas-add-first-node');
        await click('.node-picker-result[data-type=Text]');
        await waitFor('localStorage.length > 0');
        const id = await evaluate('document.querySelector(".node-text").id');
        const { identifier } = await send('Page.addScriptToEvaluateOnNewDocument', {
            source: `IDBObjectStore.prototype.get = () => { throw new Error('blocked read'); };`
        });
        await send('Page.reload');
        await waitFor('window.__cainflowAppReady === false');
        assert.match(await evaluate('document.querySelector("#startup-status").textContent'), /已停止写入/);
        assert.equal(await evaluate('document.querySelector("#canvas-container")'), null);
        await send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
        await click('#web-startup button');
        await waitFor('window.__cainflowAppReady');
        assert.equal(await evaluate('document.querySelector(".node-text").id'), id);
    });
});
