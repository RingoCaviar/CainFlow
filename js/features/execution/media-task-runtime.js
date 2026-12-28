import { submitTask, createMediaPoller, stopMediaTask, webProviderSession, mediaProfile, protocolCatalog } from '../model-api/index.js';
import { getEffectiveProtocol, resolveProviderUrl, getResolvedProviderForModel } from './provider-request-utils.js';
import { getProtocolSnapshot } from './protocols/index.js';
import { checkProviderConnection } from './provider-access.js';

const poller = createMediaPoller();
const sessions = new WeakMap();
const acquired = new Map();

function identity(model, provider) {
    checkProviderConnection(provider);
    const protocol = getEffectiveProtocol(model, provider);
    const revision = getProtocolSnapshot(protocol)?.executionSnapshot;
    const kind = model.taskType === 'image' || protocol === 'newapi-image-async' ? 'image' : 'video';
    // Several protocols can share a gateway grant. Match the actual path used by the transport.
    const taskId = 'CAINFLOW_TASK_ID';
    // Web grants are renewed after every reload. Persist the exact route, not the ephemeral authorization version.
    const web = webProviderSession.active(provider);
    const grants = provider.modelAccess?.targets?.filter(target => {
        if (model.providerModelId && target.protocolId !== model.protocolId) return false;
        if (!['poll', 'download'].includes(target.operation)) return false;
        const action = target.operation === 'poll' ? 'query' : 'download';
        const url = resolveProviderUrl(provider, model, kind, { action, taskId, videoId: taskId, imageTaskId: taskId });
        return url?.replace(taskId, '{taskId}') === target.url;
    }).map(({ endpointId, deploymentId, operation, version, url, authMethod }) => web
        ? { endpointId, deploymentId, operation, url, authMethod }
        : { endpointId, deploymentId, operation, version })
        .sort((a, b) => a.endpointId.localeCompare(b.endpointId));
    const query = grants?.find(t => t.operation === 'poll');
    const endpoint = String(provider.endpoint || '').split(/[?#]/)[0].replace(/\/\/[^/]*@/, '//');
    return { modelId: model.id, providerId: provider.id, protocol, kind,
        deploymentId: query?.deploymentId || JSON.stringify([provider.id, model.id]),
        endpointId: query?.endpointId || protocol + '/poll', upstreamModelId: model.modelId || model.id,
        revision: model.providerModelId ? JSON.stringify([model.providerModelId, model.protocolId,
            protocolCatalog.media(model, provider, kind).version, web ? 'web-session' : provider.connectionVersion]) : revision?.configDigest ?? '1',
        binding: { ...(web && { pageGrant: true }), endpoint, autoComplete: provider.autoComplete !== false, grants } };
}

export function rememberMediaTask(node, taskId, model, provider, index = 0, executionId, delivery) {
    node.data ||= {};
    const previous = node.data.mediaTaskBinding;
    executionId ??= node.activeMediaOperationId || (node.remoteTaskSubmitted ? previous?.executionId : undefined);
    node.remoteTaskSubmitted = true;
    const task = submitTask({ ...identity(model, provider), remoteTaskId: taskId == null ? undefined : String(taskId),
        index, executionId, delivery });
    // Keep earlier members independently addressable when several remote jobs form one local batch.
    if (previous?.localTaskId) {
        // Concurrent downloads can still update the previous task after this submission.
        const earlier = previous.earlier || [];
        delete previous.earlier;
        task.earlier = [...earlier, previous].slice(-99);
    }
    node.data.mediaTaskBinding = task;
    return task;
}

export function submittedTasks(node) {
    const task = node.data?.mediaTaskBinding;
    return task?.localTaskId
        ? [...(task.earlier ?? []).filter(row => row.executionId === task.executionId), task] : [];
}

function sameIdentity(a, b) {
    if (a === b) return true;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].every(key => sameIdentity(a[key], b[key]));
}

export function resolveMediaTask(node, state, taskId, selectedModel, selectedProvider) {
    let binding = node.data?.mediaTaskBinding;
    if (binding?.generation === 'unknown' && !binding.remoteTaskId && !taskId) {
        throw Error('原任务提交结果未知，请先在原供应商处核实，避免重复提交。');
    }
    if (binding && binding.taskId !== String(taskId)) {
        const matching = binding.earlier?.filter(t => t.remoteTaskId === String(taskId));
        if (matching?.length !== 1) throw Error('原任务标识不匹配，请检查任务 ID。');
        const { earlier, ...last } = binding;
        binding = { ...matching[0], earlier: [...earlier.filter(t => t !== matching[0]), last] };
    }
    if (binding?.localStatus === 'cancelled' && ['cancelled', 'canceled'].includes(binding.remoteStatus)) {
        throw Error('原任务已由供应商确认取消，无法恢复。');
    }
    const modelCfg = state.models.find(model => model.id === (binding?.modelId ?? selectedModel));
    const apiCfg = modelCfg && getResolvedProviderForModel(modelCfg, state.providers, binding?.providerId ?? selectedProvider);
    if (!modelCfg || !apiCfg || (binding && (apiCfg.id !== binding.providerId ||
        getEffectiveProtocol(modelCfg, apiCfg) !== binding.protocol || (!binding.localTaskId && !apiCfg.modelAccess)))) {
        throw Error('原任务的模型、供应商或协议已失效，请检查配置后重试。');
    }
    if (binding?.localTaskId) {
        if (binding.binding?.pageGrant && !webProviderSession.active(apiCfg)) {
            throw Error('请在供应商与模型中为原站点重新填写密钥，再恢复任务。');
        }
        const current = identity(modelCfg, apiCfg);
        if (binding.remoteTaskId !== String(taskId) || Object.entries(current).some(([key, value]) =>
            !sameIdentity(value, binding[key]))) throw Error('原任务的模型、协议修订或端点授权已变化，请恢复原配置。');
        node.data.mediaTaskBinding = binding;
    }
    return { modelCfg, apiCfg };
}

export function taskSession(node, model, provider, signal, intervalMs, maxAttempts, timeoutMs) {
    const task = node.data?.mediaTaskBinding?.localTaskId ? node.data.mediaTaskBinding : undefined;
    const options = mediaProfile(model, provider)?.polling || {};
    const max = Math.min(maxAttempts, options.maxAttempts ?? 180);
    const session = poller.session({ task, providerId: provider.id, signal, intervalMs, maxAttempts: max,
        timeoutMs: Math.min(timeoutMs ?? Infinity, options.timeoutMs ?? 1800000),
        initialMs: options.initialMs ?? 0, maxDownloads: options.maxDownloads ?? 16 });
    sessions.set(node, session);
    return session;
}

export function taskStatus(node, status) {
    const task = node.data?.mediaTaskBinding;
    if (!task?.localTaskId) return;
    task.remoteStatus = String(status || 'running');
    if (['queued', 'pending', 'running', 'processing', 'generating'].includes(status)) {
        task.generation = ['queued', 'pending'].includes(status) ? 'queued' : 'running';
    }
    if (['completed', 'succeeded', 'success'].includes(status)) task.generation = 'completed';
    if (['failed','error','cancelled','canceled'].includes(status)) {
        task.generation = 'failed';
        task.localStatus = status.startsWith('cancel') ? 'cancelled' : 'failed';
    }
}

export function taskDownload(node, acquire) {
    const session = sessions.get(node);
    return session ? session.download(acquire) : acquire();
}

// Only memory holds the expiring result URL and bytes between acquisition and publication.
function deliveryKey(node, task) {
    return JSON.stringify([node.id, task.providerId, task.localTaskId, task.remoteTaskId, task.binding]);
}

export function pendingDelivery(node) {
    const task = node.data?.mediaTaskBinding;
    return task?.localTaskId && task.publication !== 'completed'
        ? acquired.get(deliveryKey(node, task))?.result : undefined;
}

export async function saveTaskMedia(node, acquire, save, signal, result) {
    const task = node.data?.mediaTaskBinding;
    if (!task?.localTaskId) {
        const value = await acquire();
        await save(value);
        return value;
    }
    task.generation = 'completed';
    task.remoteStatus = 'completed';
    const id = deliveryKey(node, task);
    try {
        const value = acquired.get(id)?.value ?? result?.videoBlob ?? await taskDownload(node, acquire);
        signal?.throwIfAborted();
        task.localStatus = 'saving';
        if (acquired.size >= 8 && !acquired.has(id)) acquired.delete(acquired.keys().next().value);
        acquired.set(id, { value, result });
        if (task.persistence !== 'completed') {
            await save(value);
            task.persistence = 'completed';
        }
        return value;
    } catch (cause) {
        const stage = task.acquisition === 'completed' ? 'save' : 'acquire';
        task.localStatus = 'interrupted';
        if (stage === 'save') task.persistence = 'failed';
        if (signal?.aborted) throw cause;
        throw Object.assign(new Error(cause.message, { cause }), { deliveryStage: stage });
    }
}

export function publishTask(node, assetId, task = node.data?.mediaTaskBinding) {
    if (!task?.localTaskId) return;
    acquired.delete(deliveryKey(node, task));
    task.localStatus = 'completed';
    task.publication = 'completed';
    if (assetId) task.assetId = assetId;
}

export function interruptTask(node, task = node.data?.mediaTaskBinding) {
    if (!task?.localTaskId || ['completed','failed','cancelled'].includes(task.localStatus)) return;
    const message = stopMediaTask(task);
    node.data[task.kind === 'video' ? 'videoStatusText' : 'imageTaskStatusText'] = message;
    return message;
}
