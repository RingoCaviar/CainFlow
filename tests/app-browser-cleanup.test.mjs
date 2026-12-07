import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { access } from 'node:fs/promises';
import test from 'node:test';
import { withAppBrowser } from './helpers/app-browser.mjs';

test('an already terminated test browser releases its profile, downloads and backend', { timeout: 30000 }, async () => {
    const children = [];
    const observeChild = ({ process }) => children.push(process);
    const launches = channel('child_process');
    const directories = [];
    const failure = new Error('controlled test failure after browser exit');
    launches.subscribe(observeChild);
    try {
        await assert.rejects(withAppBrowser({}, async ({ server, downloadDirectory }) => {
            const browser = children.find(child => child.spawnargs?.includes('--headless=new'));
            const backend = children.find(child => child.pid === server.pid);
            assert.ok(browser && backend);
            if (process.platform === 'win32') {
                assert.ok(browser.spawnargs.includes('--test-type'), 'disable Chrome Jump Lists for temporary profiles');
            }
            const profile = browser.spawnargs.find(arg => arg.startsWith('--user-data-dir=')).slice('--user-data-dir='.length);
            directories.push(profile, downloadDirectory, server.dataDir, server.workflowsDir);
            await Promise.all(directories.map(directory => access(directory)));
            const closed = once(browser, 'close');
            browser.kill();
            await closed;
            throw failure;
        }), error => error === failure);
    } finally {
        launches.unsubscribe(observeChild);
    }
    for (const directory of directories) await assert.rejects(access(directory), { code: 'ENOENT' });
    assert.ok(children.every(child => child.exitCode !== null || child.signalCode !== null));
});
