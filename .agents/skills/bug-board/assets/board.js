'use strict';
const $ = selector => document.querySelector(selector);
const editor = $('#editor'), form = $('#issueForm'), handoff = $('#handoff');
const states = ['全部', '未处理', '处理中', '待复审', '需修改', '待补充', '已通过'];
const chosen = new Set();
let data, active = '全部', current, action, syncId = 0, toastTimer;
const number = item => 'BUG-' + String(item.id).padStart(3, '0');
const time = value => new Date(value).toLocaleString('zh-CN', {
    month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', hour12:false
});
const element = (tag, text, cls) => {
    const el = document.createElement(tag);
    if (text != null) el.textContent = text;
    if (cls) el.className = cls;
    return el;
};
function button(label, fn, cls) {
    const el = element('button', label, cls);
    el.type = 'button';
    el.onclick = fn;
    return el;
}
function toast(text) {
    const notice = $('#notice');
    notice.textContent = text;
    if (notice.showPopover) notice.showPopover();
    else notice.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
        if (notice.hidePopover) notice.hidePopover();
        else notice.hidden = true;
    }, 3000);
}
function badge(item) {
    const el = element('span', item.status, 'status');
    el.dataset.state = item.status;
    return el;
}
function filtered() {
    const query = $('#query').value.trim().toLowerCase();
    return data.items.filter(item => (active === '全部' || active === item.status)
        && [number(item), item.title, item.description, item.steps, item.expected, item.priority,
            ...item.history.map(event => event.note)].some(val => val.toLowerCase().includes(query)));
}
function selection() {
    const rows = filtered();
    const count = rows.filter(row => chosen.has(row.id)).length;
    const all = $('#all');
    all.checked = count > 0 && count === rows.length;
    all.indeterminate = count > 0 && count < rows.length;
    all.disabled = !rows.length;
    $('#count').textContent = chosen.size ? '已选 ' + chosen.size + ' 项' : '共 ' + rows.length + ' 项';
    $('#clear').hidden = $('#quickCopy').hidden = chosen.size === 0;
}
function card(item) {
    const article = element('article');
    const header = element('div', null, 'bar');
    const checkbox = element('input');
    checkbox.type = 'checkbox';
    checkbox.checked = chosen.has(item.id);
    checkbox.setAttribute('aria-label', '选择 ' + number(item));
    checkbox.onchange = () => {
        if (checkbox.checked) chosen.add(item.id);
        else chosen.delete(item.id);
        selection();
    };
    header.append(checkbox, element('span', number(item), 'number'), badge(item));
    if (item.images?.length) header.append(element('small', item.images.length + ' 张截图'));
    const foot = element('div', null, 'bar foot');
    const priority = element('span', item.priority);
    priority.dataset.priority = item.priority;
    const open = () => view(item);
    const detail = button(item.status === '待复审' ? '去复审 →' : '查看详情 →', open, 'text');
    detail.setAttribute('aria-label', detail.textContent + ' ' + number(item));
    foot.append(priority, element('span', time(item.updated)), detail);
    const last = item.history.at(-1);
    const summary = ['review','reject','ask'].includes(last.action) ? last.note : item.description || item.steps || item.expected;
    article.append(header, element('h3', item.title), element('p', summary || '暂无补充描述'), foot);
    article.onclick = event => {
        if (!event.target.closest('input,button') && !window.getSelection().toString()) open();
    };
    return article;
}
function render() {
    const rows = filtered();
    const empty = data.items.length === 0;
    $('#states').replaceChildren(...states.map(state => {
        const el = button('', () => { active = state; render(); });
        el.setAttribute('aria-pressed', state === active);
        el.dataset.state = state;
        if (state !== '全部') el.append(element('span', null, 'dot'));
        el.append(state, element('b', data.items.filter(i => state === '全部' || state === i.status).length));
        return el;
    }));
    $('#cards').replaceChildren(...rows.map(card));
    $('.selection').hidden = empty;
    $('.empty').hidden = rows.length > 0;
    $('#emptyTitle').textContent = empty ? '记录第一个问题' : '没有匹配的问题';
    $('#emptyText').textContent = empty ? '一张卡片记录一个问题，修复说明和复审意见会保存在一起。' : '换个关键词或查看其他状态。';
    $('.empty [data-new]').hidden = !empty;
    $('#reset').hidden = empty;
    $('#export').disabled = empty;
    selection();
}
async function sync() {
    const id = ++syncId;
    try {
        const response = await fetch('/api', {cache:'no-store'});
        if (!response.ok) throw new Error();
        const next = await response.json();
        if (id !== syncId) return;
        if (data && next.board !== data.board) throw new Error();
        $('#sync').textContent = '本地保存';
        $('#sync').className = '';
        if (data && next.items.length === data.items.length &&
            next.items.every((item, index) => item.version === data.items[index].version)) return;
        data = next;
        $('#project').textContent = data.project;
        document.title = data.project + ' · 问题反馈板';
        render();
        if (current && editor.open && action === 'view') {
            const latest = data.items.find(i => i.id === current.id);
            if (latest && latest.version !== current.version) {
                if (form.elements.note.value) $('.error').textContent = '卡片有更新，请先保存你的文字，关闭后重新查看。';
                else view(latest);
            }
        }
    } catch {
        if (id !== syncId) return;
        $('#sync').textContent = '连接中断 · 请重新运行 /bugs';
        $('#sync').className = 'off';
    }
}
let images = [];
const lightbox = $('#lightbox'), full = $('#lightbox img');
full.onclick = () => full.classList.toggle('zoom');
lightbox.onclose = () => full.removeAttribute('src');

function clearImages() {
    for (const image of images) if (image.file) URL.revokeObjectURL(image.url);
    images = [];
    $('#draftImages').replaceChildren();
}
function gallery(container, editable) {
    container.replaceChildren();
    if (editable) $('#imageCount').textContent = images.length + ' / 8';
    images.forEach((image, index) => {
        const tile = element('div', null, 'thumbnail');
        const img = element('img');
        img.src = image.url;
        img.alt = '截图 ' + (index + 1);
        const open = button(null, () => {
            full.classList.remove('zoom');
            full.src = image.url;
            lightbox.showModal();
        });
        open.append(img);
        tile.append(open);
        if (editable) {
            const remove = button('×', () => {
                if (busy) return;
                if (image.file) URL.revokeObjectURL(image.url);
                images.splice(index, 1);
                gallery(container, true);
            }, 'remove');
            remove.setAttribute('aria-label', '移除' + img.alt);
            tile.append(remove);
        }
        container.append(tile);
    });
}
function addImages(files) {
    if (!files.length || busy || !editor.open || action === 'view') return;
    if (images.length + files.length > 8) return toast('每个问题最多添加 8 张截图');
    if (files.some(f => !['image/png','image/jpeg','image/webp'].includes(f.type))) return toast('请选择 PNG、JPEG 或 WebP 图片');
    if (files.some(f => f.size > 8 * 1024 * 1024)) return toast('单张截图不能超过 8 MB');
    if ([...images.map(i => i.file), ...files].reduce((sum, f) => sum + (f?.size || 0), 0) > 24 * 1024 * 1024) {
        return toast('截图合计不能超过 24 MB');
    }
    for (const file of files) images.push({file, url:URL.createObjectURL(file)});
    gallery($('#draftImages'), true);
    $('#draftImages').lastElementChild.scrollIntoView({block:'nearest'});
}
editor.addEventListener('paste', event => {
    if (action === 'view' || lightbox.open) return;
    const files = Array.from(event.clipboardData?.files || []).filter(f => f.type.startsWith('image/'));
    if (!files.length) return;
    event.preventDefault();
    addImages(files);
});
$('#pickImages').onclick = () => $('#imageFiles').click();
$('#imageFiles').onchange = event => {
    addImages(Array.from(event.target.files));
    event.target.value = '';
};
editor.addEventListener('close', clearImages);
function encodeImage(image) {
    if (!image.file) return image.name;
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve({base64:reader.result.split(',')[1]});
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(image.file);
    });
}
function base(item, mode, title) {
    clearImages();
    images = (item?.images || []).map(name => ({name, url:'/images/' + name}));
    if (mode !== 'view') gallery($('#draftImages'), true);
    current = item;
    action = mode;
    form.reset();
    $('#editorTitle').textContent = title;
    $('#meta').hidden = $('#detail').hidden = mode !== 'view';
    $('#fields').hidden = mode === 'view';
    $('#workflow').hidden = true;
    for (const control of $('#fields').querySelectorAll('input,textarea,select')) {
        control.disabled = mode === 'view';
        if (item && mode === 'edit') control.value = item[control.name];
    }
    $('.error').textContent = '';
    $('#formButtons').replaceChildren();
    $('#editor .body').scrollTop = 0;
}
function edit(item = null) {
    if (!data) return toast('反馈板未连接，请重新运行 /bugs');
    base(item, item ? 'edit' : 'create', item ? '编辑 ' + number(item) : '新建问题');
    const save = element('button', item ? '保存修改' : '提交问题', 'primary');
    save.type = 'submit';
    $('#formButtons').append(button('取消', () => item ? view(item) : editor.close()), save);
    if (!editor.open) editor.showModal();
    form.elements.title.focus();
}
function view(item) {
    base(item, 'view', number(item) + ' · ' + item.priority);
    $('#badge').replaceChildren(badge(item));
    $('#edit').hidden = item.status === '已通过';
    $('#edit').onclick = () => edit(item);
    $('#copyOne').onclick = () => copy([item]);
    const detail = $('#detail');
    detail.replaceChildren(element('h2', item.title));
    for (const [label, val] of [['问题描述', item.description], ['复现步骤', item.steps], ['预期结果', item.expected]]) {
        if (val) detail.append(element('h3', label), element('p', val));
    }
    if (images.length) {
        const grid = element('div', null, 'gallery');
        gallery(grid, false);
        detail.append(element('h3', '问题截图'), grid);
    }
    detail.append(element('h3', '处理记录'));
    for (const event of [...item.history].reverse()) {
        const block = element('div', null, 'event');
        block.dataset.state = event.status;
        block.append(element('small', time(event.time) + ' · ' + event.actor + ' · ' + event.status));
        if (event.note) block.append(element('p', event.note));
        detail.append(block);
    }
    const add = (text, event, css) => $('#formButtons').append(button(text, () => save(event), css));
    $('#workflow').hidden = false;
    const note = (name, hint) => {
        $('#noteLabel span').textContent = name;
        form.elements.note.placeholder = hint;
    };
    if (item.status === '待复审') {
        note('复审意见', '未修好时请填写仍存在的问题，通过时可留空。');
        add('退回修改', 'reject');
        add('验收通过', 'pass', 'primary');
    } else if (item.status === '已通过' || item.status === '待补充') {
        const reopen = item.status === '已通过';
        note(reopen ? '重新打开' : '补充信息', reopen ? '请说明问题再次出现的情况' : '补充复现条件或说明');
        add(reopen ? '重新打开' : '提交补充', 'reject', 'primary');
    } else if (item.status === '处理中') {
        note('处理说明', '填写修复内容和验证方式，或说明缺少的信息。');
        add('需要补充', 'ask');
        add('提交复审', 'review', 'primary');
    } else {
        $('#workflow').hidden = true;
        add('开始处理', 'start', 'primary');
    }
    if (!editor.open) editor.showModal();
}
let busy = false;
async function save(type) {
    if (busy) return;
    const payload = {board:data.board, action:type};
    if (current) Object.assign(payload, {id:current.id, version:current.version});
    if (type === 'create' || type === 'edit') {
        for (const key of ['title','description','steps','expected','priority']) payload[key] = form.elements[key].value.trim();
        if (!payload.title) return form.elements.title.focus();
    } else {
        payload.note = form.elements.note.value.trim();
        if (!payload.note && type !== 'start' && type !== 'pass') {
            $('.error').textContent = '请填写说明后提交。';
            return form.elements.note.focus();
        }
    }
    busy = true;
    try {
        if (type === 'create' || type === 'edit') payload.images = await Promise.all(images.map(encodeImage));
        const response = await fetch('/api', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(payload)});
        const result = await response.json();
        if (!response.ok) {
            $('.error').textContent = result.error;
            $('.error').scrollIntoView({block:'nearest'});
            return;
        }
        current = null;
        editor.close();
        if (type === 'create') { active = '全部'; $('#query').value = ''; }
        await sync();
        toast(number(result) + ' 已保存 · ' + result.status);
    } catch {
        $('.error').textContent = '无法确认是否保存，请检查本地连接和清单后重试。';
    } finally { busy = false; }
}
function markdown(items) {
    const lines = ['# 问题反馈板 · ' + data.project, '', '项目标识 ' + data.board + ' · 共 ' + items.length + ' 项',
        '请使用 $bug-board 逐项处理未处理和需修改的问题，修复后回写验证步骤并交给我复审。其余状态供参考。'];
    for (const item of items) {
        lines.push('', '## ' + number(item) + ' · v' + item.version + ' · ' + item.title,
            '- 状态：' + item.status, '- 优先级：' + item.priority);
        for (const [name, text] of [['问题描述',item.description], ['复现步骤',item.steps], ['预期结果',item.expected]]) {
            if (text) lines.push('### ' + name, text);
        }
        if (item.images?.length) {
            lines.push('### 问题截图（项目本地）');
            for (const name of item.images) lines.push('- `.scratch/bug-board/local/images/' + name + '`');
        }
        const history = item.history.filter(e => !['create','edit'].includes(e.action));
        if (history.length) lines.push('### 处理与复审记录');
        for (const event of history) lines.push('- ' + event.actor + ' · ' + event.status + (event.note ? ' · ' + event.note : ''));
    }
    return lines.join('\n');
}
function scoped() {
    switch ($('#scope').value) {
        case 'todo': return data.items.filter(item => ['未处理','需修改'].includes(item.status));
        case 'visible': return filtered();
        case 'chosen': return data.items.filter(item => chosen.has(item.id));
        default: return data.items;
    }
}
function preview() {
    const items = scoped();
    $('#previewLabel').textContent = '内容预览 · ' + items.length + ' 项';
    $('#preview').value = items.length ? markdown(items) : '此范围没有问题，请切换导出范围。';
    $('#copyBtn').disabled = $('#downloadBtn').disabled = !items.length;
}
async function copy(items) {
    const output = items ? markdown(items) : $('#preview').value;
    try {
        await navigator.clipboard.writeText(output);
        toast('已复制，可粘贴到 Codex 对话中');
    } catch {
        if (editor.open) editor.close();
        if (!handoff.open) {
            const scope = $('#scope');
            scope.querySelector('[value=manual]')?.remove();
            scope.add(new Option('本次复制', 'manual'));
            scope.value = 'manual';
            $('#previewLabel').textContent = '内容预览 · ' + items.length + ' 项';
            $('#preview').value = output;
            $('#copyBtn').disabled = $('#downloadBtn').disabled = false;
            handoff.showModal();
        }
        $('#preview').focus();
        $('#preview').select();
        toast('请按 Ctrl+C 或 ⌘C 复制已选中的内容');
    }
}
$('#export').onclick = () => {
    $('#scope [value=manual]')?.remove();
    $('#scope').value = chosen.size ? 'chosen' : 'todo';
    if (!scoped().length) $('#scope').value = 'all';
    preview();
    handoff.showModal();
};
$('#scope').onchange = () => {
    $('#scope [value=manual]')?.remove();
    preview();
};
$('#copyBtn').onclick = () => copy();
$('#downloadBtn').onclick = () => {
    const anchor = element('a');
    anchor.href = URL.createObjectURL(new Blob([$('#preview').value], {type:'text/markdown;charset=utf-8'}));
    anchor.download = 'bug-board-' + new Date().toISOString().slice(0,10) + '.md';
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(anchor.href), 5000);
};
$('#quickCopy').onclick = () => copy(data.items.filter(item => chosen.has(item.id)));
$('#all').onchange = event => {
    for (const item of filtered()) {
        if (event.target.checked) chosen.add(item.id);
        else chosen.delete(item.id);
    }
    render();
};
$('#clear').onclick = () => { chosen.clear(); render(); };
$('#reset').onclick = () => { active = '全部'; $('#query').value = ''; render(); };
$('#query').oninput = () => { if (data) render(); };
document.querySelectorAll('[data-new]').forEach(el => el.onclick = () => edit());
document.querySelectorAll('[data-close]').forEach(el => el.onclick = () => el.closest('dialog').close());
form.onsubmit = event => { event.preventDefault(); if (action !== 'view') save(action); };
$('#export').disabled = true;
sync();
setInterval(() => { if (!document.hidden) sync(); }, 4000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) sync(); });
