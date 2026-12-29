import { checkProviderConnection, providerConnection } from './provider-access.js';
import {
    createModelRegistry, createModelClient, createHttpBridge, createModelTransport, createModelExecution, grantVersion,
    protocolCatalog
} from '../model-api/index.js';

const plans = new WeakMap();
const delivered = new EventTarget();
export function onModelDelivery(listener) {
    delivered.addEventListener('delivered', event => listener(event.detail));
}

export function modelDelivery(model, provider) {
    if (!model?.providerModelId) return;
    const version = protocolCatalog.get(model.protocolId)?.version;
    const success = { time: Date.now(), version, connection: provider.connectionVersion, protocolId: model.protocolId };
    return { id: model.id, providerId: provider.id, success };
}

export function recordModelDelivery(model, provider) {
    const detail = modelDelivery(model, provider);
    if (detail) delivered.dispatchEvent(new CustomEvent('delivered', { detail }));
}
const aliases = new Map(Object.entries({ top_p: 'topP', max_tokens: 'maxOutputTokens',
    max_completion_tokens: 'maxOutputTokens', max_output_tokens: 'maxOutputTokens',
    reasoning_effort: 'reasoning.effort', enable_thinking: 'reasoning.enabled' }));

export function resolveProviderSelection({ selection, providers = [], models = [] }, taskType) {
    const { providerId, providerModelId } = selection ?? {};
    const sites = providers.filter(site => site.id === providerId);
    const rows = models.filter(row => row.providerModelId === providerModelId &&
        row.providerId === providerId && row.taskType === taskType);
    if (!providerId || !providerModelId || selection.taskType !== taskType || sites.length !== 1 ||
        rows.length !== 1 || !rows[0].protocolId) throw new Error('供应商或模型选择失效，请重新选择。');
    return { provider: sites[0], model: rows[0] };
}

function snapshot(model, provider) {
    return JSON.stringify([provider.id, providerConnection(provider), provider.connectionVersion,
        model.providerModelId, model.providerId, model.taskType, model.modelId, model.protocolId,
        model.modelApi?.catalog, model.modelApi?.bindings?.[provider.id]]);
}

function binding(model, provider) {
    checkProviderConnection(provider);
    const config = model.modelApi;
    const selected = config?.bindings?.[provider?.id];
    if (!selected || !provider?.id) throw new Error('对话模型未绑定，请在「供应商与模型」中检查原站点和对话协议。');
    const registry = createModelRegistry(config.catalog);
    const deployment = registry.getDeployments(model.id).find(d => d.id === selected.deploymentId);
    if (config.converted && (deployment?.upstreamModelId !== model.modelId || config.protocol !== model.protocol)) {
        throw new Error('模型已变更，请更新部署。');
    }
    if (!deployment || deployment.providerId !== provider.id) throw new Error('模型部署与供应商不匹配。');
    if (!model.providerModelId || model.providerId !== provider.id || model.taskType !== 'chat' ||
        protocolCatalog.get(model.protocolId)?.task !== 'chat' ||
        (model.protocolVersion !== undefined && model.protocolVersion !== protocolCatalog.get(model.protocolId).version) ||
        deployment.upstreamModelId !== model.modelId || deployment.endpointIds.length !== 1 ||
        !config.catalog.endpoints.some(e => e.id === deployment.endpointIds[0] && e.protocolId === model.protocolId)) {
        throw new Error('供应商模型选择已变化，请在设置中检查对话协议。');
    }
    return { registry, selected, deployment };
}

function authorizedCandidates(model, provider) {
    const { registry, selected, deployment } = binding(model, provider);
    const { candidates } = registry.getCapabilities(deployment.id, selected.endpointId);
    return candidates.filter(({ endpoint }) => grantVersion(selected.authorization, deployment, endpoint));
}

export function canUseBoundModel(model, provider, feature = 'chat') {
    try {
        return authorizedCandidates(model, provider).some(({ capabilities }) =>
            capabilities.chat.status !== 'unsupported' && capabilities[feature]?.status !== 'unsupported');
    } catch { return false; }
}

export function canUseProviderModel(model, provider) {
    if (model.taskType === 'chat') return canUseBoundModel(model, provider);
    if (!model.providerModelId) return false;
    try {
        checkProviderConnection(provider);
        const def = protocolCatalog.media(model, provider, model.taskType);
        const targets = provider.modelAccess?.targets || [];
        const operations = [['create', 'create']];
        if (def.edit) operations.push(['edit', 'create']);
        if (def.poll) operations.push(['query', 'poll']);
        if (def.download) operations.push(['download', 'download']);
        return operations.every(([action, operation]) => {
            const url = protocolCatalog.mediaUrl(model, provider, model.taskType, action, 'CAINFLOW_TASK_ID')
                .replace('CAINFLOW_TASK_ID', '{taskId}');
            return targets.some(t => t.operation === operation && t.url === url && t.version > 0 &&
                t.protocolId === model.protocolId && t.authMethod === def.auth);
        });
    } catch { return false; }
}

export function boundThinking(model, provider) {
    try {
        const candidates = authorizedCandidates(model, provider);
        const levels = [...new Set(candidates.flatMap(({ capabilities: c }) =>
            c['reasoning.effort'].status === 'unsupported' ? [] : c['reasoning.effort'].enum ?? []))];
        const toggle = candidates.some(({ capabilities }) => capabilities['reasoning.enabled'].status === 'supported');
        return { supported: toggle || !!levels.length, levels, on: toggle && !levels.length, off: toggle,
            id: 'deployment', source: '模型能力配置', reason: toggle || levels.length ? '' : '当前部署未声明思考设置' };
    } catch {
        return { supported: false, reason: '请检查模型部署绑定。' };
    }
}

function thinkingValue(value) {
    if (!value || ['inherit', 'default'].includes(value.mode)) return;
    if (value.mode === 'level') return { effort: value.value };
    if (['on', 'off'].includes(value.mode)) return { enabled: value.mode === 'on' };
    throw new Error('当前部署无法表达所选思考参数，请调整设置。');
}

function mediaBlock({ type = 'image', url, fileId, data, mimeType, name }) {
    const inline = typeof url === 'string' && /^data:([^;,]+);base64,([\s\S]+)$/i.exec(url);
    const source = fileId ? { kind: 'file', fileId, mimeType } : data || inline
        ? { kind: 'inline', mimeType: mimeType || inline[1], data: data || inline[2] }
        : { kind: 'url', url, mimeType };
    return { type, source, id: name };
}

function intent(options, selected) {
    const { messages, media = [], attachments = [], searchEnabled, systemPrompt, model, thinking } = options;
    const index = messages.findLastIndex(m => m.role === 'user');
    const parts = [...media.map(mediaBlock), ...attachments.map(file =>
        mediaBlock({ ...file, url: file.fileUri ?? file.url, type: file.mimeType?.startsWith('image/') ? 'image' : 'file' }))];
    if (parts.length && index < 0) throw new Error('附件缺少用户消息。');
    return {
        deploymentId: selected.deploymentId, instructions: systemPrompt || undefined,
        messages: messages.map((m, i) => {
            if (i !== index || !parts.length) return { role: m.role, content: m.content };
            const text = Array.isArray(m.content) ? m.content : m.content?.trim() ? [{ type: 'text', text: m.content }] : [];
            return { role: 'user', content: [...text, ...parts] };
        }),
        reasoning: thinkingValue(thinking?.mode && thinking.mode !== 'inherit' ? thinking : model.thinking?.default),
        search: options.search ?? { mode: searchEnabled ? 'auto' : 'off', kind: 'web' },
        delivery: options.delivery ?? selected.delivery ?? 'auto', output: options.output, tools: options.tools
    };
}

export function planBoundChat(options) {
    const source = options.selection === undefined ? null : options;
    if (source) options = { ...options, ...resolveProviderSelection(source, 'chat') };
    const { model, provider, customParams = {} } = options;
    const { registry, selected } = binding(model, provider);
    const connected = Object.create(null);
    for (const [key, value] of Object.entries(customParams)) {
        const name = aliases.get(key) ?? key;
        if (Object.hasOwn(connected, name)) throw new Error('同一参数存在重复连线值。');
        connected[name] = value;
    }
    const request = structuredClone(intent(options, selected));
    const context = { authorization: selected.authorization, endpointId: selected.endpointId,
        defaults: selected.defaults, drafts: options.drafts, connected };
    const preview = createModelClient({ registry }).preview(request, context);
    if (!preview.body) {
        const fault = preview.diagnostics.find(d => d.severity === 'error');
        throw Object.assign(new Error('请求配置冲突，请检查 ' + fault.parameter + '（' + fault.code + '）'),
        { code: fault.code, diagnostics: preview.diagnostics, failureCategory: 'input', modelApiFailure: true });
    }
    const plan = { model: { id: model.id, name: model.name, modelId: model.modelId },
        provider: { id: provider.id, name: provider.name }, protocol: preview.selected.protocolId, method: preview.method,
        url: preview.url, requestBody: preview.body, searchEnabled: request.search.mode !== 'off' };
    plan.preview = { model: model.name || model.id, provider: provider.name || provider.id, protocol: plan.protocol,
        method: plan.method, url: plan.url, contentType: 'application/json', requestBody: preview.body,
        diagnostics: preview.diagnostics, sources: preview.selected.sources };
    plans.set(plan, { registry, request, context: structuredClone(context), model, provider, source,
        bindingSnapshot: snapshot(model, provider) });
    return plan;
}

export async function runBoundChat(plan, { fetchRef, transport, signal, onText, onChunk, onAttempts, execution, retries = 0 } = {}) {
    if (!plans.has(plan)) throw new Error('请求计划无效，请重新预览。');
    const stored = plans.get(plan);
    const { registry, request, context, source, bindingSnapshot } = stored;
    signal?.throwIfAborted();
    const { model, provider } = source ? resolveProviderSelection(source, 'chat') : stored;
    checkProviderConnection(provider);
    if (model.id !== plan.model.id || bindingSnapshot !== snapshot(model, provider)) {
        throw new Error('模型绑定已变化，请重新执行。');
    }
    const client = createModelClient({ registry, transport: transport ?? createModelTransport(createHttpBridge(fetchRef)) });
    const policy = execution ?? createModelExecution({ executionId: crypto.randomUUID(), signal,
        retries: 0 });
    let result, text = '', published = 0, lastUpdate = -Infinity;
    function publish() {
        if (published === text.length) return;
        lastUpdate = performance.now();
        onChunk?.(text.slice(published));
        onText?.(text);
        published = text.length;
    }
    try {
        for await (const event of client.stream(request, context, { signal, execution: policy })) {
            signal?.throwIfAborted();
            if (event.type === 'text.delta' && event.candidateIndex === 0) {
                text += event.delta;
                if (performance.now() - lastUpdate >= 1000 / 30) publish();
            }
            if (event.result) result = event.result;
        }
    } finally {
        if (onAttempts) onAttempts(policy.report().attempts.map(({ start, end, code }) => ({
            startedAt: start, finishedAt: end, code
        })));
    }
    signal?.throwIfAborted();
    publish();
    signal?.throwIfAborted();
    if (result?.status !== 'completed' || result.finishReason !== 'stop' || result.refusal || !result.text?.trim()) {
        const code = result?.error?.code || (result?.finishReason === 'stop' ? 'empty_response' : result?.finishReason) || 'empty_response';
        const status = result?.httpStatus >= 400 ? 'HTTP ' + result.httpStatus : code;
        const reason = transport?.direct ? {
            web_authorization: '网页授权已失效，请在供应商设置中重新输入密钥。未提交请求。',
            web_auth_method: '网页直连不支持此认证方式。未提交请求。',
            web_connect: '网页直连失败，请检查跨源预检、网络或重定向限制。提交状态未知，请先核实是否计费。',
            first_text_timeout: '等待首字超时，提交状态未知。请先核实是否计费，未自动重试。',
            total_timeout: '文本请求超时，请核实供应商执行结果。未自动重试。',
            disconnected: '文本连接中断，请核实供应商执行结果。未自动重试。',
            missing_terminal: '文本流中断，缺少完成标记。请核实供应商执行结果，未自动重试。'
        }[code] : undefined;
        throw Object.assign(new Error(reason || '模型回复未通过验收（' + status + '）' + (result?.rejection || '')), { code, status: result?.httpStatus,
            modelApiFailure: true, failureCategory: 'provider_request_failed',
            ...(result?.rejection ? { rejection: result.rejection } : {}) });
    }
    const searchNotice = plan.searchEnabled && result.searchEvidence.status !== 'verified'
        ? '本次回复没有可核验的联网搜索记录。' : '';
    if (snapshot(model, provider) === bindingSnapshot) recordModelDelivery(model, provider);
    return { text: result.text, result, usage: result.usage.reported, searchNotice };
}
