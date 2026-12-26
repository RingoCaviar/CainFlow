import { getSeedreamProfile, imageVariantId } from '../features/execution/seedream.js';
import { normalizeImageList } from '../features/execution/execution-data-utils.js';
import { isOriginalFileImport, isOriginalFileUrl } from '../features/workflow/file-import.js';
import { getImageOutputAssets } from './image-output-projection.js';
import { projectImageReferences } from './image-reference-projection.js';
import { isMultiConnectionInput, REFERENCE_IMAGES_PORT, REFERENCE_IMAGE_NODE_TYPES } from './reference-image-ports.js';
import { getGenerationNodeInputConnectionPolicy } from './generation-input-projection.js';
import { getImageDescription } from '../features/execution/reference-image-description.js';
import { resolveImageGenerationInputContract } from './universal-input-policy.js';


// A disposable projection of connections and existing outputs, never an attachment store.
export function createImageReferenceOverview({ state, documentRef, getCachedOutputValue,
    createThumbnail = async source => source, readSourceImages = async () => [], readAsset = null, openPreview = () => {},
    focusNode = () => {}, getWorkflowId = () => '', showToast = () => {}, onLayout = () => {},
    moveSource = () => false, disconnectSource = () => false }) {
    const views = new WeakMap();
    const assetsOf = getImageOutputAssets;
    const getPreviewOutput = (source, port) => port === 'image' && isOriginalFileImport(source)
        ? source.originalImagePreviewUrl : getCachedOutputValue(source, port);
    const sameList = (left, right) => left.length === right.length && left.every((value, index) => value === right[index]);
    const button = (label, action, disabled) => {
        const control = documentRef.createElement('button');
        control.type = 'button'; control.textContent = label; control.disabled = disabled;
        control.dataset.nodeReadAction = 'true';
        control.addEventListener('click', event => { event.stopPropagation(); action(control); });
        return control;
    };
    const connectionButton = (label, action, disabled, className) => {
        const control = button(label, action, disabled);
        delete control.dataset.nodeReadAction;
        control.dataset.nodeConnectionAction = 'true'; control.className = className;
        return control;
    };

    function render(nodeId) {
        const target = state.nodes.get(nodeId);
        if (!REFERENCE_IMAGE_NODE_TYPES.has(target?.type)) return;
        const container = target.parameterRoot?.querySelector('.image-reference-sources')
            || target.el?.querySelector('.image-reference-sources');
        if (!container) return;
        let view = views.get(container);
        if (!view) {
            view = { groups: [], revision: 0 };
            views.set(container, view);
            if (!Array.isArray(target.el._cleanupFns)) target.el._cleanupFns = [];
            target.el._cleanupFns.push(() => {
                view.stopThumbnails?.();
                views.delete(container);
            });
        }
        const disabled = state.runningNodeIds?.has(nodeId) === true || ['waiting', 'running'].includes(target.runStatus)
            || target.el?.classList.contains('running') === true;
        const contract = target.type === 'ImageGenerate' ? resolveImageGenerationInputContract(state, target) : null;
        const maxReferences = contract && !contract.error ? contract.maxReferences : null;
        const supported = contract && !contract.error
            ? contract.supportsReferences && maxReferences !== 0
            : getGenerationNodeInputConnectionPolicy(target, REFERENCE_IMAGES_PORT)?.supported !== false;
        const connections = state.connections.filter(edge => edge.to.nodeId === nodeId && isMultiConnectionInput(target.type, edge.to.port));
        const projection = projectImageReferences({ state, targetId: nodeId, connections, getOutput: getPreviewOutput });
        const groups = projection.groups.map(group => {
            const downstreamIds = [...new Set(state.connections.filter(edge => edge.from.nodeId === group.source?.id).map(edge => edge.to.nodeId))];
            return { ...group, downstreamIds,
                descriptions: Array.from({ length: Math.max(1, group.count) }, (_, index) => getImageDescription(group.source, index)),
                downstreamRunning: downstreamIds.some(id => state.runningNodeIds?.has(id) || ['waiting', 'running'].includes(state.nodes.get(id)?.runStatus))
            };
        });
        const overview = container.closest('.image-reference-overview');
        const hidden = groups.length === 0 && target.type !== 'ECommerceImageSet';
        if (overview && overview.hidden !== hidden) overview.hidden = hidden;
        if (view.disabled === disabled && view.supported === supported && view.maxReferences === maxReferences
            && view.groups.length === groups.length && groups.every((group, index) => {
            const old = view.groups[index];
            return old.connection.id === group.connection.id && old.source === group.source && old.name === group.name
                && old.count === group.count && old.missing === group.missing && old.enabled === group.enabled
                && old.running === group.running && old.remote === group.remote && old.thumbnail === group.thumbnail
                && old.downstreamRunning === group.downstreamRunning
                && sameList(old.descriptions, group.descriptions) && sameList(old.downstreamIds, group.downstreamIds)
                && sameList(old.missingPositions, group.missingPositions)
                && sameList(old.images, group.images) && sameList(old.assets, group.assets);
        })) return;
        view.stopThumbnails?.();
        view.drag = null;
        view.groups = groups; view.disabled = disabled; view.supported = supported; view.maxReferences = maxReferences; view.revision += 1;
        const revision = view.revision;
        const previousGallery = container.querySelector('.image-reference-grid');
        const scrollTop = previousGallery?.scrollTop || 0;
        const scrollLeft = previousGallery?.scrollLeft || 0;
        container.replaceChildren();
        if (!groups.length) { container.textContent = '连接参考图来源后，在此核对图片与输入顺序。'; onLayout(nodeId); return; }
        const capacity = supported && Number.isFinite(maxReferences) ? `参考图 ${projection.count} / ${maxReferences} 张` : '';
        if (!supported || projection.count > (maxReferences ?? Infinity)) {
            const notice = documentRef.createElement('div');
            notice.className = 'image-reference-capacity';
            notice.textContent = supported
                ? `${capacity} · 已超出当前模型上限`
                : (target.type === 'VideoGenerate' ? '当前视频模型不支持参考图。' : '当前模型不支持参考图。');
            container.append(notice);
        }
        const gallery = documentRef.createElement('div'); gallery.className = 'image-reference-grid';
        gallery.setAttribute('role', 'group');
        gallery.setAttribute('aria-label', `${capacity || '参考图'}，拖动缩略图调整来源顺序，图片较多时可滚动`);
        if (capacity) gallery.title = capacity;
        gallery.tabIndex = 0;
        let galleryObserver, updatePaging;
        if (target.type === 'ImageGenerate') {
            const strip = documentRef.createElement('div');
            strip.className = 'image-reference-strip';
            const caption = documentRef.createElement('span');
            caption.className = 'image-reference-caption';
            caption.textContent = '参考图';
            const count = documentRef.createElement('small');
            count.textContent = projection.count + ' 张';
            caption.append(count);
            const nav = documentRef.createElement('div');
            nav.className = 'image-reference-paging';
            const page = direction => gallery.scrollBy({ left: direction * (gallery.clientWidth + parseFloat(getComputedStyle(gallery).columnGap || 0)) });
            const previous = button('上一组参考图', () => page(-1), false);
            const next = button('下一组参考图', () => page(1), false);
            for (const control of [previous, next]) {
                control.setAttribute('aria-label', control.textContent);
                control.textContent = '';
                nav.append(control);
            }
            updatePaging = () => {
                if (!gallery.clientWidth) return;
                // Test the space available without arrows so a wider panel can reclaim it.
                const pagingWidth = nav.hidden ? 0 : nav.offsetWidth + parseFloat(getComputedStyle(strip).columnGap);
                nav.hidden = gallery.scrollWidth <= gallery.clientWidth + pagingWidth + 1;
                previous.disabled = gallery.scrollLeft <= 1;
                next.disabled = gallery.scrollLeft + gallery.clientWidth >= gallery.scrollWidth - 1;
            };
            nav.hidden = true;
            strip.append(caption, gallery, nav);
            container.append(strip);
            gallery.addEventListener('scroll', updatePaging, { passive: true });
            if (documentRef.defaultView?.ResizeObserver) {
                galleryObserver = new documentRef.defaultView.ResizeObserver(updatePaging);
                galleryObserver.observe(gallery);
            }
        } else container.append(gallery);
        const pendingThumbnails = new Map();
        const Observer = documentRef.defaultView?.IntersectionObserver;
        let thumbnailObserver = null;
        view.stopThumbnails = () => { thumbnailObserver?.disconnect(); galleryObserver?.disconnect(); pendingThumbnails.clear(); };
        const watchThumbnail = (control, image, source) => {
            if (!Observer) {
                // Native lazy images are the fallback; do not eagerly create
                // a mipmap for every source when visibility observation is absent.
                if (typeof source === 'string') image.src = source;
                else void source().then(src => { if (image.isConnected) image.src = src; }).catch(() => image.remove());
                return;
            }
            pendingThumbnails.set(control, () => {
                void Promise.resolve().then(() => typeof source === 'function' ? source() : source).then(createThumbnail).then(src => {
                    if (views.get(container) === view && view.revision === revision && image.isConnected) image.src = src;
                }).catch(() => { image.remove(); });
            });
            if (!thumbnailObserver) {
                thumbnailObserver = new Observer(entries => {
                    if (views.get(container) !== view || view.revision !== revision) return;
                    for (const entry of entries) {
                        // An editor parked in the hidden store has no layout.
                        if (!entry.isIntersecting || !gallery.getClientRects().length || !entry.target.getClientRects().length) continue;
                        const load = pendingThumbnails.get(entry.target);
                        if (!load) continue;
                        pendingThumbnails.delete(entry.target);
                        thumbnailObserver.unobserve(entry.target);
                        load();
                    }
                }, { root: gallery, rootMargin: '32px 0px', threshold: 0 });
            }
            thumbnailObserver.observe(control);
        };
        const slots = new Map(projection.slots.map(slot => [`${slot.connection.id}:${slot.index}`, slot]));
        const moveLocked = disabled || groups.some(group => group.running);
        const mutate = (operation, connectionId, focusSelector = '.image-reference-thumbnail:not(:disabled)') => {
            if (state.nodes.get(nodeId) !== target) return;
            try {
                if (!operation()) { showToast('当前不能修改来源连接，请检查运行状态。', 'warning'); return; }
                render(nodeId);
                const row = [...container.querySelectorAll('.image-reference-group')].find(item => item.dataset.referenceConnection === connectionId);
                const editor = target.parameterRoot || target.el;
                const control = row?.querySelector(focusSelector) || row?.querySelector('.image-reference-disconnect:not(:disabled)')
                    || container.querySelector('.image-reference-thumbnail:not(:disabled), .image-reference-disconnect:not(:disabled)')
                    || [...editor.querySelectorAll('textarea, summary, .node-select-trigger, select:not(.node-select-native)')]
                        .find(field => !field.disabled && field.checkVisibility());
                const grid = control?.closest('.image-reference-grid');
                if (grid) {
                    const bounds = grid.getBoundingClientRect(), rect = control.getBoundingClientRect();
                    if (rect.left < bounds.left) grid.scrollLeft -= bounds.left - rect.left + 2;
                    else if (rect.right > bounds.right) grid.scrollLeft += rect.right - bounds.right + 2;
                    if (rect.top < bounds.top) grid.scrollTop -= bounds.top - rect.top + 2;
                    else if (rect.bottom > bounds.bottom) grid.scrollTop += rect.bottom - bounds.bottom + 2;
                }
                control?.focus({ preventScroll: true });
            } catch (error) { showToast(error.message || '来源连接修改失败', 'warning'); }
        };
        const clearDrag = () => {
            view.drag = null;
            gallery.querySelectorAll('.is-dragging, .is-drop-target').forEach(row => row.classList.remove('is-dragging', 'is-drop-target'));
        };
        for (const [groupIndex, group] of groups.entries()) {
            const row = documentRef.createElement('div'); row.className = `image-reference-group${group.count === 1 ? ' image-reference-single' : group.count > 1 ? ' image-reference-batch' : ''}`;
            row.dataset.referenceConnection = group.connection.id;
            row.dataset.enabled = String(group.enabled);
            row.setAttribute('role', 'group'); row.setAttribute('aria-label', `${group.name} · ${group.count} 张`);
            row.addEventListener('dragstart', event => {
                if (moveLocked || groups.length < 2 || event.target.closest('.image-reference-disconnect')) { event.preventDefault(); return; }
                event.stopPropagation();
                view.drag = { workflowId: getWorkflowId(), target, connectionId: group.connection.id, groupIndex };
                event.dataTransfer?.setData('application/x-cainflow-reference', group.connection.id);
                if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
                row.classList.add('is-dragging');
            });
            row.addEventListener('dragend', clearDrag);
            row.addEventListener('dragover', event => {
                if (!view.drag || moveLocked) return;
                event.preventDefault(); event.stopPropagation();
                if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
                gallery.querySelectorAll('.is-drop-target').forEach(other => other.classList.remove('is-drop-target'));
                if (view.drag.connectionId !== group.connection.id) {
                    row.dataset.dropSide = view.drag.groupIndex < groupIndex ? 'after' : 'before';
                    row.classList.add('is-drop-target');
                }
            });
            row.addEventListener('dragleave', event => { if (!row.contains(event.relatedTarget)) row.classList.remove('is-drop-target'); });
            row.addEventListener('drop', event => {
                if (!view.drag) return;
                event.preventDefault(); event.stopPropagation();
                const pending = view.drag; clearDrag();
                if (moveLocked || pending.workflowId !== getWorkflowId() || pending.target !== state.nodes.get(nodeId) || pending.connectionId === group.connection.id) return;
                mutate(() => moveSource(nodeId, pending.connectionId, group.connection.id), pending.connectionId);
            });
            const disconnectLocked = disabled || group.running;
            const disconnect = () => {
                if (disconnectLocked) return;
                const next = groups[groupIndex + 1] || groups[groupIndex - 1];
                mutate(() => disconnectSource(nodeId, group.connection.id), next?.connection.id);
            };
            row.addEventListener('keydown', event => {
                if (event.target.closest('.image-reference-disconnect')) return;
                if (event.key === 'Delete') { event.preventDefault(); event.stopPropagation(); disconnect(); }
                else if (event.altKey && ['ArrowLeft', 'ArrowRight'].includes(event.key)) {
                    event.preventDefault(); event.stopPropagation();
                    const neighbor = groups[groupIndex + (event.key === 'ArrowLeft' ? -1 : 1)];
                    if (!moveLocked && neighbor) mutate(() => moveSource(nodeId, group.connection.id, neighbor.connection.id), group.connection.id);
                } else if (event.altKey && event.key === 'Enter' && group.source) {
                    event.preventDefault(); event.stopPropagation(); focusNode(group.source.id);
                }
            });
            const strip = documentRef.createElement('div'); strip.className = 'image-reference-thumbnails';
            let sourceImages;
            for (let index = 0; index < Math.max(1, group.count); index += 1) {
                const empty = group.count === 0;
                const number = supported ? slots.get(`${group.connection.id}:${index}`)?.number : undefined;
                const label = `${number ? `参考图 ${number}` : !supported ? '当前模型不使用此参考图' : group.running ? '来源运行中' : empty ? '等待来源输出' : '已停用来源'}，来自${group.name}${empty ? '' : `，源批次第 ${index + 1} 张`}`;
                const asset = group.assets[index], original = group.images[index];
                const localOriginal = isOriginalFileUrl(original);
                const missing = group.missingPositions.includes(index);
                const tile = documentRef.createElement('div'); tile.className = 'image-reference-item image-reference-drag';
                tile.draggable = !moveLocked && groups.length > 1;
                tile.dataset.reorderDisabled = String(moveLocked);
                const preview = button('', async control => {
                    if (empty) { if (group.source) focusNode(group.source.id); return; }
                    control.focus();
                    const workflowId = getWorkflowId();
                    try {
                        const durable = readAsset && group.assets.length && group.assets.every(key => key.startsWith('media:'));
                        const images = group.remote || localOriginal ? group.images.slice() : durable ? await Promise.all(group.assets.map(key => readAsset(key).catch(() => '')))
                            : await readSourceImages(group.source.id);
                        if (!durable && images.length !== group.count) throw new Error('原图批次不完整，请定位来源恢复。');
                        if (getWorkflowId() !== workflowId || state.nodes.get(nodeId) !== target || state.nodes.get(group.source.id) !== group.source
                            || !state.connections.includes(group.connection) || documentRef.querySelector('.fullscreen-overlay')
                            || state.runningNodeIds?.has(group.source.id) || group.source.runStatus === 'waiting') return;
                        const currentAsset = assetsOf(group.source)[index];
                        const currentImage = normalizeImageList(getPreviewOutput(group.source, group.connection.from.port))[index];
                        if ((asset && asset !== currentAsset) || (!asset && original !== currentImage)) throw new Error('来源图片已改变，请重新查看。');
                        if (!images[index]) throw new Error('原图缺失，请定位来源恢复。');
                        render(nodeId);
                        const complete = images.every(Boolean);
                        const selected = state.models?.find(model => model.id === (target.apiConfigId || target.data?.apiConfigId));
                        const selectedProfile = () => resolveImageGenerationInputContract(state, target).protocolId === 'seedream'
                            ? getSeedreamProfile(imageVariantId(selected, 'seedream')) : undefined;
                        const version = target.type === 'ImageGenerate' ? selectedProfile() : undefined;
                        const canAnnotate = version && version.label !== '4.0';
                        const reference = canAnnotate ? {
                            target, source: group.source, connection: group.connection, count: group.count,
                            isCurrent: () => getWorkflowId() === workflowId && state.nodes.get(nodeId) === target &&
                                state.nodes.get(group.source.id) === group.source && state.connections.includes(group.connection) &&
                                !state.runningNodeIds?.has(nodeId) && !state.runningNodeIds?.has(group.source.id) &&
                                (target.apiConfigId || target.data?.apiConfigId) === selected.id && selectedProfile() === version &&
                                sameList(group.assets, assetsOf(group.source)) &&
                                (group.assets.length > 0 || sameList(group.images, normalizeImageList(getPreviewOutput(group.source, group.connection.from.port))))
                        } : undefined;
                        const focusThumbnail = () => {
                            if (getWorkflowId() !== workflowId || state.nodes.get(nodeId) !== target) return;
                            const focused = documentRef.activeElement;
                            if (focused && focused !== documentRef.body && !container.contains(focused)) return;
                            const row = [...container.querySelectorAll('.image-reference-group')].find(item => item.dataset.referenceConnection === group.connection.id);
                            const current = [...(row?.querySelectorAll('[data-source-image-index]') || [])].find(item => Number(item.dataset.sourceImageIndex) === index);
                            if (current?.checkVisibility() && !current.disabled && !current.closest('[inert]')) current.focus({ preventScroll: true });
                        };
                        // Reading originals can rebuild the row before the preview captures its opener.
                        if (!control.isConnected) focusThumbnail();
                        await openPreview(complete ? images : [images[index]], complete ? index : 0, () => {
                            documentRef.defaultView.requestAnimationFrame(focusThumbnail);
                        }, reference);
                    } catch (error) {
                        if (getWorkflowId() === workflowId && state.nodes.get(nodeId) === target) showToast(error.message || '原图不可用', 'warning');
                    }
                }, disabled || group.running || missing || (!empty && !asset && !original));
                preview.className = 'image-reference-thumbnail';
                if (number) preview.dataset.referenceNumber = String(number);
                if (!empty) preview.dataset.sourceImageIndex = String(index);
                preview.setAttribute('aria-label', label);
                preview.setAttribute('aria-keyshortcuts', 'Alt+ArrowLeft Alt+ArrowRight Delete Alt+Enter');
                preview.title = `${label}\n拖动排序；Alt+←/→调整来源顺序；Delete断开来源；Alt+Enter定位来源`;
                preview.innerHTML = '<svg class="image-reference-placeholder" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8" cy="8" r="1.5"/><path d="m3 17 6-6 5 5 3-3 4 4"/></svg>';
                const image = documentRef.createElement('img'); image.alt = ''; image.loading = 'lazy'; image.decoding = 'async'; image.draggable = false;
                image.addEventListener('load', () => preview.querySelector('.image-reference-placeholder')?.remove(), { once: true });
                image.addEventListener('error', () => image.remove(), { once: true });
                const thumbnail = missing || group.running || empty ? '' : /^data:image\//i.test(original || '') ? original : (group.count === 1 ? group.thumbnail : '');
                if (localOriginal && !missing && !group.running) {
                    image.src = original;
                    preview.append(image);
                } else if (thumbnail) {
                    preview.append(image);
                    watchThumbnail(preview, image, thumbnail);
                } else if (!empty && !missing && !group.running && !group.remote) {
                    preview.append(image);
                    watchThumbnail(preview, image, () => asset?.startsWith('media:') && readAsset ? readAsset(asset)
                        : (sourceImages ||= readSourceImages(group.source.id)).then(images => images[index]));
                }
                if (number) {
                    const badge = documentRef.createElement('span'); badge.className = 'image-reference-number'; badge.textContent = String(number); badge.setAttribute('aria-hidden', 'true'); preview.append(badge);
                }
                if (missing || group.running || empty) {
                    const hint = documentRef.createElement('small'); hint.textContent = group.running ? '运行中' : missing ? '缺图' : '待输出'; preview.append(hint);
                }
                const remove = connectionButton('', disconnect, disconnectLocked, 'image-reference-disconnect');
                remove.setAttribute('aria-label', `断开参考来源：${group.name}${group.count > 1 ? `（整组 ${group.count} 张）` : ''}`); remove.title = remove.getAttribute('aria-label');
                remove.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>';
                tile.append(preview, remove); strip.append(tile);
            }
            row.append(strip);
            gallery.append(row);
        }
        // Restore scroll and keyboard focus against the final width, including the paging buttons.
        updatePaging?.();
        gallery.scrollTop = scrollTop;
        gallery.scrollLeft = scrollLeft;
        onLayout(nodeId);
    }

    function refreshSource(sourceNodeId) {
        const targets = new Set(state.connections.filter(c => c.from.nodeId === sourceNodeId && c.to.port === REFERENCE_IMAGES_PORT).map(c => c.to.nodeId));
        if (REFERENCE_IMAGE_NODE_TYPES.has(state.nodes.get(sourceNodeId)?.type)) targets.add(sourceNodeId);
        targets.forEach(render);
    }
    return { render, refreshSource };
}
