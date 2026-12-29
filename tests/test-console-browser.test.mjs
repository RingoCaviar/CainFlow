import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startChromium } from './helpers/browser-theme-fixture.mjs';
import { createQueue } from '../scripts/test-console/runner.mjs';
import { serveDashboard } from '../scripts/test-console/server.mjs';
import { buildSummary } from '../scripts/test-console/summary.mjs';

test('live dashboard drains, resumes, filters, confirms stop and copies the final snapshot offline', {
    timeout: 45000
}, async t => {
    const release = [];
    const queue = createQueue({
        root: process.cwd(), plan: { effectiveMode: 'full', changed: [], uncovered: [] },
        options: { fastConcurrency: 2, browserConcurrency: 1 },
        commands: [{ tier: 'fast', label: 'fixture', files: ['one', 'two', 'three', 'four', 'five'] }],
        onProgress() {}, onComplete() {}, log() {}
    }, () => server.notify(), async (_, command, item, signal) => {
        item.current = 'checking ' + item.name;
        await new Promise(resolve => {
            release.push(resolve);
            signal.addEventListener('abort', resolve, { once: true });
        });
        item.status = signal.aborted ? 'interrupted' : item.name === 'two' ? 'failed' : 'passed';
        if (item.status === 'failed') item.error = 'fixture assertion';
        item.ms = Date.now() - item.start;
    });
    const server = await serveDashboard(() => ({ ...queue.state, summary: buildSummary(queue.state) }), queue.control);
    const run = queue.run();
    t.after(async () => { queue.control('stop'); await run; server.close(); });
    const { url } = server;
    const { origin } = new URL(url);
    assert.equal((await fetch(origin)).status, 404);
    const post = (action, origin) => fetch(url + action, { method: 'POST', headers: { origin, 'X-CainFlow': 'test' } });
    assert.equal((await post('stop', 'http://example.invalid')).status, 403);
    assert.equal((await post('unknown', origin)).status, 409);
    const browser = await startChromium('test-console-', 'about:blank', { args: ['--no-proxy-server'] });
    t.after(() => browser.stop());
    const evaluate = async expression => {
        const response = await browser.send('Runtime.evaluate', { expression, userGesture: true, returnByValue: true });
        assert.ok(!response.exceptionDetails, response.exceptionDetails?.exception?.description);
        return response.result.value;
    };
    async function until(expression) {
        for (let i = 0; i < 100; i++) {
            if (await evaluate(expression)) return;
            await delay(50);
        }
        assert.fail(expression + ' ' + await evaluate('document.body.innerText'));
    }
    await browser.send('Page.navigate', { url });
    await until('document.querySelectorAll("#tracks button.running").length === 2');
    assert.equal(await evaluate('document.querySelectorAll("#rows button").length'), 5);
    await evaluate('document.querySelector("#current button").focus()');
    queue.state.items[0].current = 'next case';
    server.notify();
    await until('document.activeElement.matches("#current button") && document.activeElement.textContent.includes("next case")');
    await evaluate('document.querySelector("#search").value="next case";document.querySelector("#search").dispatchEvent(new Event("input"))');
    assert.equal(await evaluate('document.querySelectorAll("#rows button").length'), 1);
    await evaluate('document.querySelector("#search").value=""');
    await evaluate('document.querySelector("#pause").click()');
    await until('document.querySelector("#status")?.innerText === "等待当前项完成"');
    release.splice(0).forEach(resolve => resolve());
    await until('document.querySelector("#status").innerText === "已暂停"');
    await evaluate('document.querySelector("#filters [data-status=failed]").click()');
    assert.equal(await evaluate('document.querySelector("#rows code").textContent'), 'two');
    await evaluate('document.querySelector("#pause").click()');
    await until('document.querySelector("#current").textContent.includes("checking three")');
    await browser.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    assert.ok(await evaluate('document.documentElement.scrollWidth <= innerWidth'));
    await evaluate('document.querySelector("#stop").click();document.querySelector("#confirm button").click()');
    await delay(150);
    assert.equal(queue.state.status, 'running');
    await evaluate('document.querySelector("#stop").click();document.querySelector("#confirm [value=stop]").click()');
    assert.equal(await run, 130);
    server.close();
    await until('document.querySelector("#status").innerText.includes("已停止")');
    await evaluate('Object.defineProperty(navigator,"clipboard",{value:{writeText:async text=>window.copied=text}});document.querySelector("#preview").click();document.querySelector("#copyAgain").click()');
    assert.equal(await evaluate('window.copied'), queue.state.summary);
    assert.match(queue.state.summary, /中断 2，未启动 1/);
    assert.match(queue.state.summary, /fixture assertion/);
});
