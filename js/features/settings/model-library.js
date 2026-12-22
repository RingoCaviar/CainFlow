import { createModelRegistry, emptyLibrary, flattenProfile, libraryPackage, previewLibrary, repairLibrarySubset, templateCatalog } from '../model-api/index.js';
import { diskStorage } from '../../services/storage-documents.js';

const pretty = value => JSON.stringify(value, null, 2);
const generic = 'builtin/generic-chat';
const resourcesOf = state => state.modelLibrary?.resources ?? emptyLibrary();

function deployments(models) {
    return models.flatMap(model => (model.modelApi?.catalog?.deployments ?? [])
        .filter(d => model.modelApi.bindings?.[d.providerId]?.deploymentId === d.id)
        .map(d => ({ model, d })));
}

function capture(state) {
    return { resources: resourcesOf(state), settings: deployments(state.models).map(({ model, d }) =>
        ({ modelId: model.id, id: d.id, profileId: d.profileId, overrides: d.overrides })) };
}

export function projectLibrary(models, resources, settings) {
    const affected = [];
    const projected = models.map(model => {
        if (!model.modelApi?.catalog) return model;
        const catalog = structuredClone(model.modelApi.catalog);
        const profiles = new Map((catalog.profiles ?? []).filter(p => !model.modelApi.libraryIds?.includes(p.id)).map(p => [p.id, p]));
        for (const p of resources.profiles) profiles.set(p.id, p);
        for (const d of catalog.deployments) {
            const saved = settings.find(s => s.modelId === model.id && s.id === d.id);
            if (!saved) continue;
            d.profileId = saved.profileId;
            d.overrides = saved.overrides;
            const chain = [];
            let profile = profiles.get(d.profileId);
            while (profile && !chain.includes(profile)) {
                chain.push(profile);
                profile = profiles.get(profile.parent);
            }
            const prior = model.modelApi.catalog;
            if (chain.some(p => !prior.profiles?.some(old => pretty(old) === pretty(p))) ||
                pretty(d) !== pretty(prior.deployments.find(old => old.id === d.id))) affected.push(d.id);
        }
        catalog.profiles = [...profiles.values()];
        const registry = createModelRegistry(catalog);
        for (const d of catalog.deployments) if (affected.includes(d.id)) registry.getCapabilities(d.id);
        return { ...model, modelApi: { ...model.modelApi, catalog, libraryIds: resources.profiles.map(p => p.id) } };
    });
    return { models: projected, affected };
}

export async function applyLibrary(state, next, save, undo = false) {
    const previous = { models: state.models, modelLibrary: state.modelLibrary };
    const projected = projectLibrary(state.models, next.resources, next.settings);
    state.modelLibrary = { resources: next.resources, previous: undo ? undefined : capture(state) };
    state.models = projected.models;
    try {
        if (!await save()) throw new Error('无法保存能力库');
    } catch (error) {
        Object.assign(state, previous);
        throw error;
    }
}

async function instantiate(state, template, save) {
    const providerId = 'prov_' + crypto.randomUUID(), id = 'mod_' + crypto.randomUUID();
    const catalog = templateCatalog(resourcesOf(state), template, providerId, id);
    const deploymentId = catalog.deployments[0].id;
    createModelRegistry(catalog).getCapabilities(deploymentId);
    const provider = { id: providerId, endpoint: template.url, name: template.id, autoComplete: false,
        type: 'openai', modelAccess: { targets: [] }, authMethod: template.authMethod };
    const model = { id, providerIds: [providerId], providerId, taskType: 'chat', name: template.id,
        protocol: 'openai', modelId: template.upstreamModelId,
        modelApi: { catalog, bindings: { [providerId]: { deploymentId } } } };
    state.providers.push(provider);
    state.models.push(model);
    try {
        if (!await save()) throw new Error('无法保存模板部署');
    } catch (error) {
        state.providers.pop();
        state.models.pop();
        throw error;
    }
}

export function mountModelLibrary({ documentRef: doc, state, saveState }, refresh) {
    const panel = doc.getElementById('model-library');
    if (!panel) return;
    const el = name => doc.getElementById('library-' + name);
    const json = el('json'), item = el('item'), report = el('report');
    async function persist() {
        if (!saveState()) return false;
        await diskStorage.waitForKey('nodeflow_ai_state');
        return true;
    }
    let selected, choices = {}, pending, rows, fullDraft;
    const parameters = ['temperature', 'maxOutputTokens'];
    function invalidate() {
        pending = null;
        el('subset').hidden = true;
        el('apply').disabled = true;
        report.textContent = '请先预检。未打开的工作流和历史记录未检查。';
    }
    function guard(fn) {
        return async () => {
            try { await fn(); }
            catch (error) {
                invalidate();
                el('undo').disabled = !state.modelLibrary?.previous;
                report.textContent = '请修复草稿后重试 · ' + error.message;
            }
        };
    }
    function syncFields() {
        invalidate();
        const data = JSON.parse(json.value);
        const profile = data.resources?.profiles?.[0];
        const single = data.resources?.profiles?.length === 1 && !data.resources.templates?.length;
        const edit = selected?.d;
        el('params').hidden = el('fields').hidden = !edit && !single;
        el('profile').value = (edit ? data.profileId : profile?.id) ?? '';
        const rules = edit ? data.overrides : profile?.capabilities;
        el('stream').value = rules?.stream?.status ?? '';
        for (const name of parameters) el(name).value = Number.isFinite(rules?.[name]?.default) ? rules[name].default : '';
    }
    function load() {
        selected = rows[item.selectedIndex];
        el('restore').hidden = true;
        fullDraft = null;
        el('copy').disabled = !selected?.profile;
        choices = {};
        el('conflicts').replaceChildren();
        el('sources').textContent = '';
        el('apply').textContent = selected?.template ? '创建未授权部署' : '确认应用';
        json.readOnly = !!selected?.template;
        if (selected?.d) {
            const { model, d } = selected;
            json.value = pretty({ profileId: d.profileId, overrides: d.overrides ?? {} });
            syncFields();
            const registry = createModelRegistry(model.modelApi.catalog);
            el('sources').textContent = pretty(registry.getCapabilities(d.id).candidates.map(c =>
                ({ endpoint: c.endpoint.id, capabilities: c.capabilities, sources: c.sources })));
        } else if (selected?.template) {
            json.value = pretty(selected.template);
            el('params').hidden = el('fields').hidden = true;
            invalidate();
        } else {
            const profile = selected?.profile ?? { id: 'user/my-chat', revision: 1, parent: generic, capabilities: {} };
            json.value = pretty(libraryPackage({ ...emptyLibrary(), profiles: [profile] }));
            syncFields();
        }
    }
    function render() {
        const resources = resourcesOf(state);
        el('ids').replaceChildren(...[generic, ...resources.profiles.map(p => p.id)].map(id => new Option(id, id)));
        rows = [...deployments(state.models), ...resources.profiles.map(profile => ({ profile })),
            ...resources.templates.map(template => ({ template })), {}];
        item.replaceChildren(...rows.map(({ model, d, profile, template }, index) =>
            new Option(d ? '部署 · ' + model.name + ' / ' + d.providerId : profile ? '共享 · ' + profile.id :
                template ? '供应商模板 · ' + template.id : '新建共享配置', index)));
        el('undo').disabled = !state.modelLibrary?.previous;
        load();
    }
    panel.addEventListener('toggle', guard(() => { if (panel.open) render(); }));
    item.onchange = guard(load);
    el('copy').onclick = guard(() => {
        const pkg = flattenProfile(resourcesOf(state), selected.profile.id, 'user/copy-' + crypto.randomUUID());
        item.selectedIndex = rows.length - 1;
        load();
        json.value = pretty(pkg);
        syncFields();
    });
    el('new').onclick = guard(() => { item.selectedIndex = rows.length - 1; load(); });
    el('template').onclick = guard(() => {
        item.selectedIndex = rows.length - 1;
        load();
        json.value = pretty(libraryPackage({
            profiles: [],
            protocols: [{ id: 'user/chat', revision: 1, adapter: 'openai-chat',
                encodes: ['chat', 'instructions', 'temperature', 'maxOutputTokens', 'stream'] }],
            templates: [{ id: 'user/relay', revision: 1, protocolId: 'user/chat', authMethod: 'bearer',
                profileId: generic, url: 'https://relay.invalid/v1/chat/completions', upstreamModelId: 'model-id' }]
        }));
        json.closest('details').open = true;
        syncFields();
    });
    json.oninput = () => { invalidate(); choices = {}; el('conflicts').replaceChildren(); };
    json.onchange = guard(syncFields);
    el('overrides').onchange = invalidate;
    for (const field of ['profile', 'stream', ...parameters]) el(field).onchange = guard(() => {
        invalidate();
        const data = JSON.parse(json.value);
        const target = selected?.d ? data : data.resources.profiles[0];
        target[selected?.d ? 'profileId' : 'id'] = el('profile').value.trim();
        const rules = target[selected?.d ? 'overrides' : 'capabilities'] ??= {};
        if (field === 'stream') {
            const status = el('stream').value;
            if (status) rules.stream = { status };
            else delete rules.stream;
        } else if (parameters.includes(field)) {
            const input = el(field);
            if (!input.validity.valid) throw new Error('请输入有效数字');
            const rule = rules[field] ??= {};
            if (input.value === '') {
                delete rule.default;
                if (!Object.keys(rule).length) delete rules[field];
            } else {
                delete rule.clear;
                rule.status ??= 'supported';
                rule.default = input.valueAsNumber;
            }
        }
        json.value = pretty(data);
    });
    el('import').onclick = () => el('file').click();
    el('file').onchange = guard(async () => {
        const file = el('file').files[0];
        if (!file) return;
        el('file').value = '';
        item.selectedIndex = rows.length - 1;
        load();
        json.value = await file.text();
        json.closest('details').open = true;
        syncFields();
    });
    el('export').onclick = guard(() => {
        const value = JSON.parse(json.value);
        const future = value.schemaVersion > 1;
        const data = future ? json.value : pretty(libraryPackage(resourcesOf(state), { includeOverrides: el('overrides').checked }));
        const link = doc.createElement('a');
        link.href = URL.createObjectURL(new Blob([data], { type: 'application/json' }));
        link.download = 'model-library.json';
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    });
    el('subset').onclick = guard(() => {
        const pkg = repairLibrarySubset(resourcesOf(state), json.value, { choices, includeOverrides: el('overrides').checked });
        fullDraft ??= json.value;
        el('restore').hidden = false;
        json.value = pretty(pkg);
        syncFields();
        el('preview').click();
    });
    el('restore').onclick = guard(() => {
        json.value = fullDraft;
        el('restore').hidden = true;
        syncFields();
        el('preview').click();
    });
    el('preview').onclick = guard(() => {
        invalidate();
        const next = structuredClone(capture(state));
        const lines = [];
        if (selected?.template) {
            lines.push('将新建供应商与模型，请另行授权', selected.template.url);
        } else if (selected?.d) {
            const edit = JSON.parse(json.value);
            const setting = next.settings.find(s => s.id === selected.d.id && s.modelId === selected.model.id);
            Object.assign(setting, { profileId: edit.profileId, overrides: edit.overrides });
        } else {
            const plan = previewLibrary(next.resources, json.value, { choices, includeOverrides: el('overrides').checked });
            if (plan.readOnly) { report.textContent = '格式过新，仅可导出原始文件或升级应用。'; return; }
            el('conflicts').replaceChildren(...plan.conflicts.map(id => {
                const label = doc.createElement('label'), select = doc.createElement('select');
                label.textContent = '同 ID · ' + id;
                for (const [key, title] of Object.entries({ keep: '保留本地', merge: '合并覆盖', replace: '替换', copy: '另存' })) {
                    select.add(new Option(title, key));
                }
                select.value = choices[id] ?? 'keep';
                select.onchange = () => { choices[id] = select.value; invalidate(); };
                label.append(select);
                return label;
            }));
            lines.push('变更 · ' + (plan.changes.join('、') || '无'), ...plan.targets, ...plan.warnings.map(pretty), ...plan.errors.map(pretty));
            el('subset').hidden = plan.ready;
            if (!plan.ready || !plan.changes.length) { report.textContent = lines.join('\n'); return; }
            next.resources = plan.resources;
        }
        const { affected } = projectLibrary(state.models, next.resources, next.settings);
        const nodes = [...state.nodes.values()].filter(n => Object.keys(n.data?.modelDrafts ?? {}).some(id => affected.includes(id)));
        lines.push('受影响部署 · ' + (affected.join('、') || '无'), '当前画布涉及草稿 ' + nodes.length + ' 个，其他工作流未检查。');
        report.textContent = lines.join('\n');
        pending = { next, original: pretty(capture(state)) };
        el('apply').disabled = false;
    });
    el('apply').onclick = guard(async () => {
        if (pending?.original !== pretty(capture(state))) throw new Error('配置已变更，请重新预检');
        el('apply').disabled = true;
        el('undo').disabled = true;
        if (selected?.template) await instantiate(state, selected.template, persist);
        else await applyLibrary(state, pending.next, persist);
        refresh();
        render();
        report.textContent = '已应用';
    });
    el('undo').onclick = guard(async () => {
        el('undo').disabled = true;
        await applyLibrary(state, state.modelLibrary.previous, persist, true);
        refresh();
        render();
        report.textContent = '已撤销';
    });
}
