import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, unlinkSync, writeFileSync, openSync, readSync, closeSync } from 'node:fs';
import { join, resolve } from 'node:path';

const signature = '<!doctype html>\n<!-- CainFlow full timings v1 -->';
export const timingFile = /^full-\d{13}-[0-9a-f-]{36}\.html$/;

export function archivedTiming(tag, { log, data, startedAt, end, passed }) {
    const rows = [];
    let phase;
    for (const line of log.split(/\r?\n/)) {
        if (line.startsWith('==> ')) phase = line.match(/^==> (fast|integration|browser) /)?.[1];
        if (line.includes('✖ failing tests:')) phase = null;
        if (!phase) continue;
        const match = line.match(/^\s*([✔✖﹣]) (.+) \(([\d.]+)ms\)/);
        if (match) rows.push({ phase, kind: '用例', name: match[2], ms: Number(match[3]),
            status: match[1] === '✔' ? '通过' : match[1] === '✖' ? '失败' : '跳过' });
    }
    for (const item of data.fileProgress?.browser?.results ?? []) {
        rows.push({ phase: 'browser', kind: '文件', file: item.file, ms: item.durationMs, status: item.passed ? '通过' : '失败' });
    }
    for (const item of data.results ?? []) {
        rows.push({ phase: '检查与批次', kind: '阶段', name: item.label, ms: Number(item.seconds)*1000, status: item.passed ? '通过' : '失败' });
    }
    return { start: Date.parse(startedAt), ms: end - Date.parse(startedAt), tag, rows, passed,
        missing: ['历史日志仅恢复有计时的条目，缺少 Python 逐项耗时。总耗时按日志文件时间估算。'] };
}

function generatedReports(scratch) {
    const base = join(scratch, 'release-reports');
    const tags = existsSync(base) ? readdirSync(base, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && /^v\d+\.\d+\.\d+$/.test(entry.name))
        .map(entry => entry.name) : [];
    const files = [];
    for (const tag of ['', ...tags]) {
        const dir = tag ? join(base, tag, 'timings') : join(scratch, 'full-timings');
        if (!existsSync(dir) || realpathSync(dir) !== resolve(dir)) continue;
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            if (!entry.isFile() || !timingFile.test(entry.name)) continue;
            const path = join(dir,entry.name);
            const fd = openSync(path, 'r');
            const prefix = Buffer.alloc(signature.length);
            try { readSync(fd, prefix); } finally { closeSync(fd); }
            if (prefix.toString() === signature) files.push({ path, tag, name:entry.name });
        }
    }
    return files;
}

export function hasTiming(scratch) {
    return generatedReports(scratch).length > 0;
}

export function pruneTimings(scratch, refresh = () => {}, newest = '') {
    const files = generatedReports(scratch).sort((a,b) => b.name.localeCompare(a.name));
    if (!files.length) return;
    const keep = files.find(f => f.name === newest && f.name.slice(5,18) === files[0].name.slice(5,18)) || files[0];
    const changed = new Set();
    for (const file of files) {
        if (file === keep) continue;
        try {
            unlinkSync(file.path);
            if (file.tag) changed.add(file.tag);
        } catch (error) { console.warn('旧耗时报告清理失败，下次重试', error.message); }
    }
    for (const tag of changed) refresh(tag);
    return keep.name;
}

export function saveTiming(dir, data) {
    mkdirSync(dir, { recursive: true });
    if (lstatSync(dir).isSymbolicLink() || realpathSync(dir) !== resolve(dir)) throw Error('计时目录不能经过目录链接');
    const template = readFileSync(new URL('./full-timing.html', import.meta.url), 'utf8');
    const name = 'full-' + String(Date.now()) + '-' + randomUUID() + '.html';
    const page = join(dir, name);
    writeFileSync(page, signature + '\n' + template.replace('{{data}}', () => JSON.stringify(data).replaceAll('<', '\\u003c')), { flag: 'wx' });
    return name;
}

export function startTiming(commands, workspace, scratch, tag, refresh, live = false, log = console.log) {
    if (tag && !/^v\d+\.\d+\.\d+$/.test(tag)) throw Error('Invalid release tag');
    const dir = tag ? join(scratch, 'release-reports', tag, 'timings') : join(scratch, 'full-timings');
    const temp = mkdtempSync(join(workspace, 'times-'));
    const files = [];
    for (const [i, command] of commands.entries()) {
        const path = join(temp, i + '.jsonl');
        const { args, label } = command;
        if (live) {
            if (!command.files) continue;
            command.timingPath = path;
        } else if (args[0] === '--test') {
            args.splice(2, 0, '--test-reporter-destination=stdout', '--test-reporter=./scripts/timing-reporter.mjs',
                '--test-reporter-destination=' + path);
        } else if (label.startsWith('browser ')) args.push('--case-times', path);
        else if (label === 'Python tests') args.splice(1, 1, 'scripts.timing_unittest', path);
        else continue;
        files.push({ path, label });
    }
    const start = Date.now();
    return summary => {
        const rows = summary.results.map(result => ({
            phase: '检查与批次', kind: '阶段', name: result.label, status: result.passed ? '通过' : '失败',
            ms: Date.parse(result.completedAt) - Date.parse(result.startedAt)
        }));
        const missing = [...summary.notRun, ...(summary.interrupted || []), ...(summary.pending || [])];
        for (const { path, label } of files) {
            if (summary.notRun.includes(label)) continue;
            const lines = existsSync(path) ? readFileSync(path, 'utf8').trim() : '';
            if (!lines) { missing.push(label); continue; }
            for (const line of lines.split('\n')) {
                try {
                    const item = JSON.parse(line);
                    rows.push({ ...item, phase: label.split(' ')[0] });
                } catch { missing.push(label); break; }
            }
        }
        const modules = new Map();
        for (const row of rows.filter(r => r.phase === 'Python')) {
            const file = modules.get(row.file) || { phase: 'Python', kind: '文件', file: row.file,
                name: 'Python 用例累计', status: '跳过', ms: 0 };
            file.ms += row.ms;
            if (row.status === '失败' || file.status === '跳过') file.status = row.status;
            modules.set(row.file, file);
        }
        rows.push(...modules.values());
        const data = { start, tag, ms: Date.now() - start, rows, missing,
            passed: summary.complete && summary.results.every(result => result.passed) };
        const name = saveTiming(dir, data);
        try { pruneTimings(scratch, refresh, name); }
        catch (error) { console.warn('耗时报告回收或复盘刷新失败', error.message); }
        log('全量测试耗时报告：' + join(dir, name));
        return { timingFile: name, missingTimings: missing };
    };
}
