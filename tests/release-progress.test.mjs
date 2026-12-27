import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { testWorkspace as tmpdir } from '../scripts/test-workspace.mjs';
import { join } from 'node:path';
import {
    RELEASE_STEPS,
    buildProgressView,
    createReleaseProgressServer,
    describeTestProgress,
    parseReleaseProgressArgs
} from '../scripts/release-progress.mjs';

const reportFor = (active, overrides = {}) => ({
    phases: { fast: Array.from({ length: 40 }, (_, index) => `fast-${index}`),
        integration: ['integration-1'],
        browser: Array.from({ length: 10 }, (_, index) => `browser-${index}`),
        python: ['test_backend.py'] },
    active,
    complete: false,
    results: [],
    notRun: [],
    ...overrides
});

test('release progress explains the current step in plain language and keeps one linear path', () => {
    const report = reportFor('browser 1-10/10', {
        results: [{ label: 'fast 1-40/40', passed: true }, { label: 'integration 1-1/1', passed: true }],
        fileProgress: { browser: {
            complete: false,
            activeFiles: ['browser-3', 'browser-4'],
            results: Array.from({ length: 3 }, (_, index) => ({ file: `browser-${index}`, passed: true })),
            notRun: Array.from({ length: 5 }, (_, index) => `browser-${index + 5}`)
        } }
    });
    const view = buildProgressView({
        state: { tag: 'v4.5.0', status: 'running', currentStep: 'tests', updatedAt: '2026-12-27T02:00:00.000Z' },
        report
    });
    assert.equal(view.version, 'v4.5.0');
    assert.equal(view.steps.length, RELEASE_STEPS.length);
    assert.deepEqual(view.steps.map(step => [step.state, step.status]), [
        ['done', '已完成'], ['active', '正在处理'], ['pending', '还没开始'], ['pending', '还没开始']
    ]);
    assert.equal(view.steps[1].detail, '正在检查主要功能：已完成 3 / 10 项');
    assert.equal(view.headline, '正在跑全部自动检查');
    assert.ok(view.percent > 25 && view.percent < 75);
    assert.equal(view.error, '');

    const passed = buildProgressView({ state: { tag: 'v4.5.0', status: 'passed', currentStep: 'finish' } });
    assert.equal(passed.percent, 100);
    assert.equal(passed.headline, '检查全部通过，可以发布');
    assert.ok(passed.steps.every(step => step.state === 'done'));

    const failed = buildProgressView({ state: { tag: 'v4.5.0', status: 'failed', currentStep: 'notes', error: '更新说明缺少下载链接。' } });
    assert.equal(failed.headline, '发布检查没通过');
    assert.equal(failed.steps[0].state, 'failed');
    assert.equal(failed.steps[1].state, 'pending');
    assert.match(failed.error, /下载链接/);
});

test('test runner progress turns active phases into short user-facing updates', () => {
    assert.equal(describeTestProgress(null).detail, '正在准备自动检查…');
    assert.equal(describeTestProgress(reportFor('fast 1-40/40')).detail, '正在检查常用功能：已完成 0 / 40 项');
    assert.equal(describeTestProgress(reportFor('Python tests', {
        results: [{ label: 'fast 1-40/40', passed: true }, { label: 'integration 1-1/1', passed: true }, { label: 'browser 1-10/10', passed: true }]
    })).detail, '正在检查后台服务…');
    assert.equal(describeTestProgress(reportFor('', { complete: true, results: [{ label: 'Python tests', passed: true }] })).detail, '全部自动检查已通过。');
    assert.equal(describeTestProgress(reportFor('', { complete: true, results: [{ label: 'fast 1-40/40', passed: false }] })).detail, '自动检查有项目没通过。');
    assert.equal(describeTestProgress(reportFor('Syntax: js/app.js')).detail, '正在准备自动检查…');
});

test('local release progress server serves the page and builds live JSON from state and runner report', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cainflow-release-progress-'));
    const statePath = join(directory, 'state.json');
    const reportPath = join(directory, 'report.json');
    await writeFile(statePath, JSON.stringify({ tag: 'v9.9.9', status: 'running', currentStep: 'tests' }));
    await writeFile(reportPath, JSON.stringify(reportFor('browser 2-2/2', {
        phases: { fast: ['a'], integration: [], browser: ['b1', 'b2'], python: [] },
        results: [],
        fileProgress: { browser: { activeFiles: ['b2'], results: [{ file: 'b1', passed: true }], notRun: [] } }
    })));
    const server = createReleaseProgressServer({ statePath, reportPath });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
        const base = `http://127.0.0.1:${server.address().port}`;
        const page = await fetch(`${base}/`);
        assert.equal(page.status, 200);
        assert.match(page.headers.get('content-type'), /text\/html/);
        assert.match(await page.text(), /页面会自动更新/);
        const response = await fetch(`${base}/progress.json`);
        assert.equal(response.status, 200);
        const view = await response.json();
        assert.equal(view.version, 'v9.9.9');
        assert.match(view.steps[1].detail, /已完成 1 \/ 2 项/);
        assert.equal((await fetch(`${base}/health`)).status, 200);
    } finally {
        await new Promise(resolve => server.close(resolve));
        await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
});

test('release progress CLI defaults to an OS-assigned local port and rejects fixed ports', () => {
    const options = parseReleaseProgressArgs(['serve', '--state', 'state.json', '--ready-file', 'ready.json', '--open']);
    assert.equal(options.command, 'serve');
    assert.equal(options.open, true);
    assert.equal(options.statePath, 'state.json');
    assert.equal(options.readyFile, 'ready.json');
    assert.throws(() => parseReleaseProgressArgs(['serve']), /状态文件/);
    assert.throws(() => parseReleaseProgressArgs(['serve', '--state', 's.json', '--port', '8765']), /未知参数/);
});
