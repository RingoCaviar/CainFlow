import { createSeedreamLayerView } from './seedream-layer-view.js';
import { generatedImageDownloadId } from '../features/media/preview-image-download.js';
import { getCanonicalImageList, getCanonicalImageIndex } from '../features/execution/execution-data-utils.js';
import { getImageOutputAssets, projectImageOutput } from './image-output-projection.js';
import { syncNodeMediaAspect } from './node-media-aspect.js';
import { getSurfaceCoordinator } from '../features/ui/surface-coordinator.js';
import { createPreviewPriority } from '../features/media/media-preview-cache.js';
import { createImageBatchPager, focusCurrentBatchThumbnail, updateImageBatchPager } from '../features/media/image-batch-pager.js';

export function createImageNodeResults({ state, documentRef, createActions = () => null, extractResultImage, readAsset = async () => '',
    readSourceImages = async () => [], createThumbnail = async source => source, rememberThumbnail = () => {},
    scheduleSave = () => {}, onLayout = () => {}, showToast = () => {} }) {
    const views = new WeakMap();
    const surfaces = getSurfaceCoordinator(documentRef);
    const Observer = documentRef.defaultView?.IntersectionObserver;
    let previewObserver;
    function observePreview(host, view, onVisible) {
        if (!Observer) {
            onVisible?.();
            return;
        }
        previewObserver ||= new Observer(entries => {
            for (const { target, isIntersecting } of entries) {
                const current = views.get(target);
                if (!current?.stopPreviewVisibility) continue;
                current.priority.set(isIntersecting && target.isConnected ? 1 : 0);
                if (isIntersecting) {
                    const load = current.onPreviewVisible;
                    current.onPreviewVisible = null;
                    load?.();
                }
            }
        }, { root: documentRef.getElementById('canvas-container') });
        view.onPreviewVisible = onVisible;
        view.stopPreviewVisibility = () => {
            previewObserver.unobserve(host);
            view.priority.set(0);
            view.stopPreviewVisibility = null;
            view.onPreviewVisible = null;
        };
        previewObserver.observe(host);
    }
    const same = (left, right) => left.length === right.length && left.every((value, index) => value === right[index]);
    function groupDetails(group, metadata, title) {
        const info = documentRef.createElement('details');
        info.className = 'image-node-group-details';
        const heading = documentRef.createElement('summary');
        heading.textContent = title;
        info.append(heading);
        const lines = [group.failure, ...(group.errors || []).map(error => `成员 ${error.image_index + 1}：${error.code} ${error.message}`)];
        if (metadata.usage) lines.push('用量 ' + JSON.stringify(metadata.usage));
        if (metadata.requestId) lines.push('请求 ID ' + metadata.requestId);
        for (const line of lines.filter(Boolean)) {
            const row = documentRef.createElement('div');
            row.textContent = line;
            info.append(row);
        }
        return info;
    }
    function render(nodeId) {
        const node = state.nodes.get(nodeId), host = documentRef.getElementById(`${nodeId}-image-results`);
        if (node?.type !== 'ImageGenerate' || !host) return;
        const { images, assets, count: outputCount, compacted, missingPositions } = projectImageOutput(node, getCanonicalImageList(node));
        const running = state.runningNodeIds?.has(nodeId) === true || node.runStatus === 'waiting';
        const retained = images.length || Number(node.data?.imageCount) > 0 || node.data?.imageAssetReady === true
            || node.data?.imageMemoryReleased === true;
        const stopped = node.runStatus === 'aborted' || node.runStatus === 'error' || node.isFailed === true;
        const retainedSeedream = node.data?.seedreamResults?.length > 0;
        const count = !retained || ((running || stopped) && !retainedSeedream) ? 0 : outputCount;
        const index = count ? getCanonicalImageIndex(node, new Array(count)) : 0;
        const layerMetadata = node.data?.seedreamResults;
        const lastFailure = node.receivingGroup || node.data?.seedreamLastFailure;
        const previous = views.get(host);
        const sameBatch = previous?.node === node && previous.count === count && same(previous.assets, assets)
            && (assets.length > 0 || same(previous.images, images));
        const missingSlots = sameBatch ? previous.missingSlots : new Set();
        missingPositions.forEach(position => missingSlots.add(position));
        const missing = missingSlots.has(index);
        const thumbnail = compacted || missing ? '' : node.data?.imagePreviewThumbnail || '';
        if (previous && previous.node === node && previous.count === count && previous.index === index && previous.missing === missing
            && previous.lastFailure === lastFailure && previous.layerMetadata === layerMetadata && previous.thumbnail === thumbnail && same(previous.images, images) && same(previous.assets, assets)) return;
        const galleryOpen = sameBatch && previous.galleryOpen;
        const scrollTop = previous?.grid?.scrollTop || 0;
        const scrollLeft = sameBatch ? previous.grid?.scrollLeft || 0 : 0;
        previous?.dispose?.();
        const menuId = `image-node-batch-${nodeId}`;
        const view = { node, images, assets, layerMetadata, lastFailure, count, index, thumbnail, missing, missingSlots, galleryOpen,
            priority: createPreviewPriority(host.isConnected && (!Observer || node.el?.dataset?.renderProjection === 'full') ? 1 : 0),
            thumbnails: sameBatch ? previous.thumbnails : new Map(), thumbnailRequests: sameBatch ? previous.thumbnailRequests : new Map() };
        view.dispose = () => {
            view.disposed = true;
            view.stopTracking?.();
            view.layerView?.close();
            view.stopPreviewVisibility?.();
            view.thumbnailObserver?.disconnect();
            surfaces?.forgetPopover(menuId);
        };
        if (!previous) {
            host._cleanupFns ||= [];
            host._cleanupFns.push(() => views.get(host)?.dispose?.());
        }
        views.set(host, view);
        host.replaceChildren(); host.hidden = count === 0 && !lastFailure;
        if (lastFailure) {
            const label = { cancelled: '已取消', interrupted: '连接中断', failed: '失败' }[lastFailure.status] || '失败';
            if (lastFailure.status === 'receiving') host.append(groupDetails(lastFailure, lastFailure, '接收中 · 保留上次结果'));
            else host.append(groupDetails(lastFailure, lastFailure, `最近请求 · ${label} · ${lastFailure.completed ? '已收到终态' : '未收到终态'}`));
        }
        if (!count) { onLayout(nodeId); return; }
        const assetKey = assets[index], original = images[index], legacyKey = node.data?.imageAssetKey;
        const sameResult = () => (retainedSeedream || (!['waiting','error','aborted'].includes(node.runStatus) && node.isFailed !== true))
            && (assetKey ? getImageOutputAssets(node)[index] === assetKey : original
                ? getCanonicalImageList(node)[index] === original : node.data?.imageAssetKey === legacyKey);
        const isCurrent = () => state.nodes.get(nodeId) === node && !state.runningNodeIds?.has(nodeId) && sameResult();
        const retainedView = () => !view.disposed && views.get(host) === view && (host.isConnected || host.parentNode) && sameResult();
        const canPaint = () => retainedView() && (isCurrent() || Boolean(original || assetKey?.startsWith('media:')));
        const readOriginalAt = async (slot, loadImages = readSourceImages) => {
            const key = assets[slot], source = images[slot];
            if (key?.startsWith('media:')) return readAsset(key);
            if (/^data:image\//i.test(source || '')) return source;
            const loaded = await loadImages(nodeId);
            if (assets.length && loaded.length !== count) throw new Error('原图批次不完整，请恢复缺失原图。');
            return loaded[slot] || '';
        };
        const readOriginal = () => readOriginalAt(index);
        async function readPreviewBatch(currentImage) {
            let legacyImages;
            const loadLegacyBatch = () => legacyImages ??= readSourceImages(nodeId);
            const slots = await Promise.allSettled(Array.from({ length: count }, (_, slot) => {
                if (slot === index) return currentImage;
                return missingSlots.has(slot) ? null : readOriginalAt(slot, loadLegacyBatch);
            }));
            const available = slots.map(slot =>
                slot.status === 'fulfilled' && /^data:image\//i.test(slot.value || '') ? slot.value : null);
            const positions = available.flatMap((image, slot) => image ? [slot] : []);
            return { images: available.filter(Boolean), index: positions.indexOf(index), positions };
        }
        const loadThumbnail = slot => {
            if (missingSlots.has(slot)) return Promise.reject(new Error('原图缺失'));
            if (view.thumbnails.has(slot)) return Promise.resolve({ thumbnail: view.thumbnails.get(slot), original: images[slot] || '' });
            if (!view.thumbnailRequests.has(slot)) view.thumbnailRequests.set(slot, (async () => {
                const source = await readOriginalAt(slot);
                if (!/^data:image\//i.test(source || '')) throw new Error('原图缺失');
                const isInterested = () => {
                    const current = views.get(host);
                    return (host.isConnected || host.parentNode) && !current?.disposed &&
                        current?.thumbnailRequests === view.thumbnailRequests && (current.index === slot || current.galleryOpen);
                };
                if (!isInterested()) return { original: '', thumbnail: '' };
                const result = { original: source, thumbnail: await createThumbnail(source, {
                    priority: views.get(host).priority, isCurrent: isInterested
                }) };
                // Retain only display-sized pixels; the media owner controls originals.
                if (isInterested()) view.thumbnails.set(slot, result.thumbnail);
                return result;
            })().finally(() => view.thumbnailRequests.delete(slot)));
            return view.thumbnailRequests.get(slot);
        };
        const actions = createActions({
            // The card can be renamed without recreating its result buttons.
            get name() { return `${node.customTitle || '生成结果'} ${index + 1}`; },
            get downloadId() { return generatedImageDownloadId(node, index); },
            assetKey,
            sourceNodeId: nodeId, sourcePort: 'image', sourceImageIndex: index, isCurrent, readOriginal,
            readPreviewBatch: count > 1 ? readPreviewBatch : undefined,
            restoreFocus: () => documentRef.getElementById(`${nodeId}-image-results`)?.querySelector('[data-result-action=preview]')?.focus({ preventScroll: true }) });
        const preview = documentRef.createElement('button'); preview.type = 'button'; preview.className = 'image-node-result-preview';
        if (!missing) preview.dataset.previewLoading = 'true';
        preview.dataset.nodeReadAction = 'true'; preview.setAttribute('aria-label', `放大第 ${index + 1} 张生成结果`);
        let pointerDragged = false;
        preview.addEventListener('mousedown', event => {
            view.stopTracking?.();
            pointerDragged = false;
            if (!node.parameterRoot || event.button !== 0) return;
            const { clientX, clientY } = event;
            const track = move => {
                if (Math.abs(move.clientX - clientX) > 2 || Math.abs(move.clientY - clientY) > 2) pointerDragged = true;
            };
            const stop = () => {
                documentRef.removeEventListener('mousemove', track);
                documentRef.removeEventListener('mouseup', stop);
                documentRef.defaultView?.removeEventListener('blur', stop);
                view.stopTracking = null;
            };
            view.stopTracking = stop;
            documentRef.addEventListener('mousemove', track);
            documentRef.addEventListener('mouseup', stop);
            documentRef.defaultView?.addEventListener('blur', stop);
        });
        preview.addEventListener('click', event => {
            if (node.parameterRoot && event.detail && (pointerDragged || state.justDragged)) { event.preventDefault(); event.stopPropagation(); return; }
            if (node.parameterRoot && event.detail === 1) { node.onImageFirstSelect?.(); return; }
            void actions?.execute('preview');
        });
        const image = documentRef.createElement('img'); image.alt = `生成结果 ${index + 1}`; image.decoding = 'async';
        for (const event of ['load', 'error']) image.addEventListener(event, () => { delete preview.dataset.previewLoading; });
        if (/^data:image\//i.test(original || '')) {
            preview.append(image);
            observePreview(host, view);
            void createThumbnail(original, { priority: view.priority, isCurrent: retainedView }).then(src => {
                if (!src || !canPaint()) return;
                image.src = src;
                if (host.isConnected && isCurrent()) rememberThumbnail(nodeId, original, src);
            }).catch(() => {}).finally(() => view.stopPreviewVisibility?.());
        } else if (thumbnail) {
            image.src = thumbnail;
            preview.append(image);
        } else {
            preview.textContent = missing ? '原图缺失，请从媒体管理恢复' : '载入图片预览…';
            const loadVisiblePreview = () => {
                void loadThumbnail(index).then(result => {
                    if (!result.thumbnail || !canPaint()) return;
                    image.src = result.thumbnail; preview.replaceChildren(image);
                    if (result.original && host.isConnected && isCurrent()) rememberThumbnail(nodeId, result.original, result.thumbnail);
                }).catch(() => {
                    if (!canPaint()) return;
                    missingSlots.add(index); delete preview.dataset.previewLoading; preview.textContent = '原图缺失，请从媒体管理恢复';
                }).finally(() => {
                    if (retainedView() && !canPaint()) view.onPreviewVisible = loadVisiblePreview;
                    else view.stopPreviewVisibility?.();
                });
            };
            if (!missing) observePreview(host, view, loadVisiblePreview);
        }
        const media = documentRef.createElement('div'); media.className = 'image-node-result-media';
        media.append(preview); host.append(media);
        const choose = async (next, focusSelector) => {
            if (state.runningNodeIds?.has(nodeId) || state.nodes.get(nodeId) !== node) return;
            try {
                if (!assets[next]?.startsWith('media:') && !getCanonicalImageList(node).length) await readSourceImages(nodeId);
            } catch (error) { if (state.nodes.get(nodeId) === node) showToast(error.message || '原图不可用', 'warning'); return; }
            if (!isCurrent()) return;
            node.imagePreviewIndex = Math.max(0, Math.min(count - 1, next));
            delete node.data.imagePreviewThumbnail;
            render(nodeId); scheduleSave();
            if (focusSelector) {
                const target = host.querySelector(focusSelector);
                (target?.disabled ? host.querySelector('.image-node-result-count') : target)?.focus({ preventScroll: true });
            }
        };
        const member = node.data?.seedreamResults?.[index];
        if (member?.group && member.z_index == null) {
            const group = member.group;
            const stateLabel = group.failure ? '中断' : !group.completed ? '接收中' : group.errors.length ? '部分失败' : '完成';
            host.append(groupDetails(group, member, `第 ${group.requestIndex + 1} 次请求 · 成员 ${member.image_index + 1} · ${stateLabel}`));
        }
        if (count > 1) {
            const navigation = createImageBatchPager(documentRef);
            updateImageBatchPager(navigation, index, count);
            const [previousPage, status, nextPage] = navigation.children;
            for (const control of [previousPage, nextPage]) {
                control.dataset.nodeReadAction = 'true';
                const direction = Number(control.dataset.direction);
                control.addEventListener('click', event => {
                    event.stopPropagation();
                    void choose(index + direction, `.image-batch-pager [data-direction="${direction}"]`);
                });
            }
            status.setAttribute('aria-expanded', String(!!galleryOpen)); status.setAttribute('aria-controls', `${nodeId}-result-batch`);
            media.append(navigation);
            const gallery = documentRef.createElement('section'); gallery.id = `${nodeId}-result-batch`;
            gallery.className = 'image-node-result-batch'; gallery.hidden = !galleryOpen;
            gallery.setAttribute('aria-label', '整批生成结果');
            const heading = documentRef.createElement('div'); heading.className = 'image-node-result-batch-heading';
            const title = documentRef.createElement('span'); title.textContent = `完整输出 ${count} 张`;
            const close = documentRef.createElement('button'); close.type = 'button'; close.textContent = '×';
            close.setAttribute('aria-label', '关闭整批导航'); close.dataset.nodeReadAction = 'true';
            heading.append(title, close); gallery.append(heading); media.append(gallery);
            function hideGallery() {
                view.galleryOpen = false; gallery.hidden = true; status.setAttribute('aria-expanded', 'false');
                delete gallery.dataset.surfaceMenuOpen;
                view.thumbnailObserver?.disconnect(); surfaces?.forgetPopover(menuId);
            }
            function showGallery({ restoring = false } = {}) {
                view.galleryOpen = true; gallery.hidden = false; status.setAttribute('aria-expanded', 'true');
                if (!restoring) gallery.dataset.surfaceMenuOpen = '';
                if (!view.grid) {
                    const grid = documentRef.createElement('div'); grid.className = 'image-node-result-batch-grid';
                    view.grid = grid;
                    for (let slot = 0; slot < count; slot += 1) {
                        const item = documentRef.createElement('button'); item.type = 'button'; item.dataset.resultIndex = String(slot);
                        item.dataset.nodeReadAction = 'true'; item.className = 'image-node-result-thumbnail';
                        item.setAttribute('aria-label', `查看第 ${slot + 1} 张生成结果`); item.setAttribute('aria-pressed', String(slot === index));
                        const number = documentRef.createElement('span'); number.className = 'image-node-result-thumbnail-number'; number.textContent = String(slot + 1);
                        const stateLabel = documentRef.createElement('span'); stateLabel.className = 'image-node-result-thumbnail-state'; stateLabel.textContent = missingSlots.has(slot) ? '原图缺失' : '载入预览…';
                        item.append(number, stateLabel);
                        item.classList.toggle('is-missing', missingSlots.has(slot));
                        item.addEventListener('click', event => { event.stopPropagation(); void choose(slot, `[data-result-index="${slot}"]`); });
                        grid.append(item);
                    }
                    gallery.append(grid);
                    grid.scrollTop = scrollTop;
                    grid.scrollLeft = scrollLeft;
                }
                const loadItem = item => {
                    const slot = Number(item.dataset.resultIndex);
                    void loadThumbnail(slot).then(result => {
                        if (views.get(host) !== view || !item.isConnected) return;
                        const thumbnailImage = documentRef.createElement('img'); thumbnailImage.alt = ''; thumbnailImage.decoding = 'async'; thumbnailImage.src = result.thumbnail;
                        item.querySelector('img')?.remove(); item.prepend(thumbnailImage);
                        item.querySelector('.image-node-result-thumbnail-state').textContent = '';
                    }).catch(() => {
                        if (views.get(host) !== view || !item.isConnected) return;
                        missingSlots.add(slot); item.classList.add('is-missing'); item.querySelector('.image-node-result-thumbnail-state').textContent = '原图缺失';
                    });
                };
                view.thumbnailObserver?.disconnect();
                if (Observer) {
                    view.thumbnailObserver = new Observer(entries => {
                        for (const entry of entries) if (entry.isIntersecting) { view.thumbnailObserver.unobserve(entry.target); loadItem(entry.target); }
                    }, { root: view.grid, rootMargin: '32px' });
                    view.grid.querySelectorAll('[data-result-index]').forEach(item => view.thumbnailObserver.observe(item));
                } else view.grid.querySelectorAll('[data-result-index]').forEach(loadItem);
                surfaces?.openPopover(menuId, { element: host, trigger: status, close: hideGallery });
            }
            status.addEventListener('click', event => {
                event.stopPropagation();
                if (view.galleryOpen) hideGallery();
                else {
                    showGallery();
                    if (event.detail === 0) focusCurrentBatchThumbnail(view.grid);
                }
            });
            close.addEventListener('click', event => { event.stopPropagation(); hideGallery(); status.focus({ preventScroll: true }); });
            if (galleryOpen) showGallery({ restoring: true });
        }
        if (actions) host.append(actions.element);
        view.layerView = createSeedreamLayerView({ documentRef, metadata: layerMetadata, index, readOriginalAt, choose, showToast,
            extract: extractResultImage && ((slot, name) => extractResultImage(nodeId, assets[slot], name, slot)) });
        if (view.layerView) host.append(view.layerView.trigger);
        // Keep the controls over the previous image bounds until the new thumbnail decodes.
        if (sameBatch && previous.index !== index && !missing) syncNodeMediaAspect(node);
        onLayout(nodeId);
    }
    return { render };
}
