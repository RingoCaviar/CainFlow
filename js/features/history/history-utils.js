/**
 * 历史记录渲染、按天分组和时间标签的通用工具。
 */
const TRANSPARENT_HISTORY_PIXEL = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
const VIDEO_HISTORY_PLACEHOLDER = 'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256"%3E%3Crect width="256" height="256" fill="%23111827"/%3E%3Cpath d="M96 72v112l88-56z" fill="%23e2e8f0"/%3E%3Ctext x="128" y="224" fill="%2394a3b8" font-family="sans-serif" font-size="22" text-anchor="middle"%3EVIDEO%3C/text%3E%3C/svg%3E';

export function escapeHistoryHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, (char) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
    }[char]));
}

function startOfDay(timestamp) {
    const date = new Date(timestamp || 0);
    date.setHours(0, 0, 0, 0);
    return date.getTime();
}

export function buildHistoryTimeLabel(timestamp, now = Date.now()) {
    const currentDay = startOfDay(now);
    const targetDay = startOfDay(timestamp);
    const diffDays = Math.round((currentDay - targetDay) / (24 * 60 * 60 * 1000));
    const date = new Date(timestamp || 0);

    if (Number.isNaN(date.getTime())) return '未知日期';
    if (diffDays === 0) return '今天';
    if (diffDays === 1) return '昨天';

    const currentYear = new Date(now).getFullYear();
    const year = date.getFullYear();
    const month = date.getMonth() + 1;
    const day = date.getDate();

    if (year === currentYear) return `${month}月${day}日`;
    return `${year}年${month}月${day}日`;
}

export function formatHistoryExactDate(timestamp) {
    const date = new Date(timestamp);
    if (Number.isNaN(date.getTime())) return '';
    return date.toLocaleString();
}

export function formatHistoryGenerationDuration(duration) {
    const seconds = Number.parseFloat(duration);
    if (!Number.isFinite(seconds) || seconds <= 0) return '';
    if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)}s`;

    const minutes = Math.floor(seconds / 60);
    const restSeconds = Math.round(seconds % 60);
    return `${minutes}m${String(restSeconds).padStart(2, '0')}s`;
}

export function formatHistoryVideoSize(sizeBytes) {
    const bytes = Number(sizeBytes);
    if (!Number.isFinite(bytes) || bytes <= 0) return '';
    return `${(bytes / (1024 * 1024)).toFixed(bytes >= 10 * 1024 * 1024 ? 1 : 2)} MB`;
}

export function needsHistoryVideoThumbnail(item) {
    const isVideo = item?.mediaType === 'video' || item?.hasVideo;
    return isVideo && (!item.thumb || Number(item.thumbSizeBytes) < 1024);
}

export function groupHistoryItems(items, now = Date.now()) {
    const groups = [];
    const map = new Map();

    items.forEach((item) => {
        const dayKey = startOfDay(item.timestamp);
        const label = buildHistoryTimeLabel(item.timestamp, now);
        if (!map.has(dayKey)) {
            const group = {
                id: `group_${groups.length}`,
                dayKey,
                label,
                items: [],
                latestTimestamp: Number(item.timestamp || 0),
                earliestTimestamp: Number(item.timestamp || 0)
            };
            groups.push(group);
            map.set(dayKey, group);
        }

        const group = map.get(dayKey);
        group.items.push(item);
        group.latestTimestamp = Math.max(group.latestTimestamp, Number(item.timestamp || 0));
        group.earliestTimestamp = Math.min(group.earliestTimestamp, Number(item.timestamp || 0));
    });

    return groups;
}

export function buildHistoryCardMarkup({
    item,
    selected = false,
    multiSelectMode = false,
    compact = false
}) {
    const selectedClass = selected ? 'selected' : '';
    const multiClass = multiSelectMode ? 'multi-select-mode' : '';
    const compactClass = compact ? 'history-card-compact' : '';
    const thumb = item.thumb || '';
    const prompt = escapeHistoryHtml(item.prompt || '');
    const model = escapeHistoryHtml(item.model || '');
    const exactDate = escapeHistoryHtml(formatHistoryExactDate(item.timestamp));
    const durationText = escapeHistoryHtml(formatHistoryGenerationDuration(item.generationDurationSeconds ?? item.generationDuration));
    const isVideo = item.mediaType === 'video' || item.hasVideo;
    const note = !isVideo && typeof item.note === 'string' ? escapeHistoryHtml(item.note) : '';
    const videoSizeText = escapeHistoryHtml(formatHistoryVideoSize(item.videoSizeBytes));
    // Directory originals remain usable while thumbnail work waits for idle time.
    const originalPreview = !isVideo && item.fileUrl
        ? item.fileVersion ? `${item.fileUrl}?v=${encodeURIComponent(item.fileVersion)}` : item.fileUrl : '';
    const imageClass = thumb || originalPreview ? '' : 'history-card-img-pending';
    const previewSource = thumb || originalPreview || (isVideo ? VIDEO_HISTORY_PLACEHOLDER : TRANSPARENT_HISTORY_PIXEL);

    return `
        <article class="history-card ${selectedClass} ${multiClass} ${compactClass} ${isVideo ? 'history-card-video' : ''}" data-id="${item.id}" data-file-version="${escapeHistoryHtml(item.fileVersion)}" draggable="${isVideo ? 'false' : 'true'}" data-media-type="${isVideo ? 'video' : 'image'}">
            <img class="${imageClass}" src="${escapeHistoryHtml(previewSource)}" loading="lazy" decoding="async" draggable="false" alt="${prompt}" />
            ${isVideo ? '<span class="history-card-video-badge" title="视频">VIDEO</span>' : ''}
            ${durationText ? `<span class="history-card-duration" title="${isVideo ? '视频生成耗时' : '生图耗时'} ${durationText}">${durationText}</span>` : ''}
            ${note ? `<span class="history-card-note" title="${note}">${note}</span>` : ''}
            <div class="selection-checkbox"></div>
            <button class="delete-btn" data-id="${item.id}" title="删除记录">×</button>
            ${compact ? '' : `
                <div class="history-card-meta">
                    <div class="history-card-meta-main">${prompt || '未命名提示词'}</div>
                    <div class="history-card-meta-sub">
                        <span>${model || '未知模型'}</span>
                        <span>${exactDate}</span>
                        ${isVideo && videoSizeText ? `<span>${videoSizeText}</span>` : ''}
                    </div>
                </div>
            `}
            ${compact && isVideo ? `<span class="history-card-video-size">${videoSizeText || '视频'}</span>` : ''}
        </article>
    `;
}
