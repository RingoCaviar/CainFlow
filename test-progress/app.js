'use strict';
const $ = id => document.getElementById(id);
const tiers = { checks: '基础检查', fast: '快速测试', integration: '集成测试', browser: '浏览器', python: 'Python' };
const states = { running: '执行中', failed: '失败', interrupted: '中断', passed: '通过', pending: '等待' };
const tags = { 'Working tree whitespace': '工作区空白检查', 'Staged whitespace': '暂存区空白检查',
    'Branch whitespace': '分支差异检查', 'Python compile': 'Python 编译检查' };
const label = item => tags[item.name] || item.name.replace(/^tests\//, '').replace(/^Syntax: /, '语法检查 · ');
const short = item => label(item).replace(/\.test\.mjs$/, '');
const el = (tag, text, cls) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (cls) node.className = cls;
    return node;
};
const clock = (ms, hours = false) => {
    const t = Math.max(0, Math.floor(ms / 1000));
    return [...(hours || t >= 3600 ? [Math.floor(t / 3600)] : []), Math.floor(t / 60) % 60, t % 60]
        .map(n => String(n).padStart(2, '0')).join(':');
};
const duration = ms => ms == null ? '—' : ms < 1000 ? Math.round(ms) + ' ms' : clock(ms);
let state, filter = 'all', selected, connected = false, busy = false, lastDetail = '';
const rows = new Map();
const done = () => Boolean(state?.end);
const now = () => state.end || Date.now();
const byStatus = status => state.items.filter(item => item.status === status);
const elapsed = item => item.ms ?? (item.start ? now() - item.start : null);

function choose(item) {
    selected = item.name;
    renderList();
    renderDetail();
    if (matchMedia('(max-width:880px)').matches) document.querySelector('#monitor aside').scrollIntoView({ block: 'nearest' });
}

function timeline() {
    const started = state.items.filter(item => item.start);
    const end = Math.max(1, (state.status === 'paused' && started.length
        ? Math.max(...started.map(i => i.start + i.ms)) : now()) - state.start);
    const span = Math.min(end, Number($('range').value) * 1000 || end);
    const left = end - span;
    const visible = started.filter(item => item.start + (item.ms ?? Infinity) >= state.start + left);
    const lanes = Math.max(1, ...visible.map(item => item.slot));
    const key = [left > 0, lanes, visible.map(item => item.name + item.status).join('|')].join('/');
    if ($('tracks').dataset.key !== key) {
        $('tracks').dataset.key = key;
        $('slots').textContent = lanes + ' 个执行位';
        $('tracks').replaceChildren();
        for (let lane = 1; lane <= lanes; lane++) {
            const row = el('div', undefined, 'track');
            row.append(el('label', '执行位 ' + lane));
            $('tracks').append(row);
        }
        for (const item of visible) {
            const bar = el('button', undefined, item.status);
            bar.setAttribute('aria-label', label(item) + ' · ' + states[item.status]);
            bar.append(el('span', short(item)));
            bar.onclick = () => choose(item);
            bar.dataset.index = state.items.indexOf(item);
            $('tracks').children[item.slot - 1].append(bar);
        }
        $('tracks').append(el('div', undefined, 'needle'));
    }
    const scale = span;
    const ratio = value => (100 * value / scale) + '%';
    $('axis').replaceChildren(...Array.from({ length: 7 }, (_, i) => {
        const ms = left + scale * i / 6;
        const tick = el('span', scale < 6000 ? (ms / 1000).toFixed(1) + 's' : clock(ms));
        tick.style.left = 100 * i / 6 + '%';
        return tick;
    }));
    $('tracks').querySelector('.needle').style.left = ratio(span);
    const trackWidth = $('tracks').clientWidth;
    for (const bar of $('tracks').querySelectorAll('button')) {
        const item = state.items[bar.dataset.index];
        const start = item.start - state.start - left;
        const width = Math.max(0, elapsed(item) + Math.min(0, start));
        bar.style.left = ratio(Math.max(0, start));
        bar.style.width = ratio(width);
        bar.firstChild.hidden = width / scale * trackWidth < 64;
        bar.title = label(item) + ' · ' + duration(elapsed(item));
    }
}

function renderList() {
    const text = $('search').value.trim().toLowerCase();
    const matches = item => !text || [item.name, label(item), ...item.cases.map(c => c.name), item.current || '']
        .some(name => name.toLowerCase().includes(text));
    const visible = state.items.filter(item => (!$('tier').value || item.tier === $('tier').value)
        && (filter === 'all' || item.status === filter) && matches(item));
    const rank = Object.keys(states);
    visible.sort((a, b) => rank.indexOf(a.status) - rank.indexOf(b.status) ||
        (a.status === 'passed' ? b.start - a.start : 0));
    const list = $('rows');
    const focus = document.activeElement;
    const scroll = list.scrollTop;
    let index = 0;
    for (const item of visible) {
        let row = rows.get(item.name);
        if (!row) {
            row = el('button', undefined, 'row');
            row.append(el('span'), el('code', label(item)), el('small', tiers[item.tier]), el('span'));
            row.title = item.name;
            row.onclick = () => choose(item);
            rows.set(item.name, row);
        }
        if (row.dataset.status !== item.status) {
            row.dataset.status = item.status;
            row.firstChild.className = 'mark ' + item.status;
            row.firstChild.textContent = states[item.status];
            row.lastChild.textContent = duration(elapsed(item));
        }
        if (list.children[index] !== row) list.insertBefore(row, list.children[index] || null);
        index++;
    }
    while (list.children.length > index) list.lastChild.remove();
    if (!visible.length) list.append(el('p', '没有匹配的测试项', 'empty'));
    list.scrollTop = scroll;
    if (list.contains(focus)) focus.focus({ preventScroll: true });
}

function renderDetail() {
    const failed = byStatus('failed');
    const item = state.items.find(r => r.name === selected) || failed[0] || byStatus('running')[0]
        || byStatus('interrupted')[0] || byStatus('passed').at(-1) || state.items[0];
    $('follow').hidden = !selected;
    if (!item) return;
    const key = [item.name, item.current, item.cases.length, item.status, state.status].join('|');
    if (key === lastDetail) return;
    lastDetail = key;
    $('detailTitle').textContent = item.status === 'failed' ? '失败详情' : '测试详情';
    const detail = $('detail');
    detail.replaceChildren(el('code', item.name), el('small', tiers[item.tier] + ' · ' + states[item.status] +
        (item.exitCode == null ? '' : ' · 退出码 ' + item.exitCode), item.status));
    if (item.error) detail.append(el('pre', item.error));
    if (item.current) detail.append(el('p', item.current, item.status));
    const cases = [...item.cases].reverse().sort((a, b) => Number(b.status === '失败') - Number(a.status === '失败'));
    if (cases.length) detail.append(el('small', '已记录 ' + cases.length + ' 个用例或套件'));
    for (const record of cases) {
        const p = el('p', record.name, 'case');
        p.append(el('small', [record.status, duration(record.ms), record.location].filter(Boolean).join(' · '),
            record.status === '失败' ? 'failed' : ''));
        detail.append(p);
        if (record.error) detail.append(el('pre', record.error));
    }
    for (const [name, row] of rows) row.setAttribute('aria-pressed', String(name === item.name));
}

function updateTime() {
    if (!state) return;
    $('elapsed').textContent = clock(now() - state.start, true);
    timeline();
    for (const item of byStatus('running')) {
        const row = rows.get(item.name);
        if (row) row.lastChild.textContent = duration(elapsed(item));
    }
}

function controls() {
    const planning = Boolean(state?.catalog);
    for (const button of document.querySelectorAll('.exit')) {
        button.hidden = !state?.round || !(planning || done());
        button.disabled = !connected || busy;
    }
    $('another').hidden = !state?.round || !done();
    $('another').disabled = $('refreshPlan').disabled = !connected || busy;
    if (planning) picker.update();
    const resume = ['paused', 'pausing'].includes(state?.status);
    const canControl = connected && !busy && !done() && state?.status !== 'stopping';
    $('pause').disabled = $('stop').disabled = !canControl;
    $('pause').querySelector('span').textContent = resume ? '继续测试' : '安全暂停';
    $('pause').querySelector('path').setAttribute('d', resume ? 'M6 4l9 6-9 6z' : 'M7 4v12m6-12v12');
    $('pause').title = resume ? '继续调度剩余文件' : '等待已启动的文件完成，暂停分配新任务';
    $('pause').hidden = $('stop').hidden = done();
    $('connection').className = connected ? 'passed' : done() ? '' : 'failed';
    $('connection').textContent = done() ? '结果已保留' : connected ? '本机服务已连接' : '连接断开，正在重连';
}

function render() {
    const counts = Object.fromEntries(Object.keys(states).map(key => [key, byStatus(key).length]));
    const total = state.items.length, completed = counts.passed + counts.failed;
    const percent = total ? (100 * completed / total).toFixed(1) : 0;
    $('title').textContent = { full: '全量回归', daily: '日常测试', custom: '自选测试' }[state.mode];
    $('revision').textContent = state.revision;
    const current = byStatus('running');
    const error = counts.failed || state.problem || state.uncovered.length;
    const phase = current.length ? tiers[current[0].tier] : '测试';
    $('status').textContent = ({ running: phase + '进行中', pausing: '等待当前项完成', paused: '已暂停',
        stopping: '正在停止', stopped: '已停止，未完成', finished: error ? '检查未通过' : '检查通过' })[state.status];
    $('status').className = done() ? error ? 'failed' : state.status === 'stopped' ? 'interrupted' : 'passed' : 'running';
    document.title = completed + '/' + total + ' · ' + $('status').textContent + ' · CainFlow';
    $('notice').textContent = [state.problem, state.uncovered.length ? '未关联测试的改动 · ' + state.uncovered.join('、') : ''].filter(Boolean).join('。');
    $('notice').hidden = !$('notice').textContent;
    $('done').textContent = '已完成 ' + completed + ' / ' + total;
    $('percent').textContent = percent + '%';
    $('progress').setAttribute('aria-valuenow', percent);
    $('counts').replaceChildren();
    $('progress').replaceChildren();
    for (const key of ['passed', 'failed', 'running', 'interrupted', 'pending']) {
        if (key === 'interrupted' && !counts[key]) continue;
        $('counts').append(el('span', states[key] + ' ' + counts[key], key));
        if (key !== 'pending' && counts[key]) {
            const segment = el('span', undefined, key);
            segment.style.width = (100 * counts[key] / total) + '%';
            $('progress').append(segment);
        }
    }
    for (const button of $('filters').children) {
        const key = button.dataset.status;
        button.textContent = (states[key] || '全部') + ' ' + (counts[key] ?? total);
        button.hidden = key === 'interrupted' && !counts[key];
        button.setAttribute('aria-pressed', String(key === filter));
    }
    const panel = $('current');
    for (const button of [...panel.children]) {
        if (!current.some(item => item.slot === Number(button.dataset.slot))) button.remove();
    }
    for (const item of current.sort((a, b) => a.slot - b.slot)) {
        let button = panel.querySelector('[data-slot="' + item.slot + '"]');
        if (!button) {
            button = el('button');
            button.dataset.slot = item.slot;
            const next = [...panel.children].find(node => Number(node.dataset.slot) > item.slot);
            panel.insertBefore(button, next || null);
        }
        button.replaceChildren(item.slot + ' · ' + label(item),
            el('span', item.current || (item.tier === 'checks' ? '检查中' : '正在加载用例')));
        button.title = button.textContent;
        button.onclick = () => choose(item);
    }
    $('copy').disabled = $('preview').disabled = !state.summary;
    $('copy').lastChild.textContent = error ? '复制给 AI 修复' : '复制 AI 摘要';
    $('hint').textContent = done() ? error ? '包含本轮失败项、报错位置和复测建议。' : '摘要保留本轮执行范围与状态。' : '可随时复制当前进度和已记录的问题。';
    controls();
    renderList();
    renderDetail();
    updateTime();
}

for (const [key, title] of Object.entries(tiers)) $('tier').add(new Option(title, key));
for (const key of ['all', 'running', 'failed', 'pending', 'interrupted', 'passed']) {
    const button = el('button');
    button.dataset.status = key;
    button.onclick = () => { filter = key; selected = null; $('rows').scrollTop = 0; render(); };
    $('filters').append(button);
}
$('follow').onclick = () => { selected = null; lastDetail = ''; renderDetail(); };
$('search').oninput = $('tier').onchange = () => { if (state) { $('rows').scrollTop = 0; renderList(); } };
$('range').onchange = updateTime;
async function send(action, data = {}) {
    if (busy || !connected) return;
    busy = true;
    controls();
    try {
        const result = await fetch(action, { method: 'POST', headers: { 'X-CainFlow': 'test' },
            body: JSON.stringify({ ...data, round: state.round }) });
        if (!result.ok) throw Error((await result.text()) || '状态已变化，请核对最新进度');
        if (action === 'exit') shutdown();
    } catch (error) {
        if (state.catalog) {
            $('coverage').hidden = false;
            $('coverage').textContent = error.message;
            return;
        }
        $('notice').hidden = false;
        $('notice').textContent = '操作未确认，请检查本机服务。';
    } finally { busy = false; if (connected) controls(); }
}
$('pause').onclick = () => send(state.status === 'running' ? 'pause' : 'resume');
$('stop').onclick = () => { $('confirm').returnValue = ''; $('confirm').showModal(); };
$('confirm').onclose = () => { if ($('confirm').returnValue === 'stop') send('stop'); };
function preview() {
    $('summaryTitle').textContent = '测试摘要';
    $('text').value = state.summary;
    if (!$('summary').open) $('summary').showModal();
}
async function copy() {
    try {
        await navigator.clipboard.writeText($('summary').open ? $('text').value : state.summary);
        $('feedback').textContent = '已复制测试摘要';
        $('summary').close();
    } catch {
        if (!$('summary').open) preview();
        $('text').select();
        $('summaryTitle').textContent = '请按 Ctrl+C 或 ⌘C 复制';
    }
}
$('copy').onclick = $('copyAgain').onclick = copy;
$('preview').onclick = preview;
const picker = createPicker();
for (const button of document.querySelectorAll('.exit')) button.onclick = () => send('exit');
$('another').onclick = $('refreshPlan').onclick = () => send('choose');
const events = new EventSource('events');
function shutdown() {
    events.close();
    connected = false;
    controls();
    $('another').hidden = true;
    for (const button of document.querySelectorAll('.exit')) button.hidden = true;
    $('connection').textContent = done() ? '结果已保留' : '服务已退出';
    $('connection').className = '';
    $('planner').hidden = true;
    $('disconnected').hidden = done();
    $('monitor').hidden = !done();
    if (!done()) document.title = '测试服务已退出';
}
events.addEventListener('shutdown', shutdown);
events.onmessage = event => {
    const { updates, ...next } = JSON.parse(event.data);
    if (updates) {
        next.items = state.items;
        for (const [index, row] of updates) Object.assign(next.items[index], row);
    }
    const changed = state?.round !== next.round;
    state = next;
    connected = true;
    $('planner').hidden = !state.catalog;
    $('monitor').hidden = !!state.catalog;
    if (changed) {
        selected = null;
        filter = 'all';
        lastDetail = '';
        rows.clear();
        $('tracks').dataset.key = '';
        $('search').value = $('tier').value = $('feedback').textContent = '';
        $('range').value = '180';
        $('rows').scrollTop = 0;
        $('summary').close();
        $('confirm').close();
        window.scrollTo(0, 0);
    }
    if (state.catalog) {
        if (changed) picker.load(state.catalog);
        controls();
        return;
    }
    if (done()) $('range').value = '0';
    render();
    if (done() && !state.round) events.close();
};
events.onerror = () => { connected = false; controls(); };
setInterval(() => { if (connected && !state.catalog && !done()) updateTime(); }, 500);
