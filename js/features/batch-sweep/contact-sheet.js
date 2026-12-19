import { batchSweepResults, confirmBatchSweepSelection, selectedBatchSweepAssets, updateBatchSweepReview } from './batch-sweep-selection.js';
import { getSurfaceCoordinator } from '../ui/surface-coordinator.js';

export function openBatchContactSheet(node, { pushHistory, scheduleSave, readResultAsset, createImageResultActions, onChange, opener, onRetry }) {
    const document = node.el.ownerDocument;
    const roundId = node.data.batchSweepRound?.id;
    if (!roundId || document.querySelector('.batch-contact-sheet[open]')) return;
    const round = () => node.data.batchSweepRound;
    const surfaces = getSurfaceCoordinator(document);
    const dialog = document.createElement('dialog'); dialog.className = 'dialog-style-1 batch-contact-sheet';
    dialog.setAttribute('aria-label', '挑图灯箱');
    const create = (tag, text = '') => { const element = document.createElement(tag); element.textContent = text; return element; };
    const button = (text, action) => { const control = create('button', text); control.type = 'button'; control.className = 'btn btn-secondary'; control.addEventListener('click', action); return control; };
    const heading = create('h2', '挑图灯箱');
    const header = create('header'); header.append(heading, button('关闭', () => dialog.close()));
    const toolbar = create('div'); toolbar.className = 'batch-contact-toolbar';
    const reviewSelection = create('div');
    const filter = create('select'); filter.className = 'ui-select'; filter.setAttribute('aria-label', '筛选实验结果');
    for (const [value, title] of [['all', '全部结果'], ['remaining', '未淘汰'], ['starred', '星标'], ['rejected', '已淘汰']]) {
        const option = create('option', title); option.value = value; filter.append(option);
    }
    const grid = create('section'); grid.className = 'batch-contact-grid';
    const status = create('p'); status.setAttribute('role', 'status');
    const draft = [...(round().selectedResultIds || [])];
    const imageCache = new Map();
    const missingAssets = new Set((node.data.mediaIntegrity?.missingItems || []).map(item => item.assetKey));
    const objectUrls = [];
    let comparison = false, zoomId = '';
    const compare = button('并排对比', () => { comparison = !comparison; zoomId = ''; render(); });
    const confirm = button('确认选图', () => {
        try {
            if (batchSweepResults(round()).some(result => draft.includes(result.id) && missingAssets.has(result.assetKey))) throw new Error('所选实验图片缺失，请重新挑选');
            const next = confirmBatchSweepSelection(round(), { roundId, resultIds: draft, confirmed: true });
            selectedBatchSweepAssets({ ...node, data: { ...node.data, batchSweepRound: next } });
            saveRound(next); dialog.close();
        } catch (error) { status.textContent = error.message; }
    });
    confirm.className = 'btn btn-primary';
    const resume = button('继续未完成组合', () => { dialog.close(); onRetry?.(); });
    function saveRound(next) {
        pushHistory(); node.data.batchSweepRound = next; node.refreshBatchSweep?.(); onChange?.(); scheduleSave();
    }
    function imageFor(result, imageElement) {
        const keys = node.data.mediaAssetKeys || [];
        const images = node.data.imageList || node.data.images || node.imageDataList || [];
        const value = images.length === keys.length ? images[keys.indexOf(result.assetKey)] : null;
        if (typeof value === 'string' && value) imageElement.src = value;
        else if (readResultAsset) {
            if (!imageCache.has(result.assetKey)) imageCache.set(result.assetKey, Promise.resolve(readResultAsset(result.assetKey)).then(asset => {
                if (typeof asset === 'string') return asset;
                if (asset instanceof Blob && dialog.open) { const url = URL.createObjectURL(asset); objectUrls.push(url); return url; }
                return null;
            }).catch(() => null));
            void imageCache.get(result.assetKey).then(url => {
                if (dialog.open && imageElement.isConnected && url) imageElement.src = url;
                if (dialog.open && !url && !missingAssets.has(result.assetKey)) {
                    missingAssets.add(result.assetKey);
                    render();
                }
            });
        }
    }
    function reviewAction(results, label) {
        if (!createImageResultActions || !results.length) return null;
        const isCurrent = () => dialog.open && node.el.isConnected && round()?.id === roundId && results.every(result =>
            batchSweepResults(round()).some(current => current.id === result.id && current.assetKey === result.assetKey));
        const action = createImageResultActions({
            name: label, sourceNodeId: node.id,
            isCurrent, beforeHandoff: () => dialog.close(),
            async readReviewBatch() {
                const captured = [];
                for (const result of results) {
                    const index = batchSweepResults(round()).findIndex(current => current.id === result.id);
                    const asset = await readResultAsset(result.assetKey);
                    const image = asset instanceof Blob ? await new Promise((resolve, reject) => {
                        const reader = new document.defaultView.FileReader();
                        reader.onload = () => resolve(reader.result);
                        reader.onerror = reject;
                        reader.readAsDataURL(asset);
                    }) : asset;
                    captured.push({ name: result.prompt, sourceNodeId: node.id, sourcePort: 'image',
                        sourceImageIndex: Math.max(index, 0), assetKey: result.assetKey, roundId, resultId: result.id, image });
                }
                return isCurrent() ? captured : [];
            }
        }, { compact: true });
        const review = action.element.querySelector('[data-result-action="review"]');
        if (review) review.textContent = label;
        return review;
    }
    function render() {
        if (round()?.id !== roundId) { status.textContent = '实验轮次已变化，请重新打开灯箱'; confirm.disabled = true; return; }
        const current = round();
        const disabled = node.isClone || node.executionMode === 'freeze' || node.el.classList.contains('running');
        resume.hidden = !onRetry || !current.combinations.some(item => ['waiting', 'running', 'cancelled', 'failed'].includes(item.status));
        resume.disabled = disabled;
        const stars = current.starredResultIds || [], rejected = current.rejectedResultIds || [];
        const results = batchSweepResults(current);
        reviewSelection.replaceChildren();
        const selected = draft.map(id => results.find(result => result.id === id));
        if (selected.length && selected.every(result => result?.assetKey && !missingAssets.has(result.assetKey))) {
            const review = reviewAction(selected, selected.length > 1 ? 'Agent 对比审图' : 'Agent 审图');
            if (review) reviewSelection.append(review);
        }
        let visible = results.filter(result => filter.value === 'starred' ? stars.includes(result.id) : filter.value === 'rejected' ? rejected.includes(result.id) : filter.value === 'remaining' ? !rejected.includes(result.id) : true);
        if (comparison) visible = draft.map(id => results.find(result => result.id === id)).filter(Boolean);
        if (zoomId) visible = results.filter(result => result.id === zoomId);
        const focus = document.activeElement?.dataset?.contactKey;
        grid.replaceChildren();
        grid.classList.toggle('is-comparison', comparison);
        grid.classList.toggle('is-zoomed', Boolean(zoomId));
        compare.textContent = comparison ? '返回网格' : '并排对比'; compare.disabled = !comparison && draft.length < 2;
        confirm.disabled = disabled || !draft.length;
        status.textContent = `已选 ${draft.length} 张图片 · ${results.filter(result => result.assetKey && !missingAssets.has(result.assetKey)).length} 张成功结果`;
        for (const result of visible) {
            const card = create('article'); card.className = 'batch-contact-card';
            card.classList.toggle('is-rejected', rejected.includes(result.id));
            const available = result.assetKey && !missingAssets.has(result.assetKey);
            if (available) {
                const image = create('img'); image.alt = result.prompt; imageFor(result, image);
                const enlarge = button('', () => { zoomId = zoomId ? '' : result.id; comparison = false; render(); }); enlarge.className = 'batch-contact-image';
                enlarge.setAttribute('aria-label', zoomId ? '返回网格' : '放大图片'); enlarge.append(image); card.append(enlarge);
            } else card.append(create('p', '缺失或失败的结果位置'));
            card.append(create('p', `${result.modelId} · ${result.prompt}`));
            const actions = create('div'); actions.className = 'batch-contact-actions';
            if (available) {
                const review = reviewAction([result], 'Agent 审图');
                if (review) actions.append(review);
            }
            const selection = create('input'); selection.type = 'checkbox'; selection.checked = draft.includes(result.id);
            selection.disabled = disabled || (!available && !selection.checked); selection.dataset.contactKey = `${result.id}:select`;
            selection.addEventListener('change', () => {
                if (selection.checked) draft.push(result.id); else draft.splice(draft.indexOf(result.id), 1);
                render();
            });
            const label = create('label', selection.checked ? `已选 ${draft.indexOf(result.id) + 1}` : '选图'); label.prepend(selection); actions.append(label);
            for (const [mark, ids, text] of [['starred', stars, '星标'], ['rejected', rejected, '淘汰']]) {
                const active = ids.includes(result.id);
                const action = button(active ? `取消${text}` : text, () => { saveRound(updateBatchSweepReview(round(), result.id, mark)); render(); });
                action.disabled = disabled || !available; action.dataset.contactKey = `${result.id}:${mark}`;
                action.setAttribute('aria-pressed', String(active)); actions.append(action);
            }
            card.append(actions); grid.append(card);
            const combination = current.combinations.find(item => item.results.some(member => member.id === result.id));
            if (onRetry && combination?.status === 'failed') {
                const retry = button('重试组合', () => { dialog.close(); onRetry([combination.id]); });
                retry.disabled = disabled; actions.append(retry);
            }
        }
        if (focus) [...grid.querySelectorAll('[data-contact-key]')].find(control => control.dataset.contactKey === focus)?.focus({ preventScroll: true });
    }
    filter.addEventListener('change', () => { comparison = false; zoomId = ''; render(); });
    toolbar.append(filter, compare, reviewSelection);
    const footer = create('footer'); footer.append(status, resume, confirm);
    dialog.append(header, toolbar, grid, footer);
    document.body.append(dialog);
    const unregisterEscape = surfaces?.registerEscape(dialog, () => dialog.close());
    dialog.addEventListener('close', () => { unregisterEscape?.(); objectUrls.forEach(url => URL.revokeObjectURL(url)); dialog.remove(); (opener?.isConnected ? opener : node.el.querySelector('[data-batch-contact-open]'))?.focus({ preventScroll: true }); }, { once: true });
    dialog.showModal(); render();
}
