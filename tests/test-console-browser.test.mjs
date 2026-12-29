import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { once } from 'node:events';
import { testWorkspace } from '../scripts/test-workspace.mjs';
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
    const { browser, evaluate, until } = await openConsole(t, url);
    await checkControls(browser, evaluate, until, queue, server, run, release);
});

async function openConsole(t, url) {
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
    return { browser, evaluate, until };
}

async function checkControls(browser, evaluate, until, queue, server, run, release) {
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
}

test('chooser previews, runs exact files, reselects failures and uses full timing in a disposable repository', {
    timeout: 60000
}, async t => {
    const root = mkdtempSync(join(testWorkspace(), 'choose-'));
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
    execFileSync('git', ['init', '-q'], { cwd: root, env });
    for (const dir of ['tests', 'backend', 'scripts']) mkdirSync(join(root, dir));
    cpSync('test-progress', join(root, 'test-progress'), { recursive: true });
    cpSync('scripts/test-console', join(root, 'scripts/test-console'), { recursive: true });
    for (const file of readdirSync('scripts').filter(name => /\.(mjs|html)$/.test(name))) {
        cpSync(join('scripts', file), join(root, 'scripts', file));
    }
    const write = (file, text) => writeFileSync(join(root, file), text);
    write('.gitignore', '*\n!tests/\n!tests/a.test.mjs\n');
    write('server.py', '');
    const a = 'tests/a.test.mjs', b = 'tests/b.test.mjs', c = 'tests/c.test.mjs';
    const success = "import test from 'node:test'; test('sample',()=>{});";
    write(a, success);
    write(b, "import test from 'node:test'; test('sample',()=>{throw Error('fixture failure')});");
    write(c, success);
    write('scripts/test-groups.json', JSON.stringify({ groups: ['one', 'two'], rules: [], tests: {
        [a]: { tier: 'fast', groups: ['one'] },
        [b]: { tier: 'integration', groups: ['two'], full: false, reason: 'special' },
        [c]: { tier: 'fast', groups: ['two'] }
    } }));
    const child = spawn(process.execPath, ['scripts/run-tests.mjs', '--choose', '--no-open'], { cwd: root, env, windowsHide: true });
    const done = once(child, 'close');
    t.after(() => { if (child.exitCode === null) child.kill(); });
    let output = '';
    for (const pipe of [child.stdout, child.stderr]) pipe.on('data', data => { output += data; });
    const address = () => output.match(/http:\/\/127\.0\.0\.1:\d+\/[\w-]+\//)?.[0];
    for (let i = 0; i < 120 && !address() && child.exitCode === null; i++) await delay(50);
    assert.ok(address(), output);
    const { browser, evaluate, until } = await openConsole(t, address());
    const click = selector => evaluate('document.querySelector(' + JSON.stringify(selector) + ').click()');
    await until('document.querySelectorAll("#files input").length === 3');
    assert.equal(await evaluate('document.querySelectorAll("#files input:checked").length'), 1);
    const round = await evaluate('state.round');
    const post = data => fetch(address() + 'start', { method: 'POST', body: JSON.stringify(data),
        headers: { Origin: new URL(address()).origin, 'X-CainFlow': 'test' } });
    assert.equal((await post({ round, mode: 'custom', files: ['../bad'] })).status, 400);
    await click('[data-mode=full]');
    assert.equal(await evaluate('document.querySelectorAll("#files input:checked").length'), 2);
    await click('[data-mode=custom]');
    assert.ok(await evaluate('document.querySelector("#start").disabled'));
    await evaluate('document.querySelector("#group").value="two";document.querySelector("#group").dispatchEvent(new Event("change"))');
    await click('#allVisible');
    assert.deepEqual(await evaluate('Array.from(document.querySelectorAll("#files input:checked"), i=>i.value)'), [b, c]);
    await browser.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    assert.ok(await evaluate('document.documentElement.scrollWidth <= innerWidth'));
    await click('#start');
    await until('document.querySelector("#status").textContent === "检查未通过"');
    assert.deepEqual(await evaluate('state.items.filter(i=>i.tier!=="checks").map(i=>i.name).sort()'), [b, c]);
    assert.match(readFileSync(join(root, '.scratch/test-console/latest.txt'), 'utf8'), /fixture failure/);
    assert.equal((await post({ round, mode: 'full' })).status, 409);
    await click('#another');
    await until('!document.querySelector("#lastFailed").hidden');
    await click('#lastFailed');
    assert.deepEqual(await evaluate('Array.from(document.querySelectorAll("#files input:checked"), i=>i.value)'), [b]);
    write(b, success);
    await click('#start');
    await until('state.mode==="custom" && state.end && state.items.every(i=>i.status==="passed")');
    await click('#another');
    await until('!document.querySelector("#planner").hidden');
    await click('[data-mode=daily]');
    await click('#start');
    await until('state.mode==="daily" && state.end && state.items.every(i=>i.status==="passed")');
    await click('#another');
    await until('!document.querySelector("#planner").hidden');
    await click('[data-mode=full]');
    await click('#start');
    await until('state.mode==="full" && state.end && state.items.every(i=>i.status==="passed")');
    assert.equal(readdirSync(join(root, '.scratch/full-timings')).filter(name => name.endsWith('.html')).length, 1);
    await click('#monitor .exit');
    assert.equal((await done)[0], 0, output);
});
