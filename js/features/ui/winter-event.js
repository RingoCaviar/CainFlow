export const winterEvent = { enabled: false };
export const winterPreference = 'cainflow_winter_snow_enabled';
let pending = false;
let stopSnow = null;
let observing = false;

export async function updateWinterSnow(storage) {
    if (!winterEvent.enabled) return;
    const reduced = matchMedia('(prefers-reduced-motion: reduce)');
    if (!observing) {
        observing = true;
        const refresh = () => void updateWinterSnow(storage);
        document.addEventListener('visibilitychange', refresh);
        window.addEventListener('pageshow', refresh);
        reduced.addEventListener('change', refresh);
        const observer = new MutationObserver(refresh);
        observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
        observer.observe(document.body, { childList: true, attributes: true, attributeFilter: ['class'] });
        const canvas = document.getElementById('canvas-container');
        if (canvas) observer.observe(canvas, { attributes: true, attributeFilter: ['class'] });
    }
    const eligible = () => !document.hidden && !reduced.matches
        && storage.getItem(winterPreference) !== '0'
        && !document.documentElement.classList.contains('animations-disabled')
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
