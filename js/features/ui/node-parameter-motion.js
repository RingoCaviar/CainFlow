// Animate the positioned surface once. Layout, focus and hit testing stay live.
export function bindParameterEntrance(panel, windowRef, state) {
    const preference = windowRef.matchMedia?.('(prefers-reduced-motion: reduce)');
    panel.style.transformOrigin = 'center top';
    let entrance;
    function settle() {
        entrance?.cancel();
        entrance = null;
    }
    for (const event of ['pointerdown', 'keydown', 'wheel']) {
        panel.addEventListener(event, settle, { capture: true, passive: true });
    }
    windowRef.addEventListener('resize', settle);
    preference?.addEventListener('change', event => {
        if (event.matches && state.panelMotionFollowsSystem !== false) settle();
    });
    return {
        settle,
        play(surface = panel, placement = 'below') {
            settle();
            const menu = surface !== panel;
            if ((preference?.matches && state.panelMotionFollowsSystem !== false) || panel.ownerDocument.documentElement.classList.contains('animations-disabled')
                || (!menu && panel.dataset.mode !== 'normal') || !surface.animate) return;
            const above = placement === 'above';
            surface.style.transformOrigin = above ? 'center bottom' : 'center top';
            // Orthographic rotation keeps fields on the same horizontal grid.
            // A top-layer menu can already be flush with the viewport margin.
            let shift = 0;
            if (menu) {
                const edgeSpace = above ? windowRef.innerHeight - surface.offsetTop - surface.offsetHeight : surface.offsetTop;
                shift = Math.max(0, Math.min(4, edgeSpace - 12)) * (above ? 1 : -1);
            }
            const start = menu
                ? `translateY(${shift}px) rotateX(${above ? 4 : -4}deg) scaleY(.98)`
                : 'rotateX(-6deg) scaleY(.98)';
            entrance = surface.animate([
                { transform: start },
                { transform: 'none' }
            ], { duration: menu ? 140 : 160, easing: 'cubic-bezier(0.2, 0, 0, 1)' });
            entrance.id = menu ? 'node-parameter-menu-entrance' : 'node-parameter-entrance';
            entrance.onfinish = event => {
                if (event.target === entrance) entrance = null;
            };
        }
    };
}
