import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, statSync } from 'node:fs';
import { archiveEvents } from './release-report-archive.mjs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RELEASE_STEPS } from './release-progress.mjs';
import { timingFile, saveTiming, archivedTiming, hasTiming } from './full-timing.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = path => JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
const escape = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const time = at => new Date(at).toLocaleString('sv-SE', { hour12: false });
const order = (a, b) => Date.parse(a.at) - Date.parse(b.at);

function recordLocal(events, path, report, interrupted) {
    const state = read(path);
    const { currentStep, updatedAt, startedAt, error } = state;
    const status = interrupted ? 'stopped' : state.status;
    const round = events.find(e => startedAt && e.startedAt === startedAt)?.round ??
        1 + Math.max(0, ...events.map(e => e.round || 0));
    const add = event => events.push({ round, startedAt, ...event });
    const step = RELEASE_STEPS.find(step => step.id === currentStep)?.title;
    const title = { tests: '全量回归测试', finish: '本机发布检查' }[currentStep] || step;
    const details = [error];
    let phasesForRound;
    let timing;
    let at = updatedAt;
    if (currentStep === 'tests' && status === 'running') {
        add({ at, title: '版本、工具链与发布说明校验', status: 'passed' });
    }
    if ((currentStep === 'safety' && status === 'running') || (currentStep === 'tests' && status !== 'running')) {
        let summary = {};
        if (report && existsSync(report)) {
            try { summary = read(report); } catch { details.push('测试报告不完整'); }
            if (interrupted) at = statSync(report).mtime.toISOString();
        }
        const files = Object.values(summary.fileProgress ?? {}).flatMap(phase => phase.results ?? []);
        if (timingFile.test(summary.timingFile)) timing = summary.timingFile;
        const failures = files.filter(file => file.passed === false);
        const phases = [];
        for (const result of summary.results ?? []) {
            const line = [result.label, result.seconds && result.seconds + ' 秒', result.error || result.signal ||
                (!result.passed && '退出码 ' + result.exitCode)].filter(Boolean).join(' · ');
            phases.push((result.passed ? '通过 ' : '失败 ') + line);
            const [key] = result.label.split(' ');
            const name = { fast: '快速测试', integration: '集成测试', browser: '浏览器测试', Python: 'Python' }[key];
            if (result.completedAt && name) add({ at: result.completedAt, status: result.passed ? 'passed' : 'failed',
                title: name + ' ' + result.label.slice(key.length).trim(), detail: line, phase: true });
        }
        for (const file of failures) {
            if (file.completedAt) add({ at: file.completedAt, title: '发现失败用例', status: 'failed', detail: file.file, phase: true });
        }
        const detail = [...failures.map(f => f.file), ...phases, summary.active && '最后执行到 ' + summary.active,
            files.length && '浏览器文件 ' + files.length + ' 个，失败 ' + failures.length + ' 个'].filter(Boolean).join('\n');
        if (currentStep === 'safety') add({ at, title: '全量回归测试', status: 'passed', detail, phases: summary.results, timing });
        else details.push(detail);
        if (currentStep === 'tests') phasesForRound = summary.results;
    }
    if (currentStep === 'finish' && status === 'running') {
        add({ at, title: '媒体素材安全检查', status: 'passed' });
        return;
    }
    add({ at, title: interrupted ? title + ' · 上次运行未收尾' : title, status,
        outcome: status !== 'running', phases: phasesForRound, timing: currentStep === 'tests' ? timing : undefined,
        detail: details.filter(Boolean).join('\n') });
}

function github(...args) {
    return JSON.parse(execFileSync('gh', args, { cwd: root, encoding: 'utf8', timeout: 30000 }));
}

function syncRuns(tag, events, gh) {
    const seenJobs = new Set();
    for (let i = 0; i < events.length;) {
        const event = events[i];
        const job = event.status === 'passed' && typeof event.detail === 'string' &&
            /^GitHub Actions #\d+\/\d+$/.test(event.detail);
        const identity = job && event.title + '\0' + event.at;
        if (job && seenJobs.has(identity)) { events.splice(i, 1); continue; }
        if (job) seenJobs.add(identity);
        i++;
    }
    const runs = gh('run', 'list', '--workflow', 'release.yml', '--branch', tag, '--limit', '100',
        '--json', 'databaseId,attempt,headSha,headBranch');
    for (const run of runs) {
        if (run.headBranch !== tag) continue;
        for (let attempt = 1; attempt <= run.attempt; attempt++) {
            const key = run.databaseId + '/' + attempt;
            if (events.some(e => e.key === key) && events.some(e => e.run === key)) continue;
            const data = gh('run', 'view', String(run.databaseId), '--attempt', String(attempt),
                '--json', 'jobs,startedAt,updatedAt,status,conclusion,url');
            const title = 'GitHub Actions #' + key;
            const failures = data.jobs.filter(j => j.conclusion && !['success', 'skipped', 'neutral'].includes(j.conclusion))
                .map(j => [j.name, ...(j.steps ?? []).filter(s => s.conclusion === 'failure').map(s => s.name)].join(' → '));
            const status = data.status !== 'completed' ? 'running' : data.conclusion === 'success' ? 'passed' : 'failed';
            for (let i = events.length - 1; i >= 0; i--) {
                if (events[i].key === key || events[i].run === key) events.splice(i, 1);
            }
            events.push({ run: key, title, status: 'running', at: data.startedAt, detail: run.headSha });
            for (const job of data.jobs) {
                if (job.conclusion !== 'success') continue;
                const recorded = events.some(e => e.title === job.name && e.status === 'passed' &&
                    e.at === job.completedAt && typeof e.detail === 'string' && e.detail.startsWith('GitHub Actions #'));
                if (!recorded) events.push({ run: key, title: job.name,
                    status: 'passed', at: job.completedAt, detail: title });
            }
            if (status !== 'running') events.push({ key, title, status, at: data.updatedAt,
                detail: [data.conclusion, ...failures, data.url].filter(Boolean).join('\n') });
        }
    }
}

function duration(ms) {
    const seconds = Math.floor(ms / 1000);
    return [Math.floor(seconds / 3600) + ' 小时', Math.floor(seconds / 60) % 60 + ' 分', seconds % 60 + ' 秒']
        .filter(part => !part.startsWith('0 ')).join(' ') || (ms ? '不足 1 秒' : '0 秒');
}

function phaseChart(phases = []) {
    const groups = new Map();
    for (const phase of phases) {
        const key = phase.label.split(' ')[0];
        const name = ({ fast: '快速测试', integration: '集成测试', browser: '浏览器测试' })[key] ||
            (phase.label === 'Python tests' ? 'Python 测试' : '前置检查');
        const group = groups.get(name) || { seconds: 0, passed: true };
        group.seconds += Number(phase.seconds) || 0;
        group.passed &&= phase.passed;
        groups.set(name, group);
    }
    const total = [...groups.values()].reduce((sum, group) => sum + group.seconds, 0);
    if (!total) return '';
    return '<div class="chart">' + [...groups].map(([name, group]) =>
        `<div class="${group.passed ? 'passed' : 'failed'}"><span>${name}</span>
        <meter min="0" max="${total}" value="${group.seconds}"></meter>
        <span>${duration(Math.round(group.seconds * 1000))}</span><b>${group.passed ? '通过' : '失败'}</b></div>`
    ).join('') + '</div>';
}

function render(tag, events, dir) {
    const timingLink = event => timingFile.test(event.timing) && existsSync(join(dir, 'timings', event.timing))
        ? `<a href="timings/${event.timing}" target="_blank" rel="noopener">第 ${Number(event.round)} 轮 · 全量测试耗时</a>` : '';
    const issues = events.filter(e => e.status === 'failed').length;
    const fixes = events.filter(e => e.status === 'fix').length;
    const published = events.some(e => e.status === 'published');
    const labels = { running: '开始', passed: '通过', failed: '失败', stopped: '未完成', fix: '修复', published: '已发布', commit: '提交', skipped: '跳过' };
    const remote = e => Boolean(e.key || e.run || e.status === 'published');
    const local = events.filter(e => !remote(e));
    const rounds = [...new Set(local.map(e => e.round).filter(Boolean))].sort((a,b) => a-b);
    const attempts = rounds.map(round => {
        const group = local.filter(e => e.round === round);
        const last = group.at(-1);
        const status = last.outcome ? last.status : 'running';
        const start = group[0].startedAt || group[0].at;
        return { round, status, start, elapsed: Math.max(0, Date.parse(last.at) - Date.parse(start)) };
    });
    const longest = Math.max(1, ...attempts.map(a => a.elapsed));
    const controls = attempts.map(({round, status, start, elapsed}) =>
        `<button class="${status}" data-round="${Number(round)}" aria-pressed="false">
            <span>第 ${Number(round)} 轮 <em>${status === 'running' ? '进行中' : labels[status]}</em></span>
            <span class="track"><i style="width:${elapsed * 100 / longest}%"></i></span>
            <strong><time>${time(start).slice(11)}</time> ${duration(elapsed)}</strong></button>`
    ).join('');
    const names = new Map([['prepare', '准备发布环境'], ['build_windows', '构建 Windows 安装包'],
        ['build_macos', '构建 macOS 安装包'], ['GitHub Release', '发布 GitHub Release']]);
    const start = Date.parse(local[0]?.at);
    const end = Date.parse(local.at(-1)?.at);
    const rows = events.map((event, i) => {
        const { at, title, detail, status } = event;
        const type = Object.hasOwn(labels, status) ? status : 'running';
        const stamp = time(at);
        const previous = events[i - 1];
        const gap = previous ? duration(Date.parse(at) - Date.parse(previous.at)) : '';
        const name = event.run || type === 'published' ? names.get(title) || title : title;
        const info = [name !== title && title, detail].filter(Boolean).join('\n').split('\n')
            .map(line => /^https:\/\/github\.com\/[^\s"'<>]+$/.test(line)
                ? `<a href="${escape(line)}" target="_blank" rel="noreferrer">在 GitHub 查看</a>` : escape(line)).join('\n');
        const prefix = event.round ? '第 ' + Number(event.round) + ' 轮 · ' : '';
        const category = /^(专项测试|定向验证) · /.exec(name)?.[1];
        const heading = category ? name.slice(category.length + 3) : name;
        const subtitle = event.summary || (type === 'failed' && detail ? detail.split('\n')[0] : '');
        return `<li class="${type}" data-day="${stamp.slice(0, 10)}" data-at="${Date.parse(at)}" data-round="${Number(event.round || 0)}" data-source="${remote(event) ? 'github' : 'local'}">
            <time>${stamp.slice(11)}<small>${gap ? '+' + gap : '起点'}</small>${category ? '<span>' + category + '</span>' : ''}</time>
            <span class="node" aria-hidden="true"></span>
            <details>
                <summary><strong>${prefix}${escape(heading)}${subtitle ? '<span>' + escape(subtitle) + '</span>' : ''}</strong><b>${labels[type]}</b></summary>
                ${phaseChart(event.phases)}
                ${timingLink(event) || (event.timing ? '<small>耗时明细已回收或文件缺失</small>' : '')}
                <p>${info || '此步骤没有附加信息'}</p>
            </details></li>`;
    }).join('');
    const fields = {
        timingLinks: local.map(timingLink).filter(Boolean).reverse().join(''),
        tag, rows, attempts: controls, rounds: rounds.length, local: local.length, github: events.length - local.length,
        date: local.length ? time(start).slice(0, 10) : '',
        count: events.length, problems: issues + fixes + events.filter(e => e.status === 'stopped').length,
        archive: events.some(e => e.archive) ? '历史检查按日志创建及修改时间展示，修复按提交时间展示。' : '',
        state: published ? 'GitHub 已发布' : '尚未确认发布',
        stats: `${issues} 次问题 · ${fixes} 条修复记录`,
        zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        span: local.length ? '本机记录跨度 ' + duration(end - start) : '暂无本机记录'
    };
    return readFileSync(join(root, 'release-progress/report.html'), 'utf8')
        .replace(/{{(\w+)}}/g, (_, key) => fields[key]);
}

export function updateReport([tag, action, arg, extra], base = join(root, '.scratch/release-reports'), gh = github) {
    if (!/^v\d+\.\d+\.\d+$/.test(tag)) throw Error('Expected a release tag like v1.2.3');
    const dir = join(base, tag);
    const history = join(dir, 'events.json');
    const page = join(dir, 'index.html');
    const events = existsSync(history) ? read(history) : [];
    let syncError;
    const archive = join(root, '.scratch', 'release-' + tag.replaceAll('.', ''));
    if (action === 'archive' || (action === 'sync' && gh === github && existsSync(archive))) {
        try {
            const records = archiveEvents(root, tag, {
                includeGates: !events.some(e => e.round && !e.archive),
                timingFor(gate) {
                    const prior = events.find(e => e.archive && e.outcome && e.round === gate.round && e.timing);
                    if (prior) return prior.timing;
                    if (hasTiming(join(root, '.scratch'))) return;
                    return saveTiming(join(dir, 'timings'), archivedTiming(tag, gate));
                }
            });
            for (let i = events.length - 1; i >= 0; i--) {
                if (events[i].archive && !(events[i].round && !records.some(r => r.round))) events.splice(i, 1);
            }
            events.push(...records.map(e => ({ ...e, archive: true })));
        } catch (error) {
            if (action === 'archive') throw error;
            syncError = error;
        }
    }
    if (action === 'state' || action === 'interrupted') recordLocal(events, arg, extra, action === 'interrupted');
    else if (action === 'fixtures' && ['skipped', 'passed'].includes(arg)) {
        events.push({ at: new Date().toISOString(), title: '回归工作流文件校验', status: arg,
            detail: arg === 'skipped' ? '没有找到 workflows/regression 目录' : '校验 workflows/regression 中的 JSON 文件' });
    } else if (action === 'sync') {
        try { syncRuns(tag, events, gh); } catch (error) { syncError = error; }
        try {
            const release = gh('release', 'view', tag, '--json', 'publishedAt,isDraft,url,assets');
            const old = events.findIndex(e => e.status === 'published');
            if (old >= 0) events.splice(old, 1);
            if (!release.isDraft && release.publishedAt) events.push({ status: 'published', at: release.publishedAt,
                title: 'GitHub Release', detail: [release.url, ...release.assets.map(a => a.name)].join('\n') });
        } catch (error) { syncError ??= error; }
    } else if ((action === 'issue' && arg) || (action === 'fix' && arg && extra)) {
        events.push({ at: new Date().toISOString(), status: action === 'issue' ? 'failed' : 'fix', title: arg, detail: extra || '' });
    } else if (!['render', 'archive'].includes(action)) throw Error('Use sync | archive | issue <problem> | fix <problem> <solution> | render');
    events.sort(order);
    mkdirSync(dir, { recursive: true });
    for (const [path, content] of [[history, JSON.stringify(events, null, 2)], [page, render(tag, events, dir)]]) {
        const temp = path + '.' + process.pid + '.tmp';
        writeFileSync(temp, content);
        renameSync(temp, path);
    }
    if (syncError) throw syncError;
    return page;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try { console.log(updateReport(process.argv.slice(2))); }
    catch (error) { console.error(error.message); process.exitCode = 1; }
}
