import { stripVTControlCharacters } from 'node:util';

function safeUrl(raw) {
    try {
        const url = new URL(raw);
        if (url.protocol === 'file:' || ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
            const path = url.pathname.match(/(?:^|\/)((?:tests|scripts|js|css|backend)\/[\w./-]+\.(?:m?js|css|py)(?::\d+){0,2})$/i);
            if (path) return path[1];
        }
    } catch { /* malformed or partial URL */ }
    return '[网址已省略]';
}

export function redact(text) {
    return stripVTControlCharacters(String(text ?? ''))
        .replace(/\b(?:https?|file):\/\/[^\s"'<>)]+/gi, safeUrl)
        .replaceAll(process.cwd(), '.').replaceAll(process.cwd().replaceAll('\\', '/'), '.')
        .replace(/(?:[A-Z]:[\\/]Users|\/(?:Users|home))[\\/][^\\/\s]+/gi, '~')
        .replace(/(?:data:\S+?;base64,)?[A-Za-z0-9+/=_-]{80,}/g, '[长数据已省略]')
        .replace(/(?:authorization|api[-_ ]?key|access[-_ ]?token|token|password|passwd|secret|cookie|credential|密钥|密码|令牌)["']?\s*[:=].*/gi, '[敏感字段已省略]')
        .replace(/\b(?:Bearer\s+|Basic\s+|sk-)[\w.+/=:-]+/gi, '[凭据已省略]')
        .replace(/Browser\/server diagnostics:.*/g, '[请求明细已省略]');
}

// Preserve project frames after long assertion diffs or a dump of the entire page.
export function diagnostic(value) {
    const lines = redact(value).split(/\r?\n/);
    const frames = lines.filter(line => /^\s*at /.test(line) && /(?:tests|js|scripts)[\\/]/.test(line));
    const message = lines.filter(line => !/^\s*at /.test(line)).join('\n').trim();
    let compact = message;
    if (message.length > 950) {
        const page = message.includes('The input did not match the regular expression') && message.includes('Input:');
        const middle = page ? message.split('Input:').slice(1).join('Input:') : message.slice(420, -260);
        const paths = [...new Set(middle.match(/\b(?:js|css|scripts|backend|tests)\/[\w./-]+\.(?:m?js|css|py)(?::\d+){0,2}/g))];
        const highlights = [...new Set(middle.split(/\r?\n/).filter(line =>
            /未知|运行中|跨域|超时|失败|异常|错误|Error:|expected:|actual:/i.test(line)).map(line => line.trim().slice(0, 140)))];
        compact = page && highlights.length
            ? [message.split('Input:')[0].trim(), '页面状态摘录', ...highlights.slice(0, 4), ...paths.slice(0, 4)].join('\n')
            : [message.slice(0, 420), '…（中段摘录）…', ...paths.slice(0, 4),
                ...highlights.slice(0, 3), message.slice(-260)].join('\n');
    }
    return [compact, ...frames.slice(0, 4).map(line => line.trim())].filter(Boolean).join('\n');
}

const modes = { full: '全量回归', daily: '日常测试', custom: '自选测试' };

export function buildSummary(state) {
    const { items, mode, revision, uncovered, status, problem } = state;
    const count = kind => items.filter(row => row.status === kind).length;
    const failed = items.filter(row => row.status === 'failed' || row.cases.some(test => test.status === '失败'));
    const stopped = status === 'stopped';
    const cases = items.flatMap(item => item.cases.filter(record => record.kind === '用例'));
    const totals = ['通过', '失败', '跳过', '预期失败'].flatMap(result => {
        const n = cases.filter(record => record.status === result).length;
        return n ? [result + ' ' + n] : [];
    }).join('，');
    const result = status === 'finished' ? (failed.length || problem || uncovered.length ? '未通过' : '通过')
        : stopped ? '已停止，未完成验收' : '尚未结束';
    const seconds = (((state.end ?? Date.now()) - state.start) / 1000).toFixed(1);
    const text = [
        ['CainFlow ' + modes[mode] + ' · ' + result, revision, process.platform + ' Node ' + process.version,
            '并发 快速 ' + state.fast + ' / 浏览器 ' + state.browser, seconds + 's'].join(' | '),
        '检查项 ' + count('passed') + '/' + items.length + ' 通过，失败 ' + count('failed') +
            '，中断 ' + count('interrupted') + '，未启动 ' + count('pending') +
            (count('running') ? '，执行中 ' + count('running') : '')
    ];
    if (cases.length) text.push('用例 ' + cases.length + '（' + totals + '）');
    if (problem) text.push(problem);
    if (uncovered.length) text.push('以下改动未关联测试，请检查覆盖范围', ...uncovered);
    if (failed.length || uncovered.length || problem) {
        text.push('请复现并修复，保留原断言，分别验证 Local 和 Web。以下日志仅供诊断。');
    }
    for (const item of failed) {
        text.push('', item.name + ' · ' + item.tier + ' · ' +
            (item.signal || '退出码 ' + (item.exitCode ?? '未知')) + (item.ms == null ? '' : ' · ' + item.ms + 'ms'));
        for (const test of item.cases.filter(test => test.status === '失败')) {
            text.push([test.name, test.location].filter(Boolean).join(' @ '));
            if (test.error) text.push(test.error);
        }
        if (item.error) text.push(item.error);
    }
    for (const item of items.filter(item => item.status === 'interrupted')) {
        text.push('手动中断 · ' + item.name + (item.current ? ' · ' + item.current : ''));
    }
    if (stopped && count('pending')) {
        const next = items.filter(item => item.status === 'pending').slice(0, 5);
        text.push('未启动项（最多列出前 5 项）', ...next.map(item => item.name));
    }
    const rerun = failed.filter(item => /^tests\/[\w./-]+\.(mjs|py)$/.test(item.name));
    if (rerun.length) text.push('', '定向复测', 'node scripts/run-tests.mjs --mode custom --no-dashboard' +
        rerun.map(item => ' --changed ' + item.name).join(''));
    return redact(text.join('\n'));
}
