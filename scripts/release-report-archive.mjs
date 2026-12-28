import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

function tests(log) {
    const results = [...log.matchAll(/^ℹ pass (\d+)\s+ℹ fail (\d+)/gm)];
    const summary = results.map(([, pass, fail]) => pass + ' 通过，' + fail + ' 失败');
    const python = log.match(/^Ran (\d+) tests? .*?\r?\n\s*(OK.*|FAILED.*)/m);
    if (python) summary.push('Python ' + python[1] + ' 项 · ' + python[2]);
    const failures = new Set([...log.matchAll(/^(?:✖ (?!failing tests:)|ERROR: |FAIL: |\[browser .*?\] FAIL )(.+)/gm)]
        .map(match => match[1].replace(/ \([\d.]+(?:ms|s)\)$/, '')));
    const failed = failures.size || results.some(match => +match[2]) || python?.[2].startsWith('FAILED');
    return { summary, failures, failed };
}

// Earlier releases kept per-attempt logs, without per-test wall clock timestamps.
export function archiveEvents(root, tag, { includeGates = true, timingFor } = {}) {
    const feature = 'release-' + tag.replaceAll('.', '');
    const dir = join(root, '.scratch', feature);
    if (!existsSync(dir)) throw Error('未找到本机归档 ' + dir);
    const events = [];
    const files = readdirSync(dir);
    const captions = files.includes('report-labels.json') ? JSON.parse(readFileSync(join(dir, 'report-labels.json'), 'utf8')) : {};
    const gates = files.filter(file => includeGates && /^gate-\d+\.log$/.test(file))
        .sort((a,b) => a.localeCompare(b, 'en', { numeric:true }));
    for (const file of gates) {
        const log = readFileSync(join(dir, file), 'utf8');
        if (log.match(/^APP_VERSION_NUMBER = (\S+)/m)?.[1] !== tag.slice(1)) throw Error('版本不匹配 ' + file);
        const { birthtime, mtime } = statSync(join(dir, file));
        const round = Number(file.match(/\d+/)[0]);
        const startedAt = birthtime.toISOString();
        const passed = log.includes('Release readiness validation: PASSED');
        const stopped = !passed && !log.includes('Release readiness validation: FAILED');
        const { failures } = tests(log);
        const report = files.find(f => [file.replace('.log', '-report.json'), file.replace('.log', '-progress.json')].includes(f));
        const data = report ? JSON.parse(readFileSync(join(dir, report), 'utf8').replace(/^\uFEFF/, '')) : {};
        const results = data.results ?? [];
        const failedFiles = data.fileProgress?.browser?.results?.filter(r => !r.passed).map(r => r.file) ?? [];
        const phases = results.map(r => {
            const output = log.split('==> ' + r.label)[1]?.split('==> ')[0] || '';
            const counts = tests(output).summary.join('，');
            return (r.passed ? '通过  ' : '失败  ') + r.label + '  ·  ' + r.seconds + ' 秒  ' + counts;
        });
        const detail = [...new Set([...failedFiles, ...failures]), ...phases,
            data.active && '中断时执行到 ' + data.active,
            log.includes('skipping fixture validation') && '未找到回归工作流目录，跳过该项',
            passed && log.includes('Media asset safety gate: passed') && '媒体安全检查通过',
            file, report].filter(Boolean).join('\n');
        events.push({ round, startedAt, at: startedAt, status: 'running', title: '启动全量测试',
            detail: [file, log.includes('Release notes validated:') && '已验证发布说明'].filter(Boolean).join('\n') });
        events.push({ round, startedAt, at: mtime.toISOString(), status: passed ? 'passed' : stopped ? 'stopped' : 'failed',
            outcome: true, title: stopped ? '全量测试未完成' : '全量测试与发布检查', detail, phases: results,
            timing: file === gates.at(-1) ? timingFor?.({ round, log, data, startedAt, end: mtime, passed }) : undefined,
            summary: [failedFiles.length && failedFiles.length + ' 个浏览器测试文件失败',
                results.some(r => !r.passed && r.label === 'Python tests') && 'Python 测试失败',
                passed && '全量回归及媒体安全检查通过'].filter(Boolean).join(' · ') });
    }
    for (const file of files.filter(f => /\.log$/.test(f) && !/^(gate-|github-)/.test(f))) {
        const path = join(dir, file);
        const { summary, failures, failed } = tests(readFileSync(path, 'utf8'));
        if (!summary.length) continue;
        const key = file.replace(/(-\d+)?\.log$/, '');
        const title = captions[key] || file.slice(0, -4);
        events.push({ at: statSync(path).mtime.toISOString(), title: (file.startsWith('special-') ? '专项测试' : '定向验证') + ' · ' + title,
            status: failed ? 'failed' : 'passed', summary: summary.join(' · '), detail: [file, ...failures].join('\n') });
    }
    const issues = join(dir, 'issues');
    if (!existsSync(issues)) return events;
    const refs = new Set([feature + '#']);
    for (const file of readdirSync(issues).filter(file => file.endsWith('.md'))) {
        const issue = readFileSync(join(issues, file), 'utf8');
        if (issue.includes('# 发布 CainFlow ' + tag)) {
            for (const [ref] of issue.matchAll(/[a-z][a-z0-9-]*#\d{3}\b/g)) refs.add(ref);
        }
    }
    const log = execFileSync('git', ['log', '--format=%h%x09%cI%x09%s', ...[...refs].map(ref => '--grep=' + ref), tag],
        { cwd: root, encoding: 'utf8' });
    for (const line of log.trim().split('\n')) {
        const [hash, at, subject] = line.split('\t');
        const ref = subject?.match(/([a-z][a-z0-9-]*)#(\d{3})\b/);
        if (!ref || (ref[1] !== feature && !refs.has(ref[0]))) continue;
        const folder = join(root, '.scratch', ref[1], 'issues');
        if (!existsSync(folder)) continue;
        const file = readdirSync(folder).find(f => f.startsWith(ref[2] + '-') && f.endsWith('.md'));
        if (!file) continue;
        const issue = readFileSync(join(folder, file), 'utf8').replaceAll('\r', '');
        const section = key => issue.split('## ' + key + '\n')[1]?.split('\n## ')[0].trim();
        const publish = issue.includes('# 发布 CainFlow ' + tag);
        const resolved = !publish && /^status: closed$/m.test(issue) && section('Resolution') && !issue.includes('wontfix');
        events.push({ at, title: issue.match(/^# (.+)/m)?.[1] || subject, status: resolved ? 'fix' : 'commit',
            summary: hash + ' · ' + ref[0] + (resolved ? ' · 已关闭' : ' · 本机提交'),
            detail: [subject, section('Context'), section('Resolution'), section('Activity')].filter(Boolean).join('\n\n') });
    }
    return events;
}
