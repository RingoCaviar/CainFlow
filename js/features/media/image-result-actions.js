import { prependMenuIcon } from '../ui/context-menu-icons.js';
import { getSurfaceCoordinator } from '../ui/surface-coordinator.js';
import { leaveMenu, positionMenuAt } from '../ui/menu-motion.js';

let menuSequence = 0;

// Every surface supplies a fixed original and a liveness check, never a "latest result" lookup.
export function createImageResultActions({ documentRef, source, getWorkflowId, openPreview, prepareReference,
    downloadImage, copyImage, showToast = () => {}, disabled = false, compact = false }) {
    const element = documentRef.createElement('div'); element.className = 'image-result-actions';
    element.setAttribute('role', 'toolbar'); element.setAttribute('aria-label', '图片结果操作');
    const canReview = Boolean(prepareReference && (source.sourceNodeId || source.historyId || source.runId || source.readReviewBatch));
    const labels = compact
        ? { ...(canReview && (source.readReviewBatch || source.resultId) && { review: 'Agent 审图' }), download: '下载', ...(copyImage && { copy: '复制图片' }) }
        : { preview: '放大', reference: '交给助手', download: '下载' };
    const buttons = new Map();
    const current = workflowId => getWorkflowId() === workflowId && source.isCurrent() !== false;
    const execute = async action => {
        const workflowId = getWorkflowId();
        if (disabled || !current(workflowId)) return;
        const button = buttons.get(action);
        if (button?.dataset.resultBusy === '1') return;
        if (button) { button.disabled = true; button.dataset.resultBusy = '1'; button.setAttribute('aria-busy', 'true'); }
        try {
            if (action === 'review' && source.readReviewBatch) {
                const batch = await source.readReviewBatch();
                if (!current(workflowId)) return;
                if (!batch?.length || batch.some(item => !/^data:image\//i.test(item.image || ''))) throw new Error('所选原图不可用，请重新选择。');
                source.beforeHandoff?.();
                for (const item of batch) await prepareReference({ ...item, workflowId }, { review: true });
                return;
            }
            const image = await source.readOriginal();
            if (!current(workflowId)) return;
            if (!/^data:image\//i.test(image || '')) throw new Error('原图不可用，请先恢复原图。');
            if (action === 'preview') {
                const batch = await source.readPreviewBatch?.(image);
                if (!current(workflowId)) return;
                await openPreview(image, () => {
                    if (!current(workflowId)) return;
                    if (source.restoreFocus) source.restoreFocus();
                    else if (button?.isConnected && !button.closest('[inert]')) button.focus({ preventScroll: true });
                }, batch);
            } else if (action === 'reference' || action === 'review') {
                source.beforeHandoff?.();
                await prepareReference({ workflowId, image, assetKey: source.assetKey, historyId: source.historyId, name: source.name,
                    sourceNodeId: source.sourceNodeId, sourcePort: source.sourcePort, sourceImageIndex: source.sourceImageIndex,
                    ...(source.historyVersion && { historyVersion: source.historyVersion }), runId: source.runId,
                    historyPrompt: source.historyPrompt, historyModel: source.historyModel,
                    roundId: source.roundId, resultId: source.resultId }, action === 'review' ? { review: true } : undefined);
            } else if (action === 'download') await downloadImage(image, source);
            else if (action === 'copy') await copyImage(image);
        } catch (error) {
            if (current(workflowId)) showToast(error.message || '图片操作失败', 'warning');
        } finally {
            if (button) {
                delete button.dataset.resultBusy; button.removeAttribute('aria-busy');
                if (button.isConnected) button.disabled = disabled || button.dataset.runningLockApplied === '1' || button.dataset.cloneLocked === '1';
            }
        }
    };
    for (const [action, label] of Object.entries(labels)) {
        const button = documentRef.createElement('button'); button.type = 'button'; button.textContent = label;
        button.dataset.resultAction = action; button.dataset.nodeReadAction = 'true'; button.disabled = disabled;
        button.addEventListener('click', event => { event.stopPropagation(); void execute(action); });
        buttons.set(action, button); element.append(button);
    }
    if ((copyImage || canReview) && !compact) {
        const trigger = documentRef.createElement('button'); trigger.type = 'button'; trigger.textContent = '更多';
        trigger.dataset.resultAction = 'more'; trigger.dataset.nodeReadAction = 'true'; trigger.disabled = disabled;
        trigger.setAttribute('aria-haspopup', 'menu'); trigger.setAttribute('aria-expanded', 'false');
        const surfaces = getSurfaceCoordinator(documentRef), menuId = `image-result-actions-${++menuSequence}`;
        let menu;
        const close = () => { leaveMenu(menu); menu = null; trigger.setAttribute('aria-expanded', 'false'); surfaces?.forgetPopover(menuId); };
        trigger.addEventListener('click', event => {
            event.stopPropagation();
            if (menu) { close(); return; }
            menu = documentRef.createElement('div'); menu.className = 'context-menu image-result-menu'; menu.setAttribute('role', 'menu');
            for (const [action, label] of [...(copyImage ? [['copy', '复制图片']] : []), ...(canReview ? [['review', 'Agent 审图']] : [])]) {
                const item = documentRef.createElement('button'); item.type = 'button'; item.className = 'context-menu-item';
                item.textContent = label;
                prependMenuIcon(item, action); item.setAttribute('role', 'menuitem'); item.dataset.resultAction = action;
                item.addEventListener('click', event => { event.stopPropagation(); close(); void execute(action); }); menu.append(item);
            }
            menu.dataset.menuPositioning = '';
            documentRef.body.append(menu);
            const rect = trigger.getBoundingClientRect(), view = documentRef.defaultView;
            const above = rect.top > menu.offsetHeight + 12;
            const left = Math.max(6, Math.min(rect.right - 170, view.innerWidth - 176));
            const top = Math.max(6, above ? rect.top - menu.offsetHeight - 6 : Math.min(rect.bottom + 6, view.innerHeight - menu.offsetHeight - 6));
            positionMenuAt(menu, left, top, above ? 'above' : 'below');
            trigger.setAttribute('aria-expanded', 'true');
            surfaces?.openPopover(menuId, { element: menu, trigger, owner: element.closest('#prompt-agent-panel, #history-preview-modal, .fullscreen-overlay'), close });
            menu.addEventListener('keydown', event => {
                if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); trigger.focus(); }
                else if (event.key === 'Tab') close();
            });
            menu.querySelector('button')?.focus();
        });
        element.append(trigger);
    }
    return { element, execute };
}
