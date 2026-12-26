// The latest navigation owns the visible loading state; stale completions cannot clear it.
const owners = new WeakMap();

export function getActiveCanvasLoad(documentRef) {
    return owners.get(documentRef?.documentElement);
}

export function beginCanvasLoad(documentRef) {
    const root = documentRef?.documentElement;
    if (!root?.dataset) return () => {};
    const canvas = documentRef.getElementById('canvas-container');
    const loading = documentRef.getElementById('canvas-loading-state');
    const renderPlaceholder = status => {
        if (!loading) return;
        loading.hidden = status === 'ready';
        loading.querySelector('[data-canvas-load-progress]').hidden = status !== 'loading';
        loading.querySelector('[data-canvas-load-label]').textContent = status === 'error'
            ? '工作流加载失败，请重新打开或刷新页面。' : '正在加载工作流…';
    };
    const load = {
        contentMounted() {
            // The graph can already be on screen while its connections and session are still settling.
            if (owners.get(root) === load) renderPlaceholder('ready');
        }
    };
    owners.set(root, load);
    const render = status => {
        root.dataset.canvasLoadState = status;
        canvas?.setAttribute('aria-busy', String(status === 'loading'));
        renderPlaceholder(status);
    };
    render('loading');
    return (failed = false) => {
        if (owners.get(root) !== load) return;
        render(failed ? 'error' : 'ready');
        owners.delete(root);
    };
}
