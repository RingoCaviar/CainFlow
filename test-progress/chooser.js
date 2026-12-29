'use strict';

function createPicker() {
    let catalog, mode = 'daily', selected = new Set(), visible = [], custom = new Set();
    const stages = Object.entries(tiers).filter(([key]) => key !== 'checks');
    const hints = {
        daily: '根据当前 Git 改动选择相关文件。',
        full: '执行完整回归计划，生成本轮耗时报告。',
        custom: '勾选要复测的文件，可跨阶段和分组选择。'
    };
    for (const [key, title] of stages) $('stage').add(new Option(title, key));

    function update() {
        const checks = mode === 'custom' ? [...new Set([
            ...catalog.plans.custom.checks, ...catalog.entries.filter(e => selected.has(e.name)).flatMap(e => e.checks)
        ])] : catalog.plans[mode].checks;
        const total = selected.size + checks.length;
        const empty = mode === 'custom' && !selected.size;
        $('planTotal').textContent = selected.size + ' 个文件';
        $('start').disabled = empty || !connected || busy;
        $('start').querySelector('span').textContent = empty ? '请选择文件' : '开始测试 · ' + total + ' 项';
        $('planHint').textContent = empty ? '勾选后将一并执行基础检查。'
            : !selected.size ? '没有匹配的测试文件，本轮只运行基础检查。'
            : '已选 ' + selected.size + ' 个文件，另有 ' + checks.length + ' 项基础检查。';
        $('breakdown').replaceChildren();
        for (const [key, title] of stages) {
            const row = el('div');
            const count = catalog.entries.filter(entry => entry.tier === key && selected.has(entry.name)).length;
            const track = el('div', undefined, 'meter');
            const bar = el('span');
            bar.style.width = (100 * count / (selected.size || 1)) + '%';
            track.append(bar);
            row.append(el('span', title), track, el('strong', count));
            $('breakdown').append(row);
        }
        $('checksTitle').textContent = '基础检查 · ' + checks.length + ' 项';
        $('checksList').replaceChildren(...checks.map(name => el('p', label({ name }))));
        $('modeHint').textContent = hints[mode];
        for (const button of $('modes').children) button.setAttribute('aria-pressed', String(button.dataset.mode === mode));
        const amount = visible.filter(entry => selected.has(entry.name)).length;
        $('allVisible').checked = amount > 0 && amount === visible.length;
        $('allVisible').indeterminate = amount > 0 && amount !== visible.length;
        $('allVisible').disabled = !visible.length;
        $('clearChoice').disabled = !selected.size;
    }

    function edit(names, value) {
        mode = 'custom';
        for (const name of names) value ? selected.add(name) : selected.delete(name);
        custom = new Set(selected);
        $('coverage').hidden = true;
        if ($('onlyPicked').checked || names.length !== 1) list();
        else {
            for (const input of $('files').querySelectorAll('input')) input.checked = selected.has(input.value);
            update();
        }
    }

    function list() {
        const query = $('query').value.toLowerCase().trim().split(/\s+/);
        visible = catalog.entries.filter(entry => {
            if ($('onlyPicked').checked && !selected.has(entry.name)) return false;
            if ($('stage').value && entry.tier !== $('stage').value) return false;
            if ($('group').value && !entry.groups.includes($('group').value)) return false;
            const text = [entry.name, tiers[entry.tier], ...entry.groups].join(' ').toLowerCase();
            return query.every(word => text.includes(word));
        });
        $('matches').textContent = ' (' + visible.length + ')';
        const rows = document.createDocumentFragment();
        for (const entry of visible) {
            const row = el('label');
            const input = el('input');
            input.type = 'checkbox';
            input.value = entry.name;
            input.checked = selected.has(entry.name);
            input.onchange = () => edit([entry.name], input.checked);
            const file = el('div');
            file.append(el('code', label(entry)), el('small', entry.groups.join(' · ')));
            if (entry.reason) file.append(el('small', '全量未收录 · ' + entry.reason));
            row.title = entry.name;
            row.append(input, file, el('small', tiers[entry.tier]));
            if (catalog.failed.includes(entry.name)) file.append(el('small', '上轮失败', 'failed'));
            rows.append(row);
        }
        if (!visible.length) rows.append(el('p', '没有符合条件的文件，请调整筛选。', 'empty'));
        $('files').replaceChildren(rows);
        update();
    }

    function switchTo(key) {
        mode = key;
        selected = new Set(mode === 'custom' ? custom : catalog.plans[mode].files);
        $('onlyPicked').checked = false;
        $('query').value = $('stage').value = $('group').value = '';
        const missing = catalog.plans[mode].uncovered;
        $('coverage').hidden = !missing.length;
        $('coverage').textContent = '未关联测试的改动 · ' + missing.join('、');
        catalog.entries.sort((a, b) => Number(selected.has(b.name)) - Number(selected.has(a.name)) ||
            a.name.localeCompare(b.name));
        $('files').scrollTop = 0;
        list();
    }

    for (const button of $('modes').children) button.onclick = () => switchTo(button.dataset.mode);
    $('query').oninput = $('stage').onchange = $('group').onchange = $('onlyPicked').onchange = () => {
        $('files').scrollTop = 0;
        list();
    };
    $('allVisible').onchange = () => edit(visible.map(entry => entry.name), $('allVisible').checked);
    $('clearChoice').onclick = () => {
        $('onlyPicked').checked = false;
        edit([...selected], false);
    };
    $('lastFailed').onclick = () => {
        custom = new Set(catalog.failed);
        switchTo('custom');
        $('onlyPicked').checked = true;
        list();
    };
    $('start').onclick = () => send('start', { mode, files: mode === 'custom' ? [...selected] : undefined });
    return {
        load(data) {
            catalog = data;
            document.title = '选择测试 · CainFlow';
            $('revision').textContent = data.revision;
            const groups = [...new Set(data.entries.flatMap(entry => entry.groups))].sort();
            $('group').replaceChildren(new Option('全部分组', ''), ...groups.map(key => new Option(key, key)));
            custom = new Set(data.entries.filter(e => custom.has(e.name)).map(e => e.name));
            $('lastFailed').hidden = !data.failed.length;
            $('lastFailed').textContent = '选择上轮失败项 (' + data.failed.length + ')';
            switchTo(mode);
        }, update
    };
}
