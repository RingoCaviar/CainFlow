import { canEnableNodeFreeze, isNodeFrozen, supportsNodeFreeze } from './execution-mode.js';

export function syncNodeFreezeButton(node) {
    const button = node?.el?.querySelector?.('.node-mode-freeze-btn');
    if (!button) return;
    const supported = supportsNodeFreeze(node.type);
    const frozen = isNodeFrozen(node);
    const eligibility = frozen ? { ok: true } : canEnableNodeFreeze(node);
    button.classList.toggle('hidden', !supported);
    button.disabled = !supported || !eligibility.ok || button.dataset?.runningLockApplied === '1';
    button.classList.toggle('is-active', frozen);
    button.setAttribute('aria-pressed', String(frozen));
    button.title = frozen ? '解除结果锁定 (L)' : (eligibility.ok ? '锁定结果 (L)' : eligibility.reason);
}

// These elements belong to the node even when a layout moves them outside its form.
const movableRoots = new WeakMap();

export function setNodeMovableControlRoots(node, ...roots) {
    if (roots.length) movableRoots.set(node, roots.filter(Boolean));
    else movableRoots.delete(node);
}

export function getNodeControlRoots(node) {
    return [...new Set([node?.parameterRoot, node?.el, ...(movableRoots.get(node) || [])].filter(Boolean))];
}

export function collectNodeControls(roots, selector) {
    const controls = new Set();
    for (const root of roots) {
        if (root.matches?.(selector)) controls.add(root);
        for (const control of root.querySelectorAll?.(selector) || []) controls.add(control);
    }
    return controls;
}

export function setNodeRunningLock(node, locked) {
    if (!node?.el) return;
    node.el.classList.toggle('running-locked', locked);
    const selector = 'input:not([data-node-read-action]), select, textarea, button:not(.node-run-cancel-btn, [data-parameter-group-toggle], [data-node-read-action])';
    for (const control of collectNodeControls(getNodeControlRoots(node), selector)) {
        if (node.type === 'ECommerceImageSet' && control.closest('.commerce-image-set-settings, .commerce-image-set-footer')) continue;
        if (locked) {
            if (control.dataset.runningLockApplied !== '1') {
                control.dataset.runningLockApplied = '1';
                control.dataset.runningLockPrevDisabled = control.disabled ? '1' : '0';
            }
            control.disabled = true;
        } else if (control.dataset.runningLockApplied === '1') {
            control.disabled = control.dataset.runningLockPrevDisabled === '1';
            if (node.type === 'VideoGenerate' && !node.isClone) {
                // The task can become recoverable while the node is locked.
                if (control.id === node.id + '-resume-video') control.disabled = !node.data?.videoId?.trim();
                if (control.id === node.id + '-download-video') control.disabled = !node.data?.videoUrl;
            }
            delete control.dataset.runningLockApplied;
            delete control.dataset.runningLockPrevDisabled;
        }
    }
    // The pre-run disabled state may refer to a previous or missing result.
    if (!locked) syncNodeFreezeButton(node);
}
