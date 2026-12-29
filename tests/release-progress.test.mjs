import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { updateReport } from '../scripts/release-report.mjs';
import { archiveEvents } from '../scripts/release-report-archive.mjs';
import { mkdir } from 'node:fs/promises';
import { testWorkspace as tmpdir } from '../scripts/test-workspace.mjs';
import { join } from 'node:path';
import {
    RELEASE_STEPS,
    buildProgressView,
    createReleaseProgressServer,
    describeTestProgress,
    parseReleaseProgressArgs
} from '../scripts/release-progress.mjs';

test('local retries keep timed phases, failed browser files and the final check separate', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'release-retry-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const state = join(dir, 'state.json');
    const report = join(dir, 'runner.json');
    const tag = 'v1.2.3';
    const record = async (day, currentStep, status, minute) => {
        await writeFile(state, JSON.stringify({ currentStep, status, startedAt: day + 'T00:00:00Z',
            updatedAt: day + 'T00:0' + minute + ':00Z' }));
        return updateReport([tag, 'state', state, report], dir);
    };
    await record('2026-01-01', 'tests', 'running', 1);
    await writeFile(report, JSON.stringify({ results: [{ label: 'browser 1-2/2', seconds: '25.1',
        completedAt: '2026-01-01T00:02:00Z', passed: false }],
        fileProgress: { browser: { results: [{ file: 'failed.mjs', completedAt: '2026-01-01T00:01:31Z', passed: false }] } } }));
    await record('2026-01-01', 'tests', 'failed', 3);
    await record('2026-01-02', 'tests', 'running', 1);
    const timingFile = 'full-1000000000000-' + 'b'.repeat(36) + '.html';
    await mkdir(join(dir,tag,'timings'), { recursive:true });
    await writeFile(join(dir,tag,'timings',timingFile), 'timed');
    await writeFile(report, JSON.stringify({ timingFile, results: [{ label: 'fast 1-2/2', seconds: '1.1',
        completedAt: '2026-01-02T00:02:00Z', passed: true }] }));
    await record('2026-01-02', 'safety', 'running', 3);
    const page = await record('2026-01-02', 'finish', 'passed', 4);
    const html = await readFile(page, 'utf8');
    assert.match(html, /本机发布检查 · 2 轮/);
    assert.match(html, /第 1 轮 · 发现失败用例/);
    assert.match(html, /failed.mjs/);
    assert.match(html, /第 2 轮 · 快速测试/);
    assert.match(html, /<meter /);
    assert.ok(html.includes('href="timings/' + timingFile + '"'));
    await rm(join(dir,tag,'timings',timingFile));
    updateReport([tag,'render'], dir);
    assert.match(await readFile(page,'utf8'), /耗时明细已回收/);
});

test('legacy gate snapshots preserve interruptions, test failures and skipped fixture checks', async t => {
    const root = await mkdtemp(join(tmpdir(), 'release-archive-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const dir = join(root, '.scratch', 'release-v123');
    await mkdir(dir, { recursive: true });
    const version = 'APP_VERSION_NUMBER = 1.2.3\n';
    await writeFile(join(dir, 'gate-01.log'), version);
    await writeFile(join(dir, 'gate-01-progress.json'), JSON.stringify({ fileProgress: { browser: {
        results: [{ passed: false, file: 'broken.mjs' }] } } }));
    await writeFile(join(dir, 'gate-02.log'), version + 'skipping fixture validation\nRelease readiness validation: PASSED');
    const results = archiveEvents(root, 'v1.2.3').filter(e => e.outcome);
    assert.deepEqual(results.map(e => e.status), ['stopped', 'passed']);
    assert.match(results[0].detail, /broken.mjs/);
    assert.match(results[1].detail, /跳过/);
});

test('offline release history keeps failed checks, fixes and all Actions attempts across repeated syncs', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'release-history-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const tag = 'v1.2.3';
    const state = join(dir, 'state.json');
    const report = join(dir, 'runner.json');
    await writeFile(state, JSON.stringify({ currentStep: 'tests', status: 'failed',
        updatedAt: '2026-01-01T00:00:00Z', error: '<script>bad</script>' }));
    await writeFile(report, JSON.stringify({ results: [{ label: 'browser', passed: false, exitCode: 1 }],
        fileProgress: { browser: { results: [{ file: 'example.test.mjs', passed: false }] } } }));
    updateReport([tag, 'state', state, report], dir);
    updateReport([tag, 'fix', 'browser', '修复等待条件'], dir);
    const gh = (group, verb, id, flag, attempt) => {
        if (group === 'release') return { publishedAt: '2026-01-03', assets: [{ name: 'app.zip' }] };
        if (verb === 'list') return [{ databaseId: 42, attempt: 2, headBranch: tag, headSha: 'abc' }];
        return { startedAt: '2026-01-02', updatedAt: '2026-01-02', status: 'completed',
            conclusion: attempt === '1' ? 'failure' : 'success', jobs: attempt === '1' ?
                [{ name: 'build', conclusion: 'failure', steps: [{ name: 'upload', conclusion: 'failure' }] }] : [] };
    };
    const page = updateReport([tag, 'sync'], dir, gh);
    const html = await readFile(page, 'utf8');
    assert.match(html, /2 次问题 · 1 条修复记录/);
    assert.match(html, /example\.test\.mjs/);
    assert.match(html, /修复等待条件/);
    assert.match(html, /build → upload/);
    assert.match(html, /42\/2/);
    assert.match(html, /app\.zip/);
    assert.doesNotMatch(html, /<script>bad/);
    assert.match(html, /&lt;script&gt;bad/);
    assert.match(html, /<li class="failed" data-day=/);
    assert.match(html, /<time>\d\d:\d\d:\d\d<small>起点/);
    assert.match(html, /问题与修复 3/);
    updateReport([tag, 'sync'], dir, gh);
    assert.equal(await readFile(page, 'utf8'), html);
    assert.throws(() => updateReport(['../bad', 'render'], dir));
});

test('syncing retried Actions attempts records each reused successful job once', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'release-attempts-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const tag = 'v1.2.3';
    const gh = (group, verb, id, flag, attempt) => {
        if (group === 'release') return { publishedAt: '2026-01-03', assets: [] };
        if (verb === 'list') return [{ databaseId: 7, attempt: 2, headBranch: tag, headSha: 'abc' }];
        return { startedAt: '2026-01-02T00:00:00Z', updatedAt: '2026-01-02T00:10:00Z',
            status: 'completed', conclusion: attempt === '1' ? 'failure' : 'success', url: 'https://example.test/run',
            jobs: [
                { name: 'prepare', conclusion: 'success', completedAt: '2026-01-02T00:00:10Z' },
                { name: 'build_macos', conclusion: attempt === '1' ? 'cancelled' : 'success',
                    completedAt: attempt === '1' ? '2026-01-02T00:10:00Z' : '2026-01-02T00:09:00Z' }
            ] };
    };
    const jobEvents = async name => JSON.parse(await readFile(join(dir, tag, 'events.json'), 'utf8'))
        .filter(event => event.title === name && event.status === 'passed' &&
            typeof event.detail === 'string' && event.detail.startsWith('GitHub Actions #'));
    updateReport([tag, 'sync'], dir, gh);
    assert.equal((await jobEvents('prepare')).length, 1);
    assert.equal((await jobEvents('build_macos')).length, 1);
    updateReport([tag, 'sync'], dir, gh);
    assert.equal((await jobEvents('prepare')).length, 1);
    assert.equal((await jobEvents('build_macos')).length, 1);
    const eventsPath = join(dir, tag, 'events.json');
    const legacy = JSON.parse(await readFile(eventsPath, 'utf8'));
    const prepare = legacy.find(event => event.title === 'prepare');
    legacy.push({ ...prepare, detail: 'GitHub Actions #7/2' }, { ...prepare, detail: 'GitHub Actions #7/3' });
    await writeFile(eventsPath, JSON.stringify(legacy));
    updateReport([tag, 'sync'], dir, gh);
    assert.equal((await jobEvents('prepare')).length, 1);
    assert.equal((await jobEvents('build_macos')).length, 1);
});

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
