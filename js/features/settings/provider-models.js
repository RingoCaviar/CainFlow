import { protocolCatalog, recommendProtocol } from '../model-api/index.js';
import { canUseProviderModel } from '../execution/model-runtime.js';
import { createOrderHandle } from './settings-card-order.js';

const tasks = { chat: '对话', image: '生图', video: '视频' };
const formats = { 'openai-chat': 'openai', 'openai-responses': 'responses', 'google-generate-content': 'google' };

export function protocolControl(root, task) {
    const field = `[data-task="${CSS.escape(task)}"]`;
    return root.querySelector('select' + field) || root.querySelector('input' + field);
}

export function providerModels(rows, providerId) {
    const groups = new Map();
    for (const row of rows) {
        if (!row.providerModelId || !providerId || row.providerId !== providerId) continue;
        const id = row.providerModelId;
        if (!groups.has(id)) groups.set(id, { id, modelId: row.modelId, name: row.name, rows: [] });
        groups.get(id).rows.push(row);
    }
    return [...groups.values()];
}

function capability(providerId, group, taskType, protocolId = '') {
    const def = protocolCatalog.get(protocolId);
    const existing = group.rows.find(row => row.taskType === taskType);
    return { ...existing, id: existing?.id || group.id + '-' + taskType, name: group.name, modelId: group.modelId,
        lastSuccess: existing?.protocolId === protocolId ? existing?.lastSuccess : undefined,
        imports: existing?.imports,
        providerModelId: group.id, providerId, providerIds: [providerId], taskType, protocolId,
        protocol: formats[def?.adapter] || def?.adapter || '' };
}

export function addProviderModels(rows, providerId, selected) {
    if (!providerId?.trim()) return rows;
    const groups = providerModels(rows, providerId);
    const next = [...rows];
    for (const { id, name, capabilities } of selected) {
        if (!id || groups.some(group => group.modelId === id)) continue;
        const group = { id: crypto.randomUUID(), name: name || id, modelId: id, rows: [] };
        groups.push(group);
        if (Array.isArray(capabilities) && capabilities.length) {
            for (const row of capabilities) next.push(capability(providerId, group, row.taskType, row.protocolId));
            continue;
        }
        const def = recommendProtocol(id);
        next.push(capability(providerId, group, def?.task || 'pending', def?.id));
    }
    return next;
}

export function modelUsage(group) {
    return group.rows.map(row => tasks[row.taskType] || '待补充用途').join('、');
}

function groupStatus(group, provider) {
    const connection = provider?.connectionVersion;
    return group.rows.map(row => {
        const label = tasks[row.taskType] || '';
        if (protocolCatalog.get(row.protocolId)?.task !== row.taskType) return label + ' · 待补充协议';
        if (!canUseProviderModel(row, provider)) return label + ' · 待补充连接或密钥';
        const success = row.lastSuccess;
        return label + (success && success.connection === connection && success.protocolId === row.protocolId &&
            success.version === protocolCatalog.get(row.protocolId).version ?
            ' · 调用成功 ' + new Date(success.time).toLocaleString() : ' · 可选用 · 尚未调用');
    }).join('\n');
}

export function updateProviderStatus(list, rows, provider) {
    const groups = new Map(providerModels(rows, provider.id).map(group => [group.id, group]));
    for (const card of list.querySelectorAll('.provider-model')) {
        const group = groups.get(card.dataset.modelId);
        if (group) card.querySelector('small').textContent = groupStatus(group, provider);
    }
}

export function renderProviderModels({ doc, list, rows, providerId, expanded, toggle, change, provider }) {
    list.replaceChildren();
    const groups = providerModels(rows, providerId);
    for (const group of groups) {
        const card = doc.createElement('section');
        card.className = 'model-config-card provider-model';
        card.dataset.modelId = group.id;
        card.dataset.orderId = group.id;
        const title = doc.createElement('button');
        title.className = 'card-header';
        title.setAttribute('aria-expanded', String(expanded === group.id));
        title.textContent = group.name;
        if (group.name !== group.modelId) {
            const id = doc.createElement('span');
            id.className = 'model-id';
            id.textContent = group.modelId;
            const separator = doc.createElement('span');
            separator.className = 'model-id-separator';
            separator.textContent = ' · ';
            title.append(separator, id);
        }
        title.onclick = () => toggle(group.id);
        const status = doc.createElement('small');
        status.textContent = groupStatus(group, provider);
        const summary = doc.createElement('div');
        summary.className = 'provider-model-summary';
        summary.append(title, status, createOrderHandle(doc, '模型「' + group.name + '」', groups.length < 2));
        card.append(summary);
        list.append(card);
        if (expanded !== group.id) continue;
        const name = doc.createElement('input');
        name.setAttribute('aria-label', '模型显示名');
        name.value = group.name;
        name.onchange = () => change(group, group.rows.map(row => ({ ...row, name: name.value.trim() || group.modelId })));
        const editor = doc.createElement('div');
        editor.className = 'provider-model-editor';
        const nameField = doc.createElement('label');
        nameField.append('模型显示名', name);
        editor.append(nameField);
        card.append(editor);
        appendCapabilities(doc, editor, group, providerId, change);
    }
}

function appendCapabilities(doc, editor, group, providerId, change) {
    const choices = doc.createElement('div');
    choices.className = 'provider-tasks';
    choices.setAttribute('role', 'group');
    choices.setAttribute('aria-label', '模型用途');
    editor.append(choices);
    for (const [task, label] of Object.entries(tasks)) {
        const row = group.rows.find(r => r.taskType === task);
        const checkbox = doc.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.setAttribute('role', 'switch');
        checkbox.dataset.task = task;
        checkbox.checked = !!row;
        const caption = doc.createElement('label');
        const control = doc.createElement('span');
        control.className = 'toggle-switch toggle-switch-compact';
        const slider = doc.createElement('span');
        slider.className = 'toggle-slider';
        control.append(checkbox, slider);
        caption.append(label, control);
        choices.append(caption);
        function update(enabled, protocol) {
            const others = group.rows.filter(r => r.taskType !== task && r.taskType !== 'pending');
            if (enabled) others.push(capability(providerId, group, task, protocol));
            if (!others.length) others.push(capability(providerId, group, 'pending'));
            change(group, others, task);
        }
        checkbox.onchange = () => update(checkbox.checked, '');
        if (row) {
            const line = doc.createElement('label');
            line.className = 'provider-capability';
            const select = doc.createElement('select');
            select.className = 'ui-select';
            select.dataset.task = task;
            select.onfocus = () => line.scrollIntoView({ block: 'nearest', inline: 'nearest' });
            select.setAttribute('aria-label', label + '协议');
            select.add(new Option('请选择协议', ''));
            for (const def of protocolCatalog.list(task)) select.add(new Option(def.name, def.id));
            if (row.protocolId && !protocolCatalog.get(row.protocolId)) {
                select.add(new Option('协议缺失 · ' + row.protocolId, row.protocolId));
            }
            select.value = row.protocolId || '';
            select.onchange = () => update(true, select.value);
            line.append(label + '协议', select);
            editor.append(line);
        }
    }
}

export function manualModelEditor(doc, providerId, add) {
    const card = doc.createElement('section');
    card.className = 'provider-model provider-manual';
    card.innerHTML = `<div class="provider-model-editor">
        <label>模型 ID<input id="manual-model-id" placeholder="供应商提供的模型 ID" autocomplete="off"></label>
        <label>模型显示名<input placeholder="默认使用模型 ID" autocomplete="off"></label>
        <div class="manual-capabilities"></div>
        <div class="provider-controls"><button class="btn btn-secondary btn-sm">取消</button>
            <button class="btn btn-accent btn-sm">添加模型</button></div>
    </div>`;
    const [input, name] = card.querySelectorAll('input');
    const [cancel, save] = card.querySelectorAll('button');
    const controls = card.querySelector('.manual-capabilities');
    const group = { id: crypto.randomUUID(), rows: [] };
    function renderTasks() {
        controls.replaceChildren();
        appendCapabilities(doc, controls, group, providerId, (_, rows, task) => {
            group.rows = rows;
            renderTasks();
            protocolControl(controls, task)?.focus({ preventScroll: true });
        });
    }
    renderTasks();
    async function submit() {
        if (save.disabled) return;
        const id = input.value.trim();
        if (!id) return input.focus();
        save.disabled = true;
        card.inert = true;
        controls.replaceChildren();
        try {
            await add({ id, name: name.value.trim(), capabilities: group.rows });
        } finally {
            save.disabled = false;
            card.inert = false;
            if (card.isConnected) renderTasks();
        }
    }
    cancel.onclick = () => card.remove();
    save.onclick = submit;
    for (const field of [input, name]) {
        field.onkeydown = event => {
            if (event.key === 'Enter' && !event.isComposing) {
                event.preventDefault();
                submit();
            }
        };
    }
    // Keep the old quick-add gesture without submitting while entering a field.
    input.onblur = event => {
        if (!card.contains(event.relatedTarget) && !card.matches(':active') && input.value.trim()) submit();
    };
    return card;
}
