import assert from 'node:assert/strict';
import test from 'node:test';
import { runUiFixture } from './helpers/ui-browser-fixture.mjs';

const fixture = 'tests/fixtures/web-runtime.html';
const config = '/js/app/web-config.js';

test('Web ignores Local query flags and delayed desktop injection', async () => {
    const { runtime, paths } = await runUiFixture(fixture);
    assert.deepEqual(runtime, { target: 'web', siteId: 'cainflow-web' });
    assert.deepEqual(paths.filter(path => /\/api\/|browser-storage-migration|desktop-bridge/.test(path)), []);
});

test('Web stops before starting services if its deployment config cannot load', async () => {
    const { runtime, ready, status, paths } = await runUiFixture(fixture, { blockedPaths: [config] });
    assert.equal(runtime, undefined);
    assert.equal(ready, false);
    assert.match(status, /配置缺失或无效，已停止启动/);
    assert.deepEqual(paths, [config]);
});
