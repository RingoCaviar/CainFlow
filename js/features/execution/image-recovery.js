// Failure records cross the editor, saved workflows and the automation boundary.
// Project only public names and delivery facts, never a response body or task URL.
export function publicImageText(value, fallback = '未显示', limit = 96) {
    const name = String(value ?? '').trim();
    return name && !/(?:https?:|data:|[?&=@<>]|bearer|authorization|api[_-]?key|token|secret|signature|password|sk-|[A-Za-z0-9+/]{48})/i.test(name)
        ? name.slice(0, limit) : fallback;
}

export function imageTarget(model, provider, options = []) {
    const name = `供应商 ${publicImageText(provider?.name || provider?.id)} · 模型 ${publicImageText(model?.modelId || model?.name)}`;
    return [name, ...options.filter(Boolean).map(value => publicImageText(value))].join(' · ');
}

export function imageTargetLabel(model, provider) {
    const site = publicImageText(provider?.name || provider?.id, '原供应商');
    return `${site} · ${publicImageText(model?.modelId || model?.name, '未知模型')}`;
}

const guidance = {
    unknown: '提交生图，送达未知。可能计费，请先核对原供应商的任务和账单。再次生成可能重复计费。',
    notSent: '提交生图，确定未发送。检查连接后可重试原配置。',
    rejected: '提交生图，已收到拒绝响应。核对供应商配置后可重试原配置。',
    response: '已收到响应，结果未知。可能计费，请先核对供应商记录，避免重复生成。',
    task: '查询结果，供应商已接单。请恢复原任务，仅向原供应商查询。',
    acquire: '下载结果失败，图片已生成。请仅恢复下载。',
    save: '本地保存失败，图片已生成。请仅恢复保存，无需重新生成。',
    publish: '发布结果失败，图片已保存。请仅恢复交付。'
};

// Only stable categories enter saved workflows. Transport exceptions and
// provider responses may contain prompts, signed URLs or credentials.
const imageReasons = {
    empty_response: '供应商返回的响应正文为空，无法读取图片。',
    html_response: '接口返回了网页，无法读取图片。请检查接口地址和网关验证设置。',
    invalid_json: '无法解析响应中的 JSON，数据可能不完整或格式有误。',
    no_image_in_response: '响应中没有可用的图片或下载链接，请核对生图协议和供应商任务记录。',
    image_text_only: '模型只返回了文字，没有图片。请确认模型支持图片输出。',
    image_safety: '供应商的安全过滤器拦截了本次生图。',
    image_recitation: '供应商因版权保护拦截了生成内容。',
    image_blocked: '供应商屏蔽了本次生图请求。',
    disconnected: '与供应商的连接中断，未能收完整个响应。',
    connection: '无法连接供应商，请检查网络和代理设置。',
    web_connect: '浏览器直连失败，请检查跨域预检、重定向和网络连接。',
    web_image_download: '请检查网络、链接有效期和图片站点跨域权限，再点击「重新下载」。',
    web_authorization: '本页未获授权，请在供应商设置中重新输入密钥。',
    web_auth_method: '此授权方式不支持网页直连，请选择兼容协议。',
    bridge_lost: '与 CainFlow 本地服务的连接中断。',
    bridge_http: 'CainFlow 本地服务未能转交请求或响应。',
    first_byte_timeout: '等待供应商开始返回结果超时。',
    idle_timeout: '接收响应超时，供应商长时间未返回新数据。',
    total_timeout: '本次请求超过总等待时间。',
    body_limit: '数据大小超过传输上限。',
    invalid_chunk: '接收到的响应数据块损坏或不完整。',
    sensitive_response: '响应包含敏感信息，已停止读取。'
};

const storageReasons = {
    cache_limit: '媒体缓存已达上限，请清理未使用的缓存或提高缓存上限。',
    storage_full: '磁盘空间不足，请为画布存储释放空间。',
    storage_permission: '没有画布存储目录的写入权限，请检查目录权限或文件占用。',
    storage_io: '写入画布文件失败，请检查存储目录是否可用。',
    storage_database: '本地数据库写入失败，请保留原图并稍后恢复保存。',
    storage_cancelled: '原工作流已删除或本次保存已取消。',
    storage_conflict: '画布中的图片记录已变化，未覆盖已有结果。',
    invalid_media: '图片编码无效，请查看历史记录中是否已有可用原图。',
    storage_connection: '与本地存储服务的连接中断，尚未确认写入结果。',
    storage_receipt: '本地存储未返回完整的图片记录。',
    storage_failed: '无法将图片写回画布，请先在历史记录中确认原图是否已保存。'
};

export function canvasImageSaveError(cause) {
    const code = Object.hasOwn(storageReasons, cause?.code) ? cause.code : 'storage_failed';
    return Object.assign(new Error('图片已生成，但本地媒体保存失败。' + storageReasons[code]),
        { code, deliveryStage: 'save' });
}

function imageFailureReason(error, stage) {
    if (stage === 'save' && Object.hasOwn(storageReasons, error.code)) return storageReasons[error.code];
    if (stage === 'rejected' && error.modelApiFailure) return publicImageText(error.message, '', 240);
    if (error.status === 504) return '供应商网关超时。';
    if (error.status >= 500) return '供应商服务或网关处理请求失败。';
    const code = error.code || error.failureCategory;
    if (Object.hasOwn(imageReasons, code)) return imageReasons[code];
    if (stage === 'response') return '无法确认响应内容，请在关闭应用前从常规设置的高级页导出模型请求诊断。';
    return '';
}

export const isImageRecoveryStage = value => typeof value === 'string' && Object.hasOwn(guidance, value);
export const isImageDeliveryStage = value => ['acquire', 'save', 'publish'].includes(value);

export function imageRecoveryMessage(request) {
    const stage = isImageRecoveryStage(request?.recovery) ? request.recovery : 'unknown';
    return publicImageText(request?.error, guidance[stage], 560);
}

// Only use known reasons from the saved receipt. Never repeat a raw error in a payment decision.
const retryReasons = {
    unauthorized: '供应商没能验证你的身份。请检查 API 密钥。',
    forbidden: '供应商不允许这次请求。请检查账号和模型的使用权限。',
    rate_limited: '供应商限制了请求次数。请稍后再试，或检查剩余额度。',
    service_error: '上次供应商的服务出了问题，没能确认图片是否生成。',
    gateway_timeout: '上次等供应商回复时超时了，没能确认图片是否生成。',
    empty_response: '上次收到的回复是空的，没拿到图片。',
    html_response: '上次收到的是网页，没拿到图片。请检查供应商的接口地址。',
    invalid_json: '上次收到的回复无法读取，没能取出图片。',
    no_image_in_response: '上次的回复里没有图片或下载链接。',
    image_text_only: '上次模型只返回了文字，没有图片。',
    image_safety: '上次的图片被供应商的安全检查拦截了。',
    image_recitation: '上次的图片被供应商的版权检查拦截了。',
    image_blocked: '供应商拦截了上次生图请求。',
    disconnected: '上次连接中断，没能拿到图片。',
    bridge_lost: '上次与本地服务的连接中断了。',
    first_byte_timeout: '上次等了太久，没收到供应商的回复。',
    idle_timeout: '上次接收图片时超时了。',
    total_timeout: '上次等待图片的时间太长，已停止等待。',
    body_limit: '上次返回的数据太大，没能接收完整。',
    invalid_chunk: '上次收到的数据不完整，没能读取图片。',
    storage_full: '图片已生成，但磁盘空间不足，没能保存。',
    cache_limit: '图片已生成，但缓存已满，没能保存。',
    storage_permission: '图片已生成，但没有权限保存到当前文件夹。'
};

export const isImageReasonCode = code => typeof code === 'string' && Object.hasOwn(retryReasons, code);

const retryMessages = {
    unknown: '上次没收到回复，不确定供应商有没有收到请求。',
    response: '上次没拿到图片，无法确认供应商是否已经生成。',
    task: '供应商已收到上次的请求，图片可能还在生成。请先查看原任务的进度。',
    notSent: '上次的请求没发出去。请检查网络连接后再试。',
    rejected: '供应商拒绝了上次的请求。请检查模型设置后再试。',
    acquire: '图片已经生成，但上次没能下载到本地。',
    save: '图片已经生成，但上次没能保存到本地。',
    publish: '图片已经保存，但上次没能显示在画布上。'
};

export function imageRecoverySummary(request) {
    const stage = isImageRecoveryStage(request.recovery) ? request.recovery
        : isImageDeliveryStage(request.deliveryStage) ? request.deliveryStage : null;
    if (request.status === 'canceled' && stage === 'unknown') {
        return '上次中途停止了生成，不确定供应商是否已经出图。';
    }
    if (request.status === 'canceled' && stage === 'notSent') return '上次在请求发出前就停止了。';
    return isImageReasonCode(request.reasonCode) && ['response', 'unknown', 'save', 'rejected'].includes(stage)
        ? retryReasons[request.reasonCode] : retryMessages[stage] || '这里还保留着上次生成失败的记录。';
}

export function imageRetryLabel(stage) {
    if (stage === 'acquire') return '重新下载';
    if (stage === 'save') return '重新保存';
    if (stage === 'publish') return '恢复图片';
    return '重试';
}

function hasDeliveryFailure(request) {
    return isImageDeliveryStage(request?.recovery) || isImageDeliveryStage(request?.deliveryStage);
}

export function imageGenerationDecision(request, { retry, quantity, previousTarget, target, canRestore, completed = 0 }) {
    const delivery = hasDeliveryFailure(request);
    const repeatBatch = !retry && completed > 0;
    const risk = needsNewGeneration(request) || delivery || repeatBatch;
    const action = retry ? '重试 1 张' : `重新生成 ${quantity}`;
    const advice = delivery && canRestore ? `可以先点「${imageRetryLabel(request.deliveryStage)}」，不用重新生成。`
        : repeatBatch ? `上次已有 ${completed} 张成功。继续会按当前设置重新生成整批图片。`
        : risk && request.recovery !== 'task' ? '建议先查看供应商的任务和账单。' : '';
    return {
        title: risk ? '重新生成可能会再次扣费' : `要${action}吗？`,
        message: [imageRecoverySummary(request), advice].filter(Boolean).join('\n'),
        note: [previousTarget && previousTarget !== target && `上次使用 ${previousTarget}`,
            `${retry ? '按原设置重试' : '这次使用'} ${target}`].filter(Boolean).join('\n'),
        confirmLabel: action,
        danger: risk
    };
}

export function describeImageFailure(error, target, hasTask) {
    if (!target || !error || error.recovery || typeof error !== 'object') return;
    let stage;
    if (isImageDeliveryStage(error.deliveryStage)) stage = error.deliveryStage;
    else if (hasTask) stage = 'task';
    else if (error.delivery === 'not_sent') stage = 'notSent';
    else if (error.rejected) stage = 'rejected';
    else if (error.delivery === 'response_received') stage = 'response';
    else if (error.delivery === 'possibly_sent' || /^(connection|bridge_lost)$/i.test(error.message)) stage = 'unknown';
    else if (error.modelApiFailure) stage = 'response';
    else return;
    const attempts = Number.isInteger(error.attempts) && error.attempts > 0 ? error.attempts : 1;
    // The public model API already projected the rejection, so the server's raw
    // error and arbitrary transport text do not enter the failure history.
    const reason = imageFailureReason(error, stage);
    const code = { 401: 'unauthorized', 403: 'forbidden', 429: 'rate_limited', 504: 'gateway_timeout' }[error.status]
        || (error.status >= 500 ? 'service_error' : error.code || error.failureCategory);
    if (isImageReasonCode(code)) error.reasonCode = code;
    const status = error.status >= 200 && error.status <= 599 ? ` · HTTP ${Number(error.status)}` : '';
    error.recovery = stage;
    error.message = [reason, `${target} · 第 ${attempts} 次尝试${status}。`, guidance[stage]].filter(Boolean).join('\n');
    if (stage === 'unknown') error.delivery = 'possibly_sent';
    if (stage === 'response') error.delivery = 'response_received';
    delete error.serverResponse;
    delete error.userFacing;
}

export function imageFailureReceipt(error) {
    if (!isImageRecoveryStage(error?.recovery)) return;
    const request = { index: 0, status: 'failed', recovery: error.recovery, error: error.message };
    if (isImageReasonCode(error.reasonCode)) request.reasonCode = error.reasonCode;
    if (isImageDeliveryStage(error.deliveryStage)) request.deliveryStage = error.deliveryStage;
    if (needsNewGeneration(request)) request.uncertain = true;
    return { total: 1, requests: [request] };
}

export function needsNewGeneration(request) {
    return request?.uncertain || ['task', 'unknown', 'response'].includes(request?.recovery);
}

export function generationRisk(batch) {
    if (!Array.isArray(batch?.requests)) return;
    // A rejection in an earlier slot must not hide a possibly billable result.
    return batch.requests.find(needsNewGeneration) ||
        batch.requests.find(hasDeliveryFailure) ||
        batch.requests.find(item => item?.recovery || item?.deliveryStage);
}
