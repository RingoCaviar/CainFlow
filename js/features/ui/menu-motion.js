// A new menu can take over immediately while an ordinary dismissal fades.
const pending = new WeakMap();

export function positionMenuAt(menu, left, top, placement) {
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
    menu.setAttribute('data-placement', placement);
    if (menu.hasAttribute?.('data-menu-positioning')) {
        // Commit the resting bounds and the chosen opening edge together.
        menu.getBoundingClientRect();
        menu.removeAttribute('data-menu-positioning');
    }
}

export function finishMenuExit(documentRef) {
    pending.get(documentRef)?.();
}

export function leaveMenu(menu, cleanup = () => menu.remove()) {
    if (!menu) return;
    if (!menu.getAnimations) { cleanup(); return; }
    if (menu.hasAttribute('data-menu-leaving')) return;
    const doc = menu.ownerDocument;
    finishMenuExit(doc);
    const wasInert = menu.inert;
    menu.inert = true;
    menu.dataset.menuLeaving = '';
    const fade = menu.getAnimations().find(animation => animation.transitionProperty === 'opacity');
    function finish() {
        if (pending.get(doc) !== finish) return;
        pending.delete(doc);
        cleanup();
        delete menu.dataset.menuLeaving;
        menu.inert = wasInert;
    }
    pending.set(doc, finish);
    if (fade) fade.finished.then(finish, finish);
    else finish();
}
