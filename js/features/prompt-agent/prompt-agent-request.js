// One record per dispatched HTTP attempt. Business validation happens afterwards.
export async function trackAgentRequest(plan, execute, { recordRequest = () => {}, workflowId = '', purpose = 'chat', signal } = {}) {
    if (signal?.aborted) throw new DOMException('请求已取消', 'AbortError');
    const id = globalThis.crypto.randomUUID();
    const metadata = { id, source: 'agent', purpose, workflowId, modelId: plan.model?.id || '',
        modelName: plan.model?.name || plan.model?.modelId || '', providerId: plan.provider?.id || '',
        providerName: plan.provider?.name || plan.provider?.id || '', url: plan.url };
    const record = result => { try { recordRequest({ ...metadata, ...result }); } catch { /* Statistics must not turn a completed request into a retry. */ } };
    try {
        const result = await execute();
        if (signal?.aborted) throw new DOMException('请求已取消', 'AbortError');
        record({ success: true, usage: result.usage });
        return result;
    } catch (error) {
        record({ success: false, status: error?.status ?? error?.details?.status ?? error?.serverResponse?.status ?? null });
        throw error;
    }
}

const connectionFailures = new Set([
    'connection', 'connection_refused', 'dns', 'dns_temporary', 'web_connect', 'bridge_lost', 'bridge_timeout',
    'connect_timeout', 'first_byte_timeout', 'first_text_timeout', 'idle_timeout', 'total_timeout',
    'disconnected', 'incomplete_event', 'missing_terminal'
]);

export function normalizeAgentRequestFailure(value) {
    const { kind, status, retry } = value || {};
    if (!['http', 'connection', 'empty'].includes(kind)) return null;
    if (kind === 'http' && (!Number.isInteger(status) || status < 400 || status > 599)) return null;
    const failure = kind === 'http' ? { kind, status } : { kind };
    if (kind === 'connection' && connectionFailures.has(value.code)) failure.code = value.code;
    if (Number.isSafeInteger(retry?.messageIndex) && retry.messageIndex >= 0
        && Number.isSafeInteger(retry.referenceCount) && retry.referenceCount >= 0
        && Number.isSafeInteger(retry.contextImageCount) && retry.contextImageCount >= 0
        && Array.isArray(retry.selectedIds) && retry.selectedIds.every(id => typeof id === 'string' && id)) {
        failure.retry = { messageIndex: retry.messageIndex, referenceCount: retry.referenceCount,
            contextImageCount: retry.contextImageCount, selectedIds: [...new Set(retry.selectedIds)],
            contextNodeId: typeof retry.contextNodeId === 'string' ? retry.contextNodeId : '',
            imageOnly: retry.imageOnly === true };
    }
    return failure;
}

export function getAgentRequestFailure(error) {
    const status = error?.details?.status ?? error?.serverResponse?.status ?? error?.status;
    // A 200 only confirms the headers. The body may still be empty or interrupted.
    const failure = normalizeAgentRequestFailure({ kind: 'http', status });
    if (failure) {
        // Only the model API's sanitized refusal may accompany a live failure. Never copy raw error text.
        if (error.modelApiFailure && error.code === 'http' && error.rejection) {
            failure.rejection = error.rejection;
        }
        return failure;
    }
    if (error?.code === 'empty_response') return { kind: 'empty' };
    if (error?.modelApiFailure && connectionFailures.has(error.code)) {
        return { kind: 'connection', code: error.code };
    }
    if (error?.name === 'TypeError' && /failed to fetch|networkerror|network request failed|load failed/i.test(error.message)) {
        return { kind: 'connection' };
    }
    return null;
}

export function agentRequestFailureText({ kind, status, rejection, code }) {
    if (kind === 'http' && rejection) return '供应商未接受这次请求。' + rejection;
    if (status === 429) return '供应商限制了请求频率或额度。请稍后重试。如果持续失败，请检查供应商额度。';
    if (status === 401 || status === 403) return '供应商拒绝了请求。请检查对话模型的供应商配置和访问权限后重试。';
    if (status >= 500) return '供应商暂时无法响应。请稍后重试。';
    if (kind === 'http') return '供应商未接受这次请求。请检查对话模型与供应商配置后重试。';
    if (kind === 'connection') {
        const reason = code === 'web_connect' ? '网页直连失败，请检查地址、网络和跨域设置。'
            : code?.endsWith('_timeout') ? '等待供应商回复超时。' : '未收到完整回复，请检查网络。';
        return reason + '重试前请核实供应商是否已计费。';
    }
    return '重试前请核实供应商是否已计费。如果持续收到空回复，请检查模型配置。';
}
