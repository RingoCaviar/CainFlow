import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { access } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import test from 'node:test';
import { stopChild } from './helpers/test-process.mjs';
import { startCainflowServer } from './helpers/browser-theme-fixture.mjs';
import { withAppBrowser } from './helpers/app-browser.mjs';

function observeChildren(t) {
    const children = [];
    const launches = channel('child_process');
    const observe = ({ process }) => children.push(process);
    launches.subscribe(observe);
    t.after(() => launches.unsubscribe(observe));
    return children;
}

function profileOf(browser) {
    return browser.spawnargs.find(arg => arg.startsWith('--user-data-dir=')).slice('--user-data-dir='.length);
}

test('a stalled animation cannot block an otherwise interactive app', { timeout: 30000 }, async () => {
    await withAppBrowser({}, async ({ evaluate }) => {
        assert.equal(await evaluate('window.__cainflowAppReady'), true);
        assert.ok(await evaluate('window.paintChecks > 0'));
    }, { initScript: `
        window.paintChecks = 0;
        const animations = document.getAnimations.bind(document);
        document.getAnimations = () => {
            window.paintChecks++;
            return [...animations(), { playState: 'running', finished: new Promise(() => {}),
                effect: { getComputedTiming: () => ({ endTime: 100 }) } }];
        };
    ` });
});

test('parallel browsers isolate data under the same profile name and exit normally', { timeout: 30000 }, async t => {
    const children = observeChildren(t);
    let browsers;
    await withAppBrowser({}, async () => {
        await withAppBrowser({}, async () => {
            browsers = children.filter(child => child.spawnargs?.includes('--headless=new'));
            const profiles = browsers.map(profileOf);
            assert.equal(profiles.length, 2);
            assert.notEqual(profiles[0], profiles[1]);
            assert.equal(basename(profiles[0]), basename(profiles[1]));
            await Promise.all(profiles.map(profile => access(profile)));
        });
    });
    for (const browser of browsers) assert.equal(browser.exitCode, 0);
});

test('an already terminated test browser releases its profile, downloads and backend', { timeout: 30000 }, async t => {
    const children = observeChildren(t);
    const directories = [];
    const failure = new Error('controlled test failure after browser exit');
    await assert.rejects(withAppBrowser({}, async ({ server, downloadDirectory }) => {
        const browser = children.find(child => child.spawnargs?.includes('--headless=new'));
        const backend = children.find(child => child.pid === server.pid);
        assert.ok(browser && backend);
        if (process.platform === 'win32') {
            assert.ok(browser.spawnargs.includes('--test-type'), 'disable Chrome Jump Lists for temporary profiles');
        }
        const profile = profileOf(browser);
        assert.equal(basename(profile), 'CainFlowTest');
        directories.push(dirname(profile), profile, downloadDirectory, server.dataDir, server.workflowsDir);
        await Promise.all(directories.map(directory => access(directory)));
        const closed = once(browser, 'close');
        browser.kill();
        await closed;
        throw failure;
    }), error => error === failure);
    for (const directory of directories) await assert.rejects(access(directory), { code: 'ENOENT' });
    assert.ok(children.every(child => child.exitCode !== null || child.signalCode !== null));
});

test('closing the browser rejects an outstanding command before its timeout', { timeout: 20000 }, async () => {
    await withAppBrowser({}, async ({ send }) => {
        const pending = assert.rejects(send('Runtime.evaluate', {
            expression: 'new Promise(() => {})', awaitPromise: true,
        }, 3000), /connection closed/i);
        await send('Browser.close').catch(error => assert.match(error.message, /connection closed/i));
        await pending;
    });
});

test('unresponsive Chrome is killed and its close event precedes socket disposal', async () => {
    const events = [];
    let finish;
    const closed = new Promise(resolve => { finish = resolve; });
    const child = {
        pid: 123, exitCode: null, signalCode: null,
        kill(signal) {
            events.push(signal);
            setImmediate(() => { events.push('closed'); finish(); });
        },
    };
    await stopChild(child, closed, {
        readyState: WebSocket.OPEN,
        send(message) { events.push(JSON.parse(message).method); },
        close() { events.push('disposed'); },
    }, 10);
    assert.deepEqual(events, ['Browser.close', 'SIGKILL', 'closed', 'disposed']);
});

test('failed session setup also closes the concurrently launched browser and removes its profile', async t => {
    const children = observeChildren(t);
    await assert.rejects(withAppBrowser(() => { throw new Error('seed failed'); }, () => assert.fail()), /seed failed/);
    const browser = children.find(child => child.spawnargs?.includes('--headless=new'));
    assert.ok(browser && (browser.exitCode !== null || browser.signalCode !== null));
    await assert.rejects(access(dirname(profileOf(browser))), { code: 'ENOENT' });
});

test('failed session setup stops the backend and removes both temporary directories', async t => {
    const spawn = t.mock.method(ChildProcess.prototype, 'spawn');
    await assert.rejects(startCainflowServer({ session() { throw new Error('seed failed'); } }), /seed failed/);
    const backend = spawn.mock.calls.find(call => call.this.spawnargs.includes('-u'));
    assert.ok(backend.this.exitCode !== null || backend.this.signalCode !== null);
    for (const key of ['CAINFLOW_DATA_DIR', 'CAINFLOW_WORKFLOWS_DIR']) {
        const entry = backend.arguments[0].envPairs.find(pair => pair.startsWith(key + '='));
        await assert.rejects(access(entry.slice(key.length + 1)), { code: 'ENOENT' });
    }
});
