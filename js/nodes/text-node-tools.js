// A selection can contain many text cards. Read all geometry before placing
// any toolbar so clamping one card never forces layout for the next one.
const batches = new WeakMap();

function getPlacementBatch(doc) {
    if (batches.has(doc)) return batches.get(doc);
    const pending = new Set();
    let frame = null;
    const flush = () => {
        frame = null;
        const navigation = doc.getElementById('canvas-navigation');
        const nav = navigation?.checkVisibility() ? navigation.getBoundingClientRect() : null;
        const placements = [];
        for (const measure of pending) {
            const placement = measure(nav);
            if (placement) placements.push(placement);
        }
        pending.clear();
        for (const { tools, transform, left, top } of placements) {
            tools.style.transform = transform;
            tools.style.left = left;
            tools.style.top = top;
        }
    };
    const batch = {
        add(measure) {
            pending.add(measure);
            frame ??= doc.defaultView.requestAnimationFrame(flush);
        },
        remove(measure) {
            pending.delete(measure);
            if (!pending.size && frame !== null) {
                doc.defaultView.cancelAnimationFrame(frame);
                frame = null;
            }
        }
    };
    batches.set(doc, batch);
    return batch;
}

/** Keep text-card actions reachable in screen pixels without moving their DOM ownership. */
export function bindTextNodeTools({ el, tools, documentRef = document }) {
    const view = documentRef.defaultView;
    const batch = getPlacementBatch(documentRef);
    let disposed = false;
    const isVisible = () => el.matches(':hover, :focus-within, .selected, .is-text-reader-open');
    const measure = nav => {
        if (disposed || !el.isConnected || !isVisible()) return;
        const rect = el.getBoundingClientRect();
        const scale = rect.width / el.offsetWidth;
        if (!Number.isFinite(scale) || scale <= 0) return;
        const width = tools.offsetWidth;
        const height = tools.offsetHeight;
        const left = Math.max(8, Math.min(rect.left, view.innerWidth - width - 8));
        let bottom = view.innerHeight - 8;
        if (nav && left < nav.right && left + width > nav.left) bottom = Math.min(bottom, nav.top - 8);
        const top = Math.max(8, Math.min(rect.bottom, bottom - height));
        return { tools, transform: `scale(${1 / scale})`,
            left: `${(left - rect.left) / scale}px`, top: `${(top - rect.top) / scale}px` };
    };
    const schedule = () => { if (!disposed && isVisible()) batch.add(measure); };
    const observers = [];
    if (view.ResizeObserver) {
        const observer = new view.ResizeObserver(schedule);
        observer.observe(el);
        observer.observe(tools);
        observers.push(observer);
    }
    if (view.MutationObserver) {
        const observer = new view.MutationObserver(schedule);
        observer.observe(el, { attributes: true, attributeFilter: ['style', 'class'] });
        observers.push(observer);
    }
    const events = [[documentRef, 'cainflow:canvas-transform'], [view, 'resize'], [el, 'mouseenter'], [el, 'focusin']];
    events.forEach(([target, event]) => target.addEventListener(event, schedule));
    schedule();
    return () => {
        disposed = true;
        batch.remove(measure);
        observers.forEach(observer => observer.disconnect());
        events.forEach(([target, event]) => target.removeEventListener(event, schedule));
    };
}
