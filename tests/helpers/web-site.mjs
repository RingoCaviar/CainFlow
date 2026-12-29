import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { startChromium } from './browser-theme-fixture.mjs';

const mime = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json',
    '.css': 'text/css', '.html': 'text/html' };

export async function withSite(prefix, run) {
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
            // Each site has its own origin and browser profile. Reuse its static module
            // graph across reloads while still reloading the document and application.
            if (/\.m?js$/.test(file)) response.setHeader('Cache-Control', 'private, max-age=3600, immutable');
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
                try {
                    if (await evaluate(expression)) return;
                } catch (error) {
                    // A reload may invalidate the old execution context during this poll.
                    if (!/Inspected target navigated|Execution context was destroyed|Cannot find context/.test(error.message)) throw error;
                }
                await pause(100);
            }
            const bootstrap = await evaluate('window.__cainflowBootstrapError');
            // Preserve only the fixture module path when the summary strips absolute URLs.
            const failure = bootstrap?.replace(/https?:\/\/[^\s]+/g, address => {
                if (!address.startsWith(url)) return address;
                const file = address.slice(url.length).split(/[?#]/)[0];
                return /^js\/[\w./-]+\.m?js$/.test(file) ? file : address;
            });
            assert.fail(failure || expression);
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
