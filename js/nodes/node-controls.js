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
    const selector = 'input, select, textarea, button:not(.node-run-cancel-btn, [data-parameter-group-toggle], [data-node-read-action])';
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
            delete control.dataset.runningLockApplied;
            delete control.dataset.runningLockPrevDisabled;
        }
    }
}
