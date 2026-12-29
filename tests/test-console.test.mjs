import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { relative, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { testWorkspace } from '../scripts/test-workspace.mjs';
import { createQueue } from '../scripts/test-console/runner.mjs';
import { runFile } from '../scripts/test-console/worker.mjs';
import { startTiming } from '../scripts/full-timing.mjs';
import { buildSummary, diagnostic, redact } from '../scripts/test-console/summary.mjs';
import { selectTests } from '../scripts/test-plan.mjs';
import { commandsFor, parseOptions } from '../scripts/run-tests.mjs';

const plan = { effectiveMode: 'daily', changed: [], uncovered: [], phases: {
    fast: ['one', 'two', 'three'], integration: [], browser: [], python: []
} };
const options = parseOptions(['--fast-concurrency', '2']);
const config = { root: process.cwd(), options, plan, commands: commandsFor(plan, options).slice(2),
    onProgress() {}, onComplete() {}, log() {} };
const noop = () => {};

test('custom selection only accepts registered files, even when a file is excluded from full runs', () => {
    const manifest = { groups: ['media'], rules: [], tests: {
        'tests/a.test.mjs': { tier: 'browser', groups: ['media'], full: false },
        'tests/b.test.mjs': { tier: 'browser', groups: ['media'] },
        'tests/test_c.py': { tier: 'python', groups: ['media'] }
    } };
    const pick = changed => selectTests(manifest, { mode: 'custom', changed });
    for (const files of [[], ['../bad'], ['constructor'], [null], ['--help']]) assert.throws(() => pick(files));
    const plan = pick(['tests/a.test.mjs', 'tests/test_c.py', 'tests/a.test.mjs']);
    assert.deepEqual(plan.phases.browser, ['tests/a.test.mjs']);
    assert.deepEqual(plan.phases.python, ['tests/test_c.py']);
    assert.deepEqual(selectTests(manifest, { mode: 'full' }).phases.browser, ['tests/b.test.mjs']);
    assert.throws(() => parseOptions(['--choose', '--release-tag', 'v4.4.6']));
    assert.throws(() => parseOptions(['--mode', 'custom']));
});

test('AI handoff preserves local module and stack locations after huge page dumps without credentials', () => {
    const trace = diagnostic('Expected /跨域/\n' + '页面正文\n'.repeat(2000) +
        '任务提交结果未知\nFailed to fetch dynamically imported module: http://127.0.0.1:5099/preview/js/app/web-bootstrap.js?access_token=private_example\n' +
        '其他页面内容\n'.repeat(2000) +
        '    at reload (file:///C:/Users/example/CainFlow/tests/helpers/web-site.mjs:50:20)\n' +
        '    at async file:///D:/mygithub/CainFlow/tests/web-video-browser.test.mjs:230:14');
    assert.match(trace, /跨域/);
    assert.match(trace, /任务提交结果未知/);
    assert.ok(trace.includes('js/app/web-bootstrap.js'));
    assert.ok(trace.includes('tests/helpers/web-site.mjs:50:20'));
    assert.ok(trace.includes('tests/web-video-browser.test.mjs:230:14'));
    assert.doesNotMatch(trace, /Users|127\.0|5099|private_example|mygithub/);
    assert.ok(trace.length < 1200);
    const page = diagnostic('AssertionError: The input did not match the regular expression /跨域/. Input:\n' +
        '运行中\n' + '工作流\n'.repeat(1500) + '任务提交结果未知\n    at tests/video.test.mjs:230:14');
    assert.match(page, /跨域.*运行中.*任务提交结果未知.*video.test.mjs:230:14/s);
    assert.doesNotMatch(page, /工作流/);
    const items = ['a', 'b'].map(name => ({ name: 'tests/' + name + '.test.mjs', status: 'failed', tier: 'fast',
        cases: [{ kind: '用例', status: '失败', name: 'check', error: trace }] }));
    const handoff = buildSummary({ items, status: 'finished', mode: 'custom', uncovered: [], start: Date.now() });
    assert.ok(handoff.includes('--mode custom --no-dashboard --changed tests/a.test.mjs --changed tests/b.test.mjs'));
    assert.equal(handoff.split('node scripts/run-tests.mjs').length, 2);
});

test('pause drains active workers, resume only dequeues pending files and keeps failures', async () => {
    const started = [], resolve = [];
    const queue = createQueue(config, noop, async (_, command, item) => {
        started.push(item.name);
        await new Promise(done => resolve.push(done));
        item.status = item.name === 'one' ? 'failed' : 'passed';
        item.exitCode = item.status === 'failed' ? 1 : 0;
        item.ms = 1;
    });
    const done = queue.run();
    assert.deepEqual(started, ['one', 'two']);
    assert.ok(queue.control('pause'));
    assert.equal(queue.state.status, 'pausing');
    resolve[0]();
    await delay(0);
    assert.equal(started.length, 2);
    resolve[1]();
    await delay(0);
    assert.equal(queue.state.status, 'paused');
    assert.ok(queue.control('resume'));
    await delay(0);
    resolve[2]();
    assert.equal(await done, 1);
    assert.deepEqual(started, ['one', 'two', 'three']);
    assert.equal(queue.control('stop'), false);
    assert.match(queue.state.summary, /失败 1/);
});

test('stop only terminates the current test tree, keeping unrelated processes alive', { timeout: 15000 }, async t => {
    const unrelated = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
    t.after(() => unrelated.kill());
    await once(unrelated, 'spawn');
    const command = { label: 'slow check', command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'] };
    let report;
    const queue = createQueue({ ...config, commands: [command, { ...command, label: 'later' }],
        onComplete(value) { report = value; } }, noop);
    const result = queue.run();
    await delay(150);
    assert.ok(queue.control('stop'));
    assert.equal(await result, 130);
    assert.equal(unrelated.exitCode, null);
    assert.deepEqual(report.pending, ['later']);
    assert.deepEqual(report.interrupted, ['slow check']);
    assert.equal(report.complete, false);
    assert.match(queue.state.summary, /失败 0，中断 1，未启动 1/);
});

test('real failure keeps the case, location and assertion but removes secret values', async () => {
    const dir = mkdtempSync(join(testWorkspace(), 'console-'));
    const file = relative(process.cwd(), join(dir, 'sample.test.mjs')).replaceAll('\\', '/');
    writeFileSync(file, "import test from 'node:test'; test('controlled failure',()=>{throw Error('missing image api_key=private_example')})");
    const command = { label: 'fast 1-1/1', tier: 'fast', command: process.execPath, files: [file] };
    const finish = startTiming([command], dir, dir, '', noop, true, noop);
    let timing;
    const sink = { write() {} };
    const queue = createQueue({ ...config, commands: [command], onComplete(summary) { timing = finish(summary); } }, noop,
        (...args) => runFile(...args, { stdout: sink, stderr: sink }));
    assert.equal(await queue.run(), 1);
    assert.deepEqual(timing.missingTimings, []);
    const page = readFileSync(join(dir, 'full-timings', timing.timingFile), 'utf8');
    assert.match(page, /controlled failure/);
    assert.doesNotMatch(page, /private_example/);
    assert.match(queue.state.summary, /controlled failure/);
    assert.match(queue.state.summary, /sample.test.mjs:1/);
    assert.match(queue.state.summary, /missing image/);
    assert.doesNotMatch(JSON.stringify(queue.state), /private_example/);
    const rows = readFileSync(command.timingPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(rows.map(row => row.kind), ['用例', '文件']);
    assert.doesNotMatch(redact('Bearer xyz123\nhttps://demo.invalid/api?q=secret'), /xyz123|demo.invalid/);
    assert.match(buildSummary({ ...queue.state, items: [{ name: 'tests/a.test.mjs', tier: 'fast', status: 'failed', cases: [] }] }),
        /--changed tests\/a.test.mjs/);
});
