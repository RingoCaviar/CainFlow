// Animate the positioned surface once. Layout, focus and hit testing stay live.
export function bindParameterEntrance(panel, windowRef, state) {
    const preference = windowRef.matchMedia?.('(prefers-reduced-motion: reduce)');
    panel.style.transformOrigin = 'center top';
    let entrance;
    function settle() {
        entrance?.cancel();
        entrance = null;
    }
    function motionDisabled() {
        return (preference?.matches && state.panelMotionFollowsSystem !== false)
            || panel.ownerDocument.documentElement.classList.contains('animations-disabled');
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
        relocate(from, to) {
            if (motionDisabled() || panel.dataset.mode !== 'normal' || !panel.animate || panel.querySelector(':popover-open')) return;
            settle();
            // Switch at zero opacity. The editor and its focus stay intact.
            const old = `translate(${from.left - to.left}px, ${from.top - to.top}px)`;
            entrance = panel.animate([
                { transform: old, opacity: 1 },
                { transform: old, opacity: 0, offset: .5 },
                { transform: 'none', opacity: 0, offset: .5 },
                { transform: 'none', opacity: 1 }
            ], { duration: 150, easing: 'ease-in-out' });
            entrance.id = 'node-parameter-relocate';
            entrance.onfinish = event => {
                if (event.target === entrance) entrance = null;
            };
        },
        stopRelocation() {
            if (entrance?.id === 'node-parameter-relocate') settle();
        },
        play(surface = panel, placement = 'below', { keepFocusVisible = false } = {}) {
            settle();
            const menu = surface !== panel;
            if (motionDisabled() || (!menu && panel.dataset.mode !== 'normal') || !surface.animate) return;
            // Reopening during the CSS exit (for example, switching groups quickly)
            // must not keep the old display/overlay transitions alongside the entrance.
            for (const animation of surface.getAnimations()) {
                if (animation.transitionProperty) animation.cancel();
            }
            const above = placement === 'above';
            if (menu) surface.dataset.placement = placement;
            surface.style.transformOrigin = above ? 'center bottom' : 'center top';
            // Orthographic rotation keeps fields on the same horizontal grid.
            // A top-layer menu can already be flush with the viewport margin.
            let shift = 0;
            if (menu) {
                const edgeSpace = above ? windowRef.innerHeight - surface.offsetTop - surface.offsetHeight : surface.offsetTop;
                shift = Math.max(0, Math.min(4, edgeSpace - 12)) * (above ? 1 : -1);
            }
            const styles = windowRef.getComputedStyle(surface);
            const frames = menu ? [
                { transform: `translateY(${shift}px) var(--menu-fold-${above ? 'up' : 'down'})`, opacity: keepFocusVisible ? 1 : 0 },
                { offset: .65, opacity: 1 },
                { transform: 'none', opacity: 1 }
            ] : [{ transform: 'rotateX(-6deg) scaleY(.98)' }, { transform: 'none' }];
            entrance = surface.animate(frames, {
                duration: Number.parseFloat(styles.getPropertyValue(menu ? '--surface-menu-duration' : '--surface-panel-duration') || (menu ? '140' : '160')),
                easing: styles.getPropertyValue(menu ? '--menu-entry-easing' : '--surface-entry-easing').trim() || 'ease-out'
            });
            entrance.id = menu ? 'node-parameter-menu-entrance' : 'node-parameter-entrance';
            entrance.onfinish = event => {
                if (event.target === entrance) entrance = null;
            };
        }
    };
}
