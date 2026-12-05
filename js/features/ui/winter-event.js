export const winterEvent = { enabled: true };
let pending = false;
let stopSnow = null;
let observing = false;
let reducedMotion;

export async function updateWinterSnow() {
    if (!winterEvent.enabled) return;
    const reduced = reducedMotion ??= matchMedia('(prefers-reduced-motion: reduce)');
    if (!observing) {
        observing = true;
        const refresh = () => void updateWinterSnow();
        document.addEventListener('visibilitychange', refresh);
        window.addEventListener('pageshow', refresh);
        reduced.addEventListener('change', refresh);
        const observer = new MutationObserver(refresh);
        observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
        observer.observe(document.body, { childList: true, attributes: true, attributeFilter: ['class'] });
        const canvas = document.getElementById('canvas-container');
        if (canvas) observer.observe(canvas, { attributes: true, attributeFilter: ['class'] });
    }
    const motionClasses = document.documentElement.classList;
    const eligible = () => !document.hidden
        && !motionClasses.contains('animations-disabled')
        && (!reduced.matches || motionClasses.contains('panel-motion-ignore-system'))
        && !document.querySelector('.fullscreen-overlay, .canvas-performance-protected');
    if (!eligible()) {
        stopSnow?.();
        stopSnow = null;
        return;
    }
    if (stopSnow || pending) return;
    pending = true;
    try {
        const { startSnow } = await import('./winter-snow.js');
        if (eligible()) stopSnow = startSnow();
    } catch (error) {
        console.warn('冬日飘雪未能启动', error);
    } finally {
        pending = false;
    }
}
