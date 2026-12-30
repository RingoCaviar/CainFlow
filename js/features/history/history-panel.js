import { confirmHistoryDeletion } from './history-delete-progress.js';
import { startHistoryImageDrag } from './history-reference.js';
import { buildHistoryCardMarkup, needsHistoryVideoThumbnail } from './history-utils.js';
import { createHistoryVideoContextMenu } from './history-video-context-menu.js';
import { createHistoryImageContextMenu } from './history-image-context-menu.js';

/**
 * 管理轻量级历史侧栏。
 */
export function createHistoryPanelApi({
    state,
    getHistory,
    getHistoryPage,
    getHistoryMetadata = async () => [],
    getHistoryCount = async () => (await getHistoryMetadata()).length,
    getHistoryEntry = async (id) => (await getHistory()).find((entry) => entry.id === id) || null,
    createThumbnail,
    createVideoThumbnail = null,
    updateHistoryThumb = null,
    regenerateHistoryVideoThumbnail = null,
    addToAssetKit = null,
    openHistoryPreview,
    deleteHistoryEntry,
    showToast = () => {},
    documentRef = document,
    windowRef = window
}) {
    const SIDEBAR_LIMIT = 100;
    let renderToken = 0;
    let sidebarObserver = null;
    const videoContextMenu = createHistoryVideoContextMenu({ documentRef, windowRef });
    const imageContextMenu = createHistoryImageContextMenu({ documentRef, windowRef });

    function applyHistoryGridCols(cols) {
        let normalized = Number(cols) || 2;
        if (normalized < 2) normalized = 2;
        if (normalized > 5) normalized = 5;
        state.historyGridCols = normalized;
        const sidebar = documentRef.getElementById('history-sidebar');
        const label = documentRef.getElementById('history-grid-cols-label');
        if (sidebar) sidebar.style.setProperty('--history-grid-cols', normalized);
        if (label) label.textContent = normalized;
        const decrease = documentRef.getElementById('btn-col-decrease');
        const increase = documentRef.getElementById('btn-col-increase');
        if (decrease) decrease.disabled = normalized === 2;
        if (increase) increase.disabled = normalized === 5;
    }

    async function hydrateHistoryItem(itemId) {
        const entry = await getHistoryEntry(Number(itemId));
        return entry || null;
    }

    function queueThumbHydration(items, token) {
        const missing = items.filter((item) => (!item.thumb || needsHistoryVideoThumbnail(item)) && (item.hasImage || item.hasVideo || item.mediaType === 'video'));
        if (!missing.length) return;

        const run = (callback) => windowRef.requestIdleCallback
            ? windowRef.requestIdleCallback(callback, { timeout: 1000 })
            : setTimeout(() => callback({ timeRemaining: () => 16 }), 16);
        let index = 0;

        const process = async (deadline) => {
            const firstIndex = index;
            while (index < missing.length && token === renderToken && (index === firstIndex || deadline.timeRemaining() > 4)) {
                const item = missing[index++];
                try {
                    const preview = documentRef.querySelector(`#history-list .history-card[data-id="${item.id}"] img`);
                    const reusable = item.mediaType !== 'video' && !item.hasVideo && preview?.complete && preview.naturalWidth > 1 && item.fileUrl;
                    const entry = reusable ? { ...item, image: preview } : await hydrateHistoryItem(item.id);
                    const isVideo = entry?.mediaType === 'video' || entry?.hasVideo || entry?.videoBlob instanceof Blob;
                    const media = isVideo ? (entry.videoBlob || entry.video) : entry?.image;
                    const makeThumbnail = isVideo ? createVideoThumbnail : createThumbnail;
                    if (!media || typeof makeThumbnail !== 'function') continue;
                    const thumb = await makeThumbnail(media, 256, entry.videoAssetKey || entry.imageAssetKey || `history:${item.id}`);
                    if (!thumb) continue;
                    if (updateHistoryThumb && await updateHistoryThumb(item.id, thumb, entry) === false) continue;
                    const img = documentRef.querySelector(`#history-list .history-card[data-id="${item.id}"] img`);
                    if (img && token === renderToken) {
                        img.src = thumb;
                        img.classList.remove('history-card-img-pending');
                    }
                } catch (error) {
                    console.warn('Hydrate history thumbnail failed:', error);
                }
            }

            if (index < missing.length && token === renderToken) {
                run(process);
            }
        };

        run(process);
    }

    function updateSelectedCount() {
        const countEl = documentRef.getElementById('selected-count');
        if (countEl) countEl.textContent = state.selectedHistoryIds.size;
    }

    function releaseHistoryList() {
        renderToken += 1;
        const list = documentRef.getElementById('history-list');
        const countBadge = documentRef.getElementById('history-total-count');
        if (list) list.replaceChildren();
        if (countBadge) countBadge.textContent = '';
    }

    function ensureSidebarObserver() {
        if (sidebarObserver || typeof MutationObserver !== 'function') return;
        const sidebar = documentRef.getElementById('history-sidebar');
        if (!sidebar) return;
        sidebarObserver = new MutationObserver(() => {
            if (!sidebar.classList.contains('active')) {
                releaseHistoryList();
            }
        });
        sidebarObserver.observe(sidebar, {
            attributes: true,
            attributeFilter: ['class']
        });
    }

    function bindHistoryListEvents(list, itemsById) {
        list.querySelectorAll('.history-card').forEach((card) => {
            card.draggable = card.dataset.mediaType !== 'video';
        });

        list.ondragstart = (event) => {
            const card = event.target.closest('.history-card');
            if (!card) return;
            if (card.dataset.mediaType === 'video') {
                event.preventDefault();
                return;
            }

            startHistoryImageDrag(event, state, card, getHistoryEntry);
        };

        list.ondragend = () => {
            const finished = state.draggedHistoryImage;
            setTimeout(() => {
                if (state.draggedHistoryImage === finished) state.draggedHistoryImage = null;
            }, 0);
        };

        list.oncontextmenu = async (event) => {
            const card = event.target.closest('.history-card');
            if (!card) return;
            if (card.dataset.mediaType !== 'video' && addToAssetKit) {
                const item = itemsById.get(Number(card.dataset.id)) || await getHistoryEntry(Number(card.dataset.id));
                if (!item?.imageAssetKey && !item?.fileVersion) return;
                event.preventDefault();
                imageContextMenu.open(event, null, () => addToAssetKit(item));
                return;
            }
            if (card.dataset.mediaType !== 'video' || typeof regenerateHistoryVideoThumbnail !== 'function') return;
            event.preventDefault();
            videoContextMenu.open(event, () => regenerateHistoryVideoThumbnail(Number(card.dataset.id)));
        };

        list.onclick = async (event) => {
            const deleteButton = event.target.closest('.delete-btn');
            if (deleteButton) {
                event.stopPropagation();
                const id = Number(deleteButton.dataset.id);
                const item = itemsById.get(id);
                if (!item || !await confirmHistoryDeletion(documentRef, '这项媒体')) return;
                try {
                    await deleteHistoryEntry(id, item);
                    showToast('已从历史记录中删除', 'success');
                } catch { /* Storage adapter reports the failed deletion. */ }
                renderHistoryList();
                return;
            }

            const card = event.target.closest('.history-card');
            if (!card) return;
            const itemId = Number(card.dataset.id);

            if (state.historySelectionMode) {
                if (state.selectedHistoryIds.has(itemId)) state.selectedHistoryIds.delete(itemId);
                else state.selectedHistoryIds.add(itemId);
                const metadata = itemsById.get(itemId);
                if (metadata) {
                    card.classList.toggle('selected', state.selectedHistoryIds.has(itemId));
                } else {
                    renderHistoryList();
                }
                updateSelectedCount();
                return;
            }

            const item = itemsById.get(itemId) || await hydrateHistoryItem(itemId);
            if (item) openHistoryPreview(item);
        };
    }

    async function renderHistoryList() {
        ensureSidebarObserver();
        const token = ++renderToken;
        const list = documentRef.getElementById('history-list');
        const countBadge = documentRef.getElementById('history-total-count');
        let page = getHistoryPage
            ? await getHistoryPage({ limit: SIDEBAR_LIMIT })
            : await Promise.all([
                getHistoryMetadata({ limit: SIDEBAR_LIMIT, preserveCursorOrder: true }),
                getHistoryCount()
            ]).then(([items, count]) => ({ items, count }));
        const totalCount = page.count;
        const items = [...page.items];
        let offset = 0;
        while (token === renderToken && items.length < SIDEBAR_LIMIT
            && Number.isSafeInteger(page.nextOffset) && page.nextOffset > offset) {
            offset = page.nextOffset;
            page = await getHistoryPage({ offset, limit: SIDEBAR_LIMIT - items.length });
            items.push(...page.items);
        }
        if (token !== renderToken) return;
        if (!list) return;
        state.historyVisibleItems = items;

        if (!items.length) {
            list.innerHTML = totalCount ? '<div class="history-empty">历史文件暂时无法读取</div>' : '<div class="history-empty">暂无历史记录</div>';
            if (countBadge) countBadge.textContent = totalCount ? `共 ${totalCount} 条` : '';
            return;
        }

        if (countBadge) countBadge.textContent = `共 ${totalCount} 条`;

        const displayItems = items;
        const hasMore = page.nextOffset === undefined ? totalCount > SIDEBAR_LIMIT : page.nextOffset > offset;
        const itemsById = new Map(displayItems.map((item) => [item.id, item]));

        let html = displayItems.map((item) => buildHistoryCardMarkup({
            item,
            selected: state.selectedHistoryIds.has(item.id),
            multiSelectMode: state.historySelectionMode,
            compact: true
        })).join('');

        if (hasMore) {
            html += `<div style="grid-column: 1/-1; color:var(--text-secondary); text-align:center; padding: 20px; font-size:12px;">侧栏仅显示最近 ${SIDEBAR_LIMIT} 条记录，完整历史请使用全屏历史面板查看。</div>`;
        }

        list.innerHTML = html;
        updateSelectedCount();
        bindHistoryListEvents(list, itemsById);
        queueThumbHydration(displayItems, token);
    }

    return {
        applyHistoryGridCols,
        renderHistoryList
    };
}
