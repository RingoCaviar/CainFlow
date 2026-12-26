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
    response: '读取生成响应，已收到响应，结果未知。可能计费，请核对原供应商记录。',
    task: '查询结果，供应商已接单。请恢复原任务，仅向原供应商查询。',
    acquire: '下载结果失败，图片已生成。请仅恢复下载。',
    save: '本地保存失败，图片已生成。请仅恢复保存。',
    publish: '发布结果失败，图片已保存。请仅恢复交付。'
};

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
    const reason = stage === 'rejected' && error.modelApiFailure ? publicImageText(error.message, '', 240) : '';
    const status = error.status >= 400 && error.status <= 599 ? ` · HTTP ${Number(error.status)}` : '';
    error.recovery = stage;
    error.message = `${target} · 第 ${attempts} 次尝试${status}。\n${guidance[stage]}`;
    if (reason) error.message += '\n' + reason;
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
