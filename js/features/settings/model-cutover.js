import { createHttpBridge, preflightModelMigration } from '../model-api/index.js';
import { getEffectiveProtocol, getModelProviderIds, resolveProviderUrl } from '../execution/provider-request-utils.js';
import { diskStorage } from '../../services/storage-documents.js';
import { getLegacyThinkingCapability } from '../execution/thinking-config.js';
import { mediaProfile } from '../model-api/index.js';
import { providerConnection } from '../execution/provider-access.js';

const plans = new WeakMap();

const source = state => JSON.stringify([state.models, state.providers, state.modelMigration]);
const validTarget = url => {
    if (!url || !URL.canParse(url) || /[?#\\\s]/.test(url)) return false;
    const parsed = new URL(url);
    return ['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password;
};

function authMethod(protocol) {
    if (protocol === 'google' || protocol === 'google-generate-content') return 'google';
    return protocol.startsWith('ttapi') ? 'ttapi' : 'bearer';
}

function targetsFor(provider, models, listUrl, repairs) {
    const targets = [];
    const safe = { ...provider, modelAccess: { targets: [] }, apikey: '' };
    const issue = (code, modelId) => repairs.push({ code, providerId: provider.id, modelId });
    function add(operation, url, protocolId, deploymentId, endpointId) {
        if (!validTarget(url) || (provider.apikey && url.includes('/' + provider.apikey))) {
            issue('invalid_target');
            return;
        }
        const method = operation === 'protocol-test' ? 'none' : provider.authMethod ?? authMethod(protocolId);
        if (!deploymentId) {
            if (targets.some(t => t.url === url && t.operation === operation)) return;
            deploymentId = 'access/' + encodeURIComponent(provider.id);
            endpointId = operation + '/' + encodeURIComponent(url);
        }
        targets.push({ deploymentId, endpointId, protocolId, url, operation, authMethod: method });
    }
    const listProtocol = provider.type === 'google' ? 'google' : 'openai';
    const url = listUrl(safe, listProtocol);
    if (url) add('models', url, listProtocol);
    for (const model of models.filter(m => getModelProviderIds(m).includes(provider.id))) {
        if (model.taskType === 'chat' || model.modelApi) {
            const api = model.modelApi;
            const binding = api?.bindings?.[provider.id];
            const d = api?.catalog?.deployments.find(row => row.id === binding?.deploymentId);
            if (!d) { issue('missing_binding', model.id); continue; }
            for (const endpoint of api.catalog.endpoints.filter(e => d.endpointIds.includes(e.id))) {
                add('chat', endpoint.url, endpoint.protocolId, d.id, endpoint.id);
                add('protocol-test', endpoint.url, endpoint.protocolId);
            }
            continue;
        }
        try {
            const protocol = getEffectiveProtocol(model, safe);
            const resolve = options => resolveProviderUrl(safe, model, model.taskType, options);
            const create = resolve({ action: 'create' });
            add('create', create, protocol);
            const upload = mediaProfile(model, provider)?.upload;
            if (upload && protocol === 'google' && model.taskType === 'image') add('upload', upload.url, protocol);
            add('protocol-test', create, protocol);
            if (model.taskType === 'image') add('create', resolve({ action: 'create', inputs: { image: 'data:image/png;base64,AA==' } }), protocol);
            if (model.taskType === 'video' || protocol === 'newapi-image-async' || protocol === 'ark-3d') {
                for (const action of ['query', 'download']) {
                    const taskId = 'CAINFLOW_TASK_ID';
                    const target = resolve({ action, taskId, imageTaskId: taskId, videoId: taskId });
                    if (target?.includes(taskId)) add(action === 'query' ? 'poll' : 'download', target.replace(taskId, '{taskId}'), protocol);
                    else if (action === 'query') issue('unsupported_poll', model.id);
                }
            }
        } catch { issue('unsupported_media', model.id); }
    }
    return targets;
}

// Build the full configuration in memory. No credential, workflow, or history is part of the snapshot.
export function previewCutover(state, listUrl, providerId = '', restore = false) {
    if (state.modelMigration && state.modelMigration.schemaVersion !== 1) throw new Error('迁移版本过新，请升级应用');
    const providers = state.providers;
    const models = structuredClone(state.models);
    const backup = state.modelMigration?.backup;
    if (restore) {
        if (!backup || preflightModelMigration({ providers: [], models: [] }, { previous: backup }).status === 'paused') {
            throw new Error('迁移备份无效，已停止恢复');
        }
        for (const original of backup.catalog.models) {
            const deployment = backup.catalog.deployments.find(d => d.id === original.deploymentIds[0]);
            const endpoint = backup.catalog.endpoints.find(e => e.id === deployment.defaultEndpointId);
            const protocols = endpoint.encoding?.variant === 'ark'
                ? { 'openai-chat': 'ark-chat', 'openai-responses': 'ark-responses' }
                : { 'openai-chat': 'openai', 'openai-responses': 'responses', 'google-generate-content': 'google' };
            const protocol = protocols[endpoint.protocolId];
            if (!protocol) throw new Error('备份使用未知协议，已停止恢复');
            const existing = models.find(m => m.id === original.id);
            if (existing && (!existing.modelApi?.converted || existing.taskType !== 'chat')) continue;
            const providerIds = original.deploymentIds.map(id => backup.catalog.deployments.find(d => d.id === id).providerId);
            const record = { id: original.id, modelId: deployment.upstreamModelId, taskType: 'chat', protocol,
                providerIds, providerId: providerIds[0] };
            if (existing) Object.assign(existing, record);
            else models.push({ name: record.modelId, ...record });
        }
    }
    const legacy = models.filter(m => m.modelApi === undefined || m.modelApi?.converted);
    const report = preflightModelMigration({ providers, models: legacy }, { previous: state.modelMigration?.backup });
    if (report.status === 'paused') throw new Error('配置无法预检 · ' + report.code);
    const repairs = [...report.repairs];
    if (providerId) {
        for (const issue of state.modelMigration?.repairs ?? []) {
            if (issue.providerId && issue.providerId !== providerId && !repairs.some(r =>
                JSON.stringify(r) === JSON.stringify(issue))) repairs.push(issue);
        }
    }
    for (const model of models) {
        if (providerId && !getModelProviderIds(model).includes(providerId)) continue;
        if (model.taskType !== 'chat' || (model.modelApi && !model.modelApi.converted)) continue;
        const current = model.modelApi;
        const { catalog } = report;
        const ids = catalog.models.find(m => m.id === model.id)?.deploymentIds ?? [];
        const deployments = structuredClone(catalog.deployments.filter(d => ids.includes(d.id)));
        const endpoints = catalog.endpoints.filter(e => deployments.some(d => d.endpointIds.includes(e.id)));
        const bindings = Object.create(null);
        for (const d of deployments) {
            const old = current?.catalog?.deployments.find(entry => entry.id === d.id);
            const original = restore && backup.catalog.deployments.find(entry => entry.id === d.id);
            if (original) {
                d.capabilities = structuredClone(original.capabilities ?? {});
                d.overrides = structuredClone(original.overrides);
            } else if (old) Object.assign(d, { profileId: old.profileId, overrides: old.overrides });
            const provider = providers.find(p => p.id === d.providerId);
            const thinking = getLegacyThinkingCapability({ model: { ...model, modelApi: undefined }, provider });
            if (thinking.supported && ['openai', 'google-level'].includes(thinking.wire) && thinking.levels?.length) {
                d.capabilities['reasoning.effort'] = { status: 'supported', enum: thinking.levels };
            } else if (thinking.supported) {
                repairs.push({ code: 'review_thinking', modelId: model.id, providerId: d.providerId });
            }
            bindings[d.providerId] = { ...current?.bindings[d.providerId], deploymentId: d.id };
        }
        model.modelApi = { ...current, converted: true, protocol: model.protocol, bindings, catalog: { schemaVersion: 1,
            profiles: current?.catalog?.profiles ?? state.modelLibrary?.resources?.profiles ?? [],
            models: catalog.models.filter(m => m.id === model.id), protocols: catalog.protocols, deployments, endpoints } };
    }
    const batches = providers.filter(p => !providerId || p.id === providerId).map(p => ({
        providerId: p.id, targets: targetsFor(p, models, listUrl, repairs)
    }));
    const plan = { models, batches, repairs, snapshot: report.snapshot };
    plans.set(plan, { before: source(state), serialized: JSON.stringify(plan) });
    return plan;
}

export async function commitCutover(state, plan, bridge, save, replacement = '') {
    const before = source(state);
    const preview = plans.get(plan);
    if (preview?.before !== before || preview.serialized !== JSON.stringify(plan)) throw new Error('配置已变更，请重新预检');
    if (replacement && plan.batches.length !== 1) throw new Error('请逐个供应商重新授权');
    const previous = { models: state.models, providers: state.providers, modelMigration: state.modelMigration };
    const providers = structuredClone(state.providers);
    const { models, repairs } = structuredClone(plan);
    for (const batch of plan.batches) {
        const provider = providers.find(p => p.id === batch.providerId);
        const { result, error } = await bridge({ action: 'stageMigration', data: { ...batch,
            secret: replacement || provider.apikey || '', replace: !!replacement } });
        if (error?.code === 'reauthorization_required' && provider.modelAccess) {
            repairs.push({ providerId: provider.id, code: error.code });
            continue;
        }
        if (error || !Array.isArray(result) || result.length !== batch.targets.length) {
            throw new Error('凭据暂存失败，原配置已保留 · ' + (error?.code || 'invalid_response'));
        }
        const verified = [];
        for (const [index, target] of batch.targets.entries()) {
            const { version, error: problem } = result[index];
            if (!Number.isSafeInteger(version) || version <= 0) {
                repairs.push({ providerId: provider.id, endpointId: target.endpointId, code: problem || 'invalid_version' });
            } else verified.push({ ...target, version });
        }
        for (const model of models) {
            const binding = model.modelApi?.bindings?.[provider.id];
            if (!binding) continue;
            binding.authorization = { providerId: provider.id, deploymentId: binding.deploymentId,
                targets: verified.filter(t => t.operation === 'chat' && t.deploymentId === binding.deploymentId)
                    .map(t => ({ id: t.endpointId, protocolId: t.protocolId, url: t.url, version: t.version })) };
        }
        provider.modelAccess = { targets: verified.filter(t => t.operation !== 'chat'), connection: providerConnection(provider) };
        delete provider.apikey;
    }
    if (before !== source(state)) throw new Error('配置已变更，请重新预检');
    Object.assign(state, { models, providers, modelMigration: { schemaVersion: 1, repairs,
        backup: previous.modelMigration?.backup ?? plan.snapshot } });
    try {
        if (!await save()) throw new Error('会话保存失败');
    } catch (error) {
        Object.assign(state, previous);
        throw error;
    }
    plans.delete(plan);
    return repairs;
}

export function mountModelCutover({ documentRef: doc, state, saveState }, listUrl, refresh) {
    const panel = doc.getElementById('model-cutover');
    if (!panel) return;
    const el = key => doc.getElementById('cutover-' + key);
    let pending;
    function reset() {
        pending = null;
        el('apply').disabled = true;
        el('secret').value = '';
        el('secret').disabled = !el('provider').value;
        el('result').textContent = state.modelMigration ? '已初始化 · 待修复 ' +
            JSON.stringify(state.modelMigration.repairs) : '先预检，再确认本机授权。此操作不会访问供应商。';
    }
    panel.ontoggle = () => {
        el('provider').replaceChildren(new Option('全部供应商', ''), ...state.providers.map(p => new Option(p.name, p.id)));
        el('provider').disabled = !state.modelMigration;
        reset();
    };
    el('provider').onchange = reset;
    el('backup').hidden = !state.modelMigration?.backup;
    function preview(restore) {
        try {
            const plan = previewCutover(state, listUrl, restore ? '' : el('provider').value, restore);
            pending = plan;
            el('result').textContent = [restore ? '将恢复备份中的文本模型、绑定和覆盖，按当前地址重新预检。' : '请核对以下外发目标。',
                ...plan.batches.flatMap(b => [b.providerId,
                ...b.targets.map(t => [t.operation, t.authMethod, t.url].join(' · '))]),
                ...plan.repairs.map(r => JSON.stringify(r)), '将保存本机备份，迁移有效项并停用未授权目标。'].join('\n');
            el('apply').disabled = !plan.batches.length;
        } catch (error) { reset(); el('result').textContent = error.message; }
    }
    el('preview').onclick = () => preview(false);
    el('backup').onclick = () => {
        el('provider').value = '';
        reset();
        preview(true);
    };
    el('apply').onclick = async () => {
        el('apply').disabled = true;
        try {
            const repairs = await commitCutover(state, pending, createHttpBridge(), async () => {
                if (!saveState()) return false;
                await diskStorage.waitForKey('nodeflow_ai_state');
                return true;
            }, el('secret').value);
            refresh();
            el('backup').hidden = false;
            el('provider').disabled = false;
            el('result').textContent = repairs.length ? '已切换，待修复 · ' + JSON.stringify(repairs) : '已完成本机迁移与授权';
        } catch (error) { el('result').textContent = error.message; }
        finally { pending = null; el('secret').value = ''; }
    };
}
