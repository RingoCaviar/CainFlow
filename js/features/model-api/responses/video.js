// The host decides how to report a mismatched task, never consume its result.
export function videoTaskProgress(result, protocol, expectedId) {
    const id = extractVideoTaskId(result, protocol);
    if (id && expectedId !== undefined && id !== expectedId) return null;
    const status = extractVideoStatus(result, protocol);
    return {
        id, status, result: extractVideoResult(result, protocol),
        completed: ['completed', 'succeeded', 'success'].includes(status),
        failed: ['failed', 'error', 'cancelled', 'canceled', 'expired'].includes(status),
        statusUpdateTime: String(result?.status_update_time || result?.data?.status_update_time || '').trim()
    };
}

export function extractVideoTaskId(result, protocol = '') {
    if (protocol === 'veo-openai') {
        return String(result?.id || '').trim();
    }
    if (protocol === 'doubao-video') {
        return String(
            result?.id ||
            result?.task_id ||
            result?.data?.id ||
            result?.data?.task_id ||
            result?.task?.id ||
            ''
        ).trim();
    }
    if (protocol === 'veo-unified') {
        return String(
            result?.id ||
            result?.task_id ||
            result?.taskId ||
            result?.data?.id ||
            result?.data?.task_id ||
            result?.detail?.id ||
            result?.detail?.task_id ||
            ''
        ).trim();
    }
    return String(
        result?.id ||
        result?.task_id ||
        result?.taskId ||
        result?.data?.id ||
        result?.data?.task_id ||
        ''
    ).trim();
}

export function extractVideoStatus(result, protocol = '') {
    if (protocol === 'doubao-video') {
        const rawStatus = result?.status || result?.state || result?.data?.status || result?.data?.state || result?.task?.status || '';
        return String(rawStatus || '').trim().toLowerCase();
    }
    const rawStatus = protocol === 'veo-openai'
        ? (result?.status || result?.state || '')
        : (result?.status || result?.state || result?.data?.status || result?.data?.state || '');
    return String(rawStatus || '').trim().toLowerCase();
}

export function extractVideoResult(result, protocol = '') {
    const pickVideoUrl = (data = {}) => {
        const candidates = [
            data?.content_url,
            data?.video_url,
            data?.url,
            Array.isArray(data?.result_urls) ? data.result_urls[0] : '',
            Array.isArray(data?.video_urls) ? data.video_urls[0] : '',
            Array.isArray(data?.metadata?.result_urls) ? data.metadata.result_urls[0] : '',
            Array.isArray(data?.metadata?.video_urls) ? data.metadata.video_urls[0] : ''
        ];
        const matched = candidates.find((value) => typeof value === 'string' && value.trim());
        return typeof matched === 'string' ? matched.trim() : '';
    };

    if (protocol === 'veo-openai') {
        return {
            url: pickVideoUrl(result),
            revisedPrompt: typeof result?.prompt === 'string' ? result.prompt : ''
        };
    }
    if (protocol === 'doubao-video') {
        const data = result?.data && typeof result.data === 'object' ? result.data : result;
        return {
            url: pickVideoUrl(data),
            revisedPrompt: typeof data?.prompt === 'string'
                ? data.prompt
                : (typeof data?.text === 'string' ? data.text : '')
        };
    }

    const data = result?.data && typeof result.data === 'object' ? result.data : result;
    return {
        url: pickVideoUrl(data),
        revisedPrompt: typeof data?.prompt === 'string' ? data.prompt : ''
    };
}
