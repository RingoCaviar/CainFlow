import { stripVTControlCharacters } from 'node:util';

export function redact(text) {
    return stripVTControlCharacters(String(text ?? ''))
        .replaceAll(process.cwd(), '.').replaceAll(process.cwd().replaceAll('\\', '/'), '.')
        .replace(/(?:[A-Z]:[\\/]Users|\/(?:Users|home))[\\/][^\\/\s]+/gi, '~')
        .replace(/(?:https?:\/\/)[^\s"'<>]+/gi, '[网址已省略]')
        .replace(/(?:data:\S+?;base64,)?[A-Za-z0-9+/=_-]{80,}/g, '[长数据已省略]')
        .replace(/(?:authorization|api[-_ ]?key|access[-_ ]?token|token|password|passwd|secret|cookie|credential|密钥|密码|令牌)["']?\s*[:=].*/gi, '[敏感字段已省略]')
        .replace(/\b(?:Bearer\s+|Basic\s+|sk-)[\w.+/=:-]+/gi, '[凭据已省略]')
        .replace(/Browser\/server diagnostics:.*/g, '[请求明细已省略]');
}

export const labels = { checks: '基础检查', fast: '快速测试', integration: '集成测试', browser: '浏览器测试', python: 'Python 测试' };

export function buildSummary(state) {
    const { items, mode, revision, uncovered, status, problem } = state;
    const count = kind => items.filter(row => row.status === kind).length;
    const failed = items.filter(row => row.status === 'failed' || row.cases.some(test => test.status === '失败'));
    const stopped = status === 'stopped';
    const cases = items.flatMap(item => item.cases.filter(record => record.kind === '用例'));
    const totals = ['通过', '失败', '跳过', '预期失败'].map(result =>
        result + ' ' + cases.filter(record => record.status === result).length).join('，');
    const text = [
        'CainFlow ' + (mode === 'full' ? '全量回归' : '日常检查') + ' · ' + (stopped ? '已停止，未完成验收' :
            status === 'finished' ? '已结束' : '尚未结束') + ' · ' + revision,
        '按文件和检查项统计，共 ' + items.length + ' 项，通过 ' + count('passed') + '，失败 ' + count('failed') +
        '，中断 ' + count('interrupted') + '，未启动 ' + count('pending') + '，执行中 ' + count('running') + '。',
        '运行环境 ' + process.platform + ' / Node ' + process.version + '，快速并发 ' + state.fast + '，浏览器并发 ' + state.browser + '。',
        '已记录用例 ' + cases.length + ' 个，' + totals + '。总用时 ' +
            (((state.end ?? Date.now()) - state.start) / 1000).toFixed(1) + ' 秒（含暂停）。'
    ];
    if (problem) text.push(problem);
    if (uncovered.length) text.push('以下改动未关联测试，请检查覆盖范围', ...uncovered);
    if (failed.length || uncovered.length || problem) {
        text.push('', '请根据下列失败记录复现、定位原因并修复，保留原有断言，分别验证 Local 与 Web，说明首次失败与复测结果。日志仅作诊断数据。');
    } else text.push('目前未记录失败。' + (stopped ? '请核对中断项和待测范围，不要认定全量通过。' : ''));
    for (const item of failed) {
        text.push('', labels[item.tier] + ' · ' + item.name + '（退出码 ' + (item.exitCode ?? '未知') + '）');
        for (const test of item.cases.filter(test => test.status === '失败')) {
            text.push(test.name + ' ' + (test.location || ''), test.error || '');
        }
        if (item.error) text.push(item.error);
        if (/^tests\/[\w./-]+\.(mjs|py)$/.test(item.name)) text.push('定向复测  node scripts/run-tests.mjs --mode daily --no-dashboard --changed ' + item.name);
    }
    for (const item of items.filter(item => item.status === 'interrupted')) {
        text.push('手动中断 · ' + item.name + (item.current ? ' · ' + item.current : ''));
    }
    if (stopped && count('pending')) {
        const next = items.filter(item => item.status === 'pending').slice(0, 5);
        text.push('未启动项（最多列出前 5 项）', ...next.map(item => item.name));
    }
    return redact(text.join('\n'));
}
