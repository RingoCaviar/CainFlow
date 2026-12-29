import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { changedFiles, loadManifest, selectTests } from '../test-plan.mjs';
import { openProgressPage } from '../release-progress.mjs';
import { createQueue, revision, saveResult } from './runner.mjs';
import { serveDashboard } from './server.mjs';
import { buildSummary, redact } from './summary.mjs';

function readCatalog({ root, options, checksFor }) {
    const changed = changedFiles(root);
    const manifest = loadManifest(root, { changed });
    const plans = {};
    for (const mode of ['daily', 'full', 'custom']) {
        const plan = mode === 'custom'
            ? selectTests(manifest) : selectTests(manifest, { mode, changed });
        plans[mode] = {
            files: Object.values(plan.phases).flat(),
            checks: checksFor(plan, options, root).map(c => c.label),
            uncovered: plan.uncovered
        };
    }
    // Derive per-file checks from the same command builder, including shared Python compile.
    const entries = Object.entries(manifest.tests).map(([name, { tier, groups, reason }]) => {
        const single = { effectiveMode: 'custom', changed: [name] };
        const checks = checksFor(single, options, root).filter(c => !plans.custom.checks.includes(c.label));
        return { name, tier, groups, reason, checks: checks.map(c => c.label) };
    });
    let failed = [];
    try {
        const prior = JSON.parse(readFileSync(join(root, '.scratch/test-console/latest.json'), 'utf8'));
        if (Array.isArray(prior.failed)) failed = prior.failed.filter(name => Object.hasOwn(manifest.tests, name));
    } catch { /* no previous interactive result */ }
    return { manifest, changed, catalog: { entries, plans, failed, revision: revision(root, { changed }) } };
}

export async function runChooser(config) {
    const { options, root, commandsFor, prepare } = config;
    let round, catalog, queue, running = false, closing = false, idleSince, lastCode = 0;
    function choose() {
        catalog = readCatalog(config).catalog;
        round = randomUUID();
        queue = null;
    }
    choose();
    function snapshot() {
        if (!queue) return { round, catalog };
        const state = queue.state;
        return { round, ...state, summary: state.summary ?? buildSummary(state) };
    }
    const server = await serveDashboard(snapshot, (action, data) => {
        if (closing || data.round !== round) return false;
        if (running) return queue.control(action);
        if (action === 'exit') {
            setImmediate(close);
            closing = true;
            return true;
        }
        if (action === 'choose') {
            choose();
            server.notify();
            return true;
        }
        if (action !== 'start' || queue) return false;
        const { mode, files } = data;
        if (!['daily', 'full', 'custom'].includes(mode) || (mode !== 'custom' && files !== undefined)) return false;
        const next = readCatalog(config);
        if (JSON.stringify(next.catalog) !== JSON.stringify(catalog)) {
            throw Error('测试范围已变化，请刷新清单后再开始。');
        }
        const plan = selectTests(next.manifest, { mode, changed: mode === 'custom' ? files : next.changed });
        const commands = commandsFor(plan, options, root);
        const run = prepare(plan, commands, options, true);
        queue = createQueue(run, server.notify);
        round = randomUUID();
        running = true;
        console.log('开始测试', mode, Object.values(plan.phases).flat().length, '个文件');
        queue.run().then(code => {
            lastCode = code;
            saveResult(root, queue.state);
        }).catch(error => {
            lastCode = 1;
            console.error(error);
            queue.state.problem = redact(error.message);
            queue.state.end ??= Date.now();
            queue.state.status = 'stopped';
            queue.state.summary = buildSummary(queue.state);
        }).finally(() => {
            running = false;
            server.notify();
            if (closing) close();
        });
        return true;
    });
    // A running or paused queue remains accessible through the printed URL.
    const timer = setInterval(() => {
        if (server.viewers || running) idleSince = undefined;
        else if (Date.now() - (idleSince ??= Date.now()) > 90000) close();
    }, 5000);
    function close() {
        closing = true;
        if (running) return queue.control('stop');
        clearInterval(timer);
        server.close();
        process.off('SIGINT', close);
        process.off('SIGTERM', close);
        process.exitCode = lastCode;
    }
    process.on('SIGINT', close);
    process.on('SIGTERM', close);
    console.log('测试控制台 ' + server.url + '\n网页中可连续测试。退出服务可返回菜单。');
    if (!options.noOpen) openProgressPage(server.url);
    return server;
}
