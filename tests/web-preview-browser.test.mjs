import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { startChromium } from './helpers/browser-theme-fixture.mjs';

async function preview(command, run) {
    const child = spawn('cmd.exe', ['/d', '/c', ...command], {
        windowsHide: true,
        env: { ...process.env, CAINFLOW_WEB_NO_OPEN: '1', CAINFLOW_WEB_PORT: '0' }
    });
    const closed = once(child, 'close');
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; });
    try {
        for (let i = 0; i < 150 && child.exitCode === null && !output.includes('CainFlow Web:'); i++) await delay(100);
        const url = output.match(/CainFlow Web: (http:\/\/127\.0\.0\.1:\d+\/)/)?.[1];
        assert.ok(url, output);
        await run(url);
    } finally {
        if (child.exitCode === null) child.stdin.end('\r\n');
        const [code] = await closed;
        assert.equal(code, 0, output);
    }
}

test('Windows launcher serves only the built Web application and stops on Enter', {
    skip: process.platform !== 'win32', timeout: 60000
}, async () => {
    await preview(['start_cainflow.bat', '--web'], async url => {
        for (const path of ['server.py', 'data/', '.git/config', 'api/storage/documents/session']) {
            assert.equal((await fetch(url + path)).status, 404);
        }
        const browser = await startChromium('web-preview-', 'about:blank', { args: ['--no-proxy-server'] });
        try {
            await browser.send('Page.navigate', { url });
            const evaluate = async expression => (await browser.send('Runtime.evaluate', { expression })).result.value;
            for (let i = 0; i < 150 && !await evaluate('window.__cainflowAppReady'); i++) await delay(100);
            assert.equal(await evaluate('window.__cainflowAppReady && !!document.querySelector("#canvas-container") && window.__cainflowRuntime.target'), 'web');
        } finally {
            await browser.stop();
        }
    });
    await preview(['scripts\\script-menu.bat', 'W'], async url => {
        assert.match(await (await fetch(url)).text(), /releases\/[a-f0-9]+\/js\/app\/web-bootstrap\.js/);
    });
});
