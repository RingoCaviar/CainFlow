import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { browserDurations } from '../browser-durations.mjs';
import { openProgressPage } from '../release-progress.mjs';
import { buildSummary, redact } from './summary.mjs';
import { serveDashboard } from './server.mjs';
import { runFile } from './worker.mjs';

export function revision(root, plan) {
    try {
        return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
            + (plan.changed.length ? ' · 含指定或变更范围' : '');
    } catch { return '未获取提交号'; }
}

function recordTiming(command, item) {
    if (!command.timingPath) return;
    const rows = item.cases.map(({ name, kind, status, ms }) => ({ file: item.name, name, kind, status, ms }));
    if (item.tier !== 'python') rows.push({ file: item.name, name: '', kind: '文件', ms: item.ms,
        status: { passed: '通过', failed: '失败', interrupted: '中断' }[item.status] });
    if (rows.length) appendFileSync(command.timingPath, rows.map(row => JSON.stringify(row) + '\n').join(''));
}

export function createQueue({ root, commands, plan, options, onProgress, onComplete, log = console.log }, notify, execute = runFile) {
    const cache = browserDurations(join(root, '.scratch/test-runner/browser-durations.json'));
    const batches = commands.map(command => {
        const files = command.tier === 'browser' ? cache.order(command.files) : command.files || [command.label];
        return files.map(name => ({ name, tier: command.tier || 'checks', status: 'pending', cases: [] }));
    });
    const items = batches.flat();
    const state = { mode: plan.effectiveMode, revision: revision(root, plan), start: Date.now(), status: 'running',
        uncovered: plan.uncovered, fast: Number(options.fastConcurrency), browser: Number(options.browserConcurrency), items };
    const abort = new AbortController();
    let wake;
    function control(action) {
        if (action === 'pause' && state.status === 'running') {
            state.status = items.some(item => item.status === 'running') ? 'pausing' : 'paused';
        } else if (action === 'resume' && ['pausing', 'paused'].includes(state.status)) {
            state.status = 'running';
            wake?.();
        } else if (action === 'stop' && ['running', 'pausing', 'paused'].includes(state.status)) {
            state.status = 'stopping';
            abort.abort();
            wake?.();
        } else return false;
        notify();
        return true;
    }
    const results = [];
    const browser = items.filter(item => item.tier === 'browser');
    function checkpoint(active, complete = false) {
        const names = status => browser.filter(item => item.status === status).map(item => item.name);
        return { complete, active, results: [...results], notRun: commands.slice(results.length + (active ? 1 : 0)).map(c => c.label),
            fileProgress: { browser: { complete: browser.every(item => ['passed', 'failed'].includes(item.status)),
                concurrency: state.browser, activeFiles: names('running'), notRun: names('pending'),
                results: browser.filter(item => item.ms != null).map(item => ({
                    file: item.name, durationMs: item.ms, passed: item.status === 'passed', exitCode: item.exitCode,
                    signal: item.signal, completedAt: new Date(item.start + item.ms).toISOString()
                })) } } };
    }
    async function run() {
        const active = new Set();
        try {
            for (const [index, command] of commands.entries()) {
                if (abort.signal.aborted) break;
                const { label, tier } = command;
                const batch = batches[index];
                const limit = tier === 'fast' ? state.fast : ['integration', 'browser'].includes(tier) ? state.browser : 1;
                const started = Date.now();
                let cursor = 0;
                const slots = new Set();
                log('\n==> ' + label);
                const progress = () => { notify(); onProgress(checkpoint(label)); };
                async function launch(item) {
                    let slot = 1;
                    while (slots.has(slot)) slot++;
                    slots.add(slot);
                    item.slot = slot;
                    item.start = Date.now();
                    item.status = 'running';
                    progress();
                    await execute(root, command, item, abort.signal, notify);
                    slots.delete(slot);
                    if (item.status === 'passed' && tier === 'browser') cache.record(item.name, item.ms);
                    recordTiming(command, item);
                    log('[' + item.status + '] ' + item.name + ' (' + (item.ms / 1000).toFixed(1) + 's)');
                    progress();
                }
                while (cursor < batch.length || active.size) {
                    while (state.status === 'running' && cursor < batch.length && active.size < limit) {
                        const task = launch(batch[cursor++]).finally(() => active.delete(task));
                        active.add(task);
                    }
                    if (active.size) await Promise.race(active);
                    else if (abort.signal.aborted) break;
                    else if (state.status !== 'running') {
                        state.status = 'paused';
                        notify();
                        await new Promise(resolve => { wake = resolve; });
                        wake = null;
                    }
                }
                if (!cursor) break;
                const failure = batch.find(row => row.status !== 'passed');
                results.push({ label, passed: !failure, exitCode: failure ? failure.exitCode ?? null : 0,
                    signal: failure?.signal ?? null, startedAt: new Date(started).toISOString(),
                    completedAt: new Date().toISOString(), seconds: ((Date.now() - started) / 1000).toFixed(1) });
            }
        } catch (error) {
            abort.abort();
            await Promise.allSettled(active);
            state.problem = redact(error.message);
            console.error(error);
        }
        const summary = checkpoint(null, !abort.signal.aborted);
        summary.interrupted = items.filter(item => item.status === 'interrupted').map(item => item.name);
        summary.pending = items.filter(item => item.status === 'pending').map(item => item.name);
        try {
            onComplete(summary);
            if (summary.complete && summary.missingTimings?.length) state.problem = '未采集完整耗时 · ' + summary.missingTimings.join('、');
        } catch (error) { state.problem = redact(error.message); console.error(error); }
        state.status = abort.signal.aborted ? 'stopped' : 'finished';
        state.end = Date.now();
        state.summary = buildSummary(state);
        notify();
        return abort.signal.aborted ? 130 : Number(Boolean(state.problem || state.uncovered.length || results.some(r => !r.passed)));
    }
    return { state, control, run };
}

export function saveResult(root, state) {
    const dir = join(root, '.scratch/test-console');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, 'latest.txt');
    writeFileSync(path, state.summary);
    const failed = state.items.filter(item => item.status === 'failed' && item.tier !== 'checks').map(item => item.name);
    writeFileSync(join(dir, 'latest.json'), JSON.stringify({ failed, end: state.end, mode: state.mode }));
    console.log(state.summary.split('\n').slice(0, 2).join('\n') + '\nAI 摘要 ' + path);
}

export async function runDashboard(config) {
    const queue = createQueue(config, () => server.notify());
    const server = await serveDashboard(() => ({ ...queue.state, summary: queue.state.summary ?? buildSummary(queue.state) }), queue.control);
    console.log('测试进度页 ' + server.url);
    if (!config.options.noOpen) openProgressPage(server.url);
    const stop = () => queue.control('stop');
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    try {
        const code = await queue.run();
        saveResult(config.root, queue.state);
        // Very short runs can finish while the default browser is still opening.
        if (!config.options.noOpen) await Promise.race([
            server.ready, delay(Math.max(0, 6000 - (Date.now() - queue.state.start)), undefined, { ref: false })
        ]);
        return code;
    } finally {
        server.close();
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
    }
}
