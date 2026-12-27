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
    if (isImageDeliveryStage(error.deliveryStage)) request.deliveryStage = error.deliveryStage;
    if (needsNewGeneration(request)) request.uncertain = true;
    return { total: 1, requests: [request] };
}

export function needsNewGeneration(request) {
    return request?.uncertain || ['task', 'unknown', 'response'].includes(request?.recovery);
}

export function generationRisk(batch) {
    if (!Array.isArray(batch?.requests)) return;
    return batch.requests.find(needsNewGeneration) ||
        batch.requests.find(item => item?.recovery || item?.deliveryStage);
}
