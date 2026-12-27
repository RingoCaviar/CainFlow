import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

export const RELEASE_STEPS = Object.freeze([
    { id: 'notes', title: '检查版本和更新说明', plain: '确认版本号和这次要写的更新说明没问题。' },
    { id: 'tests', title: '跑一遍全部自动测试', plain: '把主要功能自动测一遍，看看这次改动有没有弄坏别的地方。' },
    { id: 'safety', title: '检查图片素材和发布文件', plain: '确认图片素材不会丢失或泄露，发布相关的配置文件也能正常读取。' },
    { id: 'finish', title: '确认能否发布', plain: '前面的检查都通过，就可以提交代码并发布这个版本。' }
]);

const STEP_ORDER = RELEASE_STEPS.map(step => step.id);

function readJSON(path, fallback) {
    if (!path) return fallback;
    try {
        return JSON.parse(readFileSync(path, 'utf8'));
    } catch {
        return fallback;
    }
}

function batchProgress(label, name) {
    const match = new RegExp(`^${name} (\\d+)-(\\d+)/(\\d+)$`).exec(String(label || ''));
    return match ? { end: Number(match[2]), total: Number(match[3]) } : null;
}

function numberOr(value, fallback) {
    return Number.isFinite(value) ? value : fallback;
}

export function describeTestProgress(report) {
    if (!report || typeof report !== 'object') {
        return { fraction: 0, detail: '正在准备自动检查…' };
    }
    const phases = report.phases && typeof report.phases === 'object' ? report.phases : {};
    const results = Array.isArray(report.results) ? report.results : [];
    const active = String(report.active || '');
    const labels = results.map(result => String(result?.label || ''));
    const phaseTotal = name => {
        const declared = Array.isArray(phases[name]) ? phases[name].length : 0;
        if (declared) return declared;
        const match = results.map(result => batchProgress(result?.label, name)).find(Boolean)
            || batchProgress(active, name);
        return match?.total || 0;
    };
    const activePhase = active === 'Python tests' ? 'python'
        : ['fast', 'integration', 'browser'].find(name => active.startsWith(name + ' ')) || '';
    const phaseDone = name => {
        if (name === 'python') return labels.includes('Python tests');
        if (name === 'browser') return labels.some(label => /^browser \d+-\d+\/\d+$/.test(label));
        const matches = labels.map(label => batchProgress(label, name)).filter(Boolean);
        return matches.reduce((max, item) => Math.max(max, item.end), 0);
    };
    const browser = report.fileProgress?.browser;
    const browserResults = Array.isArray(browser?.results) ? browser.results.length : 0;
    const browserActive = Array.isArray(browser?.activeFiles) ? browser.activeFiles.length : 0;
    const browserNotRun = Array.isArray(browser?.notRun) ? browser.notRun.length : 0;
    const browserTotal = browserResults + browserActive + browserNotRun;

    const totals = Object.fromEntries(['fast', 'integration', 'browser', 'python'].map(name => [name, phaseTotal(name)]));
    const fractions = { fast: 0, integration: 0, browser: 0, python: 0 };
    for (const name of ['fast', 'integration', 'browser', 'python']) {
        if (phaseDone(name)) {
            fractions[name] = 1;
            continue;
        }
        if (activePhase !== name) continue;
        if (name === 'browser') {
            const total = browserTotal || totals.browser;
            fractions.browser = total ? browserResults / total : 0;
        } else if (name === 'python') {
            fractions.python = 0;
        } else {
            const done = phaseDone(name);
            const total = totals[name] || 1;
            fractions[name] = Math.min(1, done / total);
        }
    }
    const weights = { fast: 0.25, integration: 0.1, browser: 0.55, python: 0.1 };
    const present = ['fast', 'integration', 'browser', 'python'].filter(name => (
        totals[name] > 0 || phaseDone(name) || activePhase === name
    ));
    const weightTotal = present.reduce((sum, name) => sum + weights[name], 0) || 1;
    let fraction = present.reduce((sum, name) => sum + weights[name] * fractions[name], 0) / weightTotal;

    let detail = '正在准备自动检查…';
    if (report.complete === true) {
        fraction = 1;
        const failed = results.filter(result => result?.passed === false).length;
        detail = failed ? '自动检查有项目没通过。' : '全部自动检查已通过。';
    } else if (active.startsWith('browser ')) {
        const total = browserTotal || totals.browser;
        const done = browserResults;
        detail = total ? `正在检查主要功能：已完成 ${done} / ${total} 项` : '正在检查主要功能…';
    } else if (active.startsWith('fast ')) {
        const total = totals.fast;
        const done = Math.min(phaseDone('fast'), total);
        detail = total ? `正在检查常用功能：已完成 ${done} / ${total} 项` : '正在检查常用功能…';
    } else if (active.startsWith('integration ')) {
        const total = totals.integration;
        const done = Math.min(phaseDone('integration'), total);
        detail = total ? `正在检查模块配合：已完成 ${done} / ${total} 项` : '正在检查模块配合…';
    } else if (active === 'Python tests') {
        detail = '正在检查后台服务…';
    } else if (/whitespace|Syntax:|Python compile/.test(active)) {
        detail = '正在准备自动检查…';
    } else if (active) {
        detail = '正在运行自动检查…';
    }
    return { fraction: Math.max(0, Math.min(1, numberOr(fraction, 0))), detail };
}

export function buildProgressView({ state = {}, report = null, now = new Date() } = {}) {
    const tag = typeof state.tag === 'string' && state.tag.trim() ? state.tag.trim() : '新版本';
    const status = ['running', 'passed', 'failed'].includes(state.status) ? state.status : 'running';
    const requestedStep = STEP_ORDER.includes(state.currentStep) ? state.currentStep : 'notes';
    const currentIndex = STEP_ORDER.indexOf(requestedStep);
    const test = describeTestProgress(report);
    let percent = 0;
    let headline = '';
    let message = '';
    if (status === 'passed') {
        percent = 100;
        headline = '检查全部通过，可以发布';
        message = `版本和更新说明没问题，所有自动检查也都通过了。现在可以提交代码、打标签并发布 ${tag}。`;
    } else if (status === 'failed') {
        const failedBase = { notes: 5, tests: 25 + 50 * test.fraction, safety: 82, finish: 94 };
        percent = failedBase[requestedStep] ?? 5;
        headline = '发布检查没通过';
        message = '先处理下面的问题，处理完再重新运行一次发布检查。';
    } else if (requestedStep === 'notes') {
        percent = 5;
        headline = '正在检查版本和更新说明';
        message = '先确认版本号和这次要写的更新说明没问题，然后开始跑自动检查。';
    } else if (requestedStep === 'tests') {
        percent = 25 + 50 * test.fraction;
        headline = '正在跑全部自动检查';
        message = '把主要功能自动测一遍。页面会实时显示检查进度，请稍等。';
    } else if (requestedStep === 'safety') {
        percent = 82;
        headline = '正在检查图片素材和发布文件';
        message = '确认图片素材和发布相关的配置文件都没有问题。';
    } else {
        percent = 94;
        headline = '正在整理检查结果';
        message = '马上就能知道这个版本能不能发布。';
    }

    const stepState = index => {
        if (status === 'passed') return 'done';
        if (status === 'failed') return index < currentIndex ? 'done' : index === currentIndex ? 'failed' : 'pending';
        return index < currentIndex ? 'done' : index === currentIndex ? 'active' : 'pending';
    };
    const details = {
        notes: {
            done: '版本号和更新说明都没问题。',
            active: '正在核对版本号和更新说明…',
            failed: '版本号或更新说明需要修改。',
            pending: ''
        },
        tests: {
            done: '全部自动检查已通过。',
            active: test.detail,
            failed: report?.complete ? '自动检查有项目没通过。' : test.detail,
            pending: ''
        },
        safety: {
            done: '图片素材和发布文件都没问题。',
            active: '正在检查图片素材和发布文件…',
            failed: '图片素材或发布文件检查没通过。',
            pending: ''
        },
        finish: {
            done: '所有检查都通过，可以发布。',
            active: '正在汇总检查结果…',
            failed: '前面有检查没通过，暂时不能发布。',
            pending: ''
        }
    };
    const labels = { done: '已完成', active: '正在处理', failed: '没通过', pending: '还没开始' };
    const steps = RELEASE_STEPS.map((step, index) => {
        const kind = stepState(index);
        return {
            id: step.id,
            title: step.title,
            plain: step.plain,
            state: kind,
            status: labels[kind],
            detail: details[step.id][kind] || ''
        };
    });
    return {
        version: tag,
        updatedAt: state.updatedAt || now.toISOString(),
        status,
        headline,
        message,
        percent: Math.max(0, Math.min(100, Math.round(percent))),
        currentStep: status === 'passed' ? RELEASE_STEPS.length - 1 : Math.max(0, currentIndex),
        totalSteps: RELEASE_STEPS.length,
        steps,
        error: status === 'failed' ? String(state.error || '请重新运行发布检查后查看详细原因。') : ''
    };
}

export function createReleaseProgressServer({ statePath, reportPath = '', pagePath = resolve(root, 'release-progress/index.html') }) {
    const page = () => readFileSync(pagePath, 'utf8');
    return createServer((request, response) => {
        const pathname = new URL(request.url || '/', 'http://127.0.0.1').pathname;
        if (pathname === '/health') {
            response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
            response.end('{"ok":true}');
            return;
        }
        if (pathname === '/progress.json') {
            const state = readJSON(statePath, { status: 'running', currentStep: 'notes' });
            const report = reportPath ? readJSON(reportPath, null) : null;
            response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
            response.end(JSON.stringify(buildProgressView({ state, report })));
            return;
        }
        if (pathname === '/' || pathname === '/index.html') {
            try {
                response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
                response.end(page());
            } catch (error) {
                response.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
                response.end(`进度页面打不开：${error.message}`);
            }
            return;
        }
        if (pathname === '/favicon.ico') {
            response.writeHead(204);
            response.end();
            return;
        }
        response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        response.end('Not found');
    });
}

export function openProgressPage(url) {
    const command = process.platform === 'win32' ? (process.env.ComSpec || 'cmd.exe')
        : process.platform === 'darwin' ? 'open' : 'xdg-open';
    const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
    try {
        const child = spawn(command, args, { stdio: 'ignore', detached: true, windowsHide: true });
        child.on('error', () => {});
        child.unref();
        return true;
    } catch {
        return false;
    }
}

export function parseReleaseProgressArgs(args) {
    const [command = 'serve', ...rest] = args;
    const options = { command, open: false, reportPath: '', statePath: '', pagePath: resolve(root, 'release-progress/index.html'), readyFile: '', parentPid: 0 };
    for (let index = 0; index < rest.length; index++) {
        const key = rest[index];
        if (key === '--open') { options.open = true; continue; }
        if (key === '--no-open') { options.open = false; continue; }
        if (!['--state', '--report', '--page', '--ready-file', '--parent-pid'].includes(key)) {
            throw new Error(`未知参数：${key}`);
        }
        const value = rest[++index];
        if (value === undefined) throw new Error(`缺少参数值：${key}`);
        if (key === '--state') options.statePath = value;
        else if (key === '--report') options.reportPath = value;
        else if (key === '--page') options.pagePath = value;
        else if (key === '--ready-file') options.readyFile = value;
        else if (key === '--parent-pid') options.parentPid = Number(value);
    }
    if (options.command !== 'serve') throw new Error(`未知命令：${options.command}`);
    if (!options.statePath) throw new Error('缺少状态文件路径');
    return options;
}

export function serveReleaseProgress(options) {
    const server = createReleaseProgressServer({
        statePath: options.statePath,
        reportPath: options.reportPath,
        pagePath: options.pagePath
    });
    let stopping = false;
    const stop = () => {
        if (stopping) return;
        stopping = true;
        server.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 500).unref();
    };
    server.on('error', error => {
        console.error(`发布进度服务启动失败：${error.message}`);
        process.exit(1);
    });
    // Always let the OS assign a free local port; never take a fixed port from
    // another local app such as designlog.
    server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        const url = `http://127.0.0.1:${address.port}/`;
        if (options.readyFile) {
            mkdirSync(dirname(options.readyFile), { recursive: true });
            writeFileSync(options.readyFile, JSON.stringify({ url, port: address.port, pid: process.pid }, null, 2) + '\n');
        }
        console.log(`Release progress: ${url}`);
        if (options.open) openProgressPage(url);
    });
    if (Number.isInteger(options.parentPid) && options.parentPid > 0) {
        setInterval(() => {
            try {
                process.kill(options.parentPid, 0);
            } catch {
                stop();
            }
        }, 2000).unref();
    }
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    process.on('SIGHUP', stop);
    return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        const options = parseReleaseProgressArgs(process.argv.slice(2));
        serveReleaseProgress(options);
    } catch (error) {
        console.error(error.message);
        process.exit(1);
    }
}
