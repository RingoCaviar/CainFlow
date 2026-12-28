// The visible canvas outlives a detached execution. Each view owns its URLs.
const views = new WeakMap();

function videoView(node) {
    let view = views.get(node);
    if (view) return view;
    view = new Map();
    views.set(node, view);
    (node.el._cleanupFns ||= []).push(() => {
        for (const item of view.values()) if (item.url) URL.revokeObjectURL(item.url);
        view.clear();
        views.delete(node);
    });
    return view;
}

export function showVideoBlob(node, key, blob) {
    const view = videoView(node);
    let item = view.get(key);
    if (!item?.url) {
        item = { url: URL.createObjectURL(blob) };
        view.set(key, item);
    }
    return item.url;
}

export function loadVideoView(node, video, read, update) {
    const key = video?.assetKey;
    const view = videoView(node);
    const current = new Set([key, ...(node.data.videos || []).map(v => v.assetKey)]);
    for (const [previous, item] of view) {
        if (current.has(previous)) continue;
        if (item.url) URL.revokeObjectURL(item.url);
        view.delete(previous);
    }
    if (!key) return;
    let item = view.get(key);
    if (item?.url) return item.url;
    if (!item) {
        item = { pending: read(key).catch(() => null) };
        view.set(key, item);
    }
    void item.pending.then(blob => {
        if (view.get(key) !== item) return;
        if (!blob?.type.startsWith('video/')) {
            view.delete(key);
            return;
        }
        update(showVideoBlob(node, key, blob));
    });
}

export function refreshVideoResult(node, read) {
    const { data, el } = node;
    const key = data.videoAssetKey;
    const update = url => {
        if (!url || data.videoAssetKey !== key) return;
        data.videoUrl = url;
        for (const video of [data.video, ...(data.videos || [])]) {
            if (video?.assetKey === key) Object.assign(video, { url, managedCopy: true });
        }
        const control = suffix => {
            const selector = '#' + CSS.escape(node.id + '-' + suffix);
            return el.querySelector(selector) || node.parameterRoot?.querySelector(selector);
        };
        const response = control('response');
        if (response) {
            const link = response.querySelector('a') || response.ownerDocument.createElement('a');
            link.textContent = '打开视频结果';
            link.target = '_blank';
            link.rel = 'noreferrer';
            link.href = url;
            if (!link.parentNode) response.append(link);
        }
        const button = control('download-video');
        if (button) button.disabled = false;
        const recovery = control('video-recovery');
        const task = data.mediaTaskBinding;
        const interrupted = task && [...(task.earlier || []), task].find(member =>
            member.executionId === task.executionId && member.localStatus === 'interrupted' && member.remoteTaskId);
        const input = control('resume-video-id');
        if (interrupted && input && (!input.value || input.value === data.videoId)) {
            input.value = interrupted.remoteTaskId;
        }
        if (recovery) recovery.open = !!interrupted;
    };
    update(loadVideoView(node, { assetKey: key }, read, update));
}
