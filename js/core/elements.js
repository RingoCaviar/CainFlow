/**
 * 统一缓存页面关键 DOM 引用，减少散落的选择器访问并便于模块注入。
 */
export function createElements(doc = document) {
    const canvasContainer = doc.getElementById('canvas-container');
    return {
        canvasContainer,
        canvasGrid: canvasContainer?.querySelector?.(':scope > .canvas-grid') || null,
        groupsLayer: doc.getElementById('groups-layer'),
        nodesLayer: doc.getElementById('nodes-layer'),
        notesLayer: doc.getElementById('notes-layer'),
        connectionsGroup: doc.getElementById('connections-group'),
        tempConnection: doc.getElementById('temp-connection'),
        originAxes: doc.getElementById('origin-axes'),
        floatingNoticesContainer: doc.getElementById('floating-notices-container'),
        contextMenu: doc.getElementById('context-menu'),
        connectionCreatePopup: doc.getElementById('connection-create-popup'),
        toastContainer: doc.getElementById('toast-container'),
        logList: doc.getElementById('log-list'),
        logFilters: doc.getElementById('log-filters'),
        historyList: doc.getElementById('history-list'),
        workflowList: doc.getElementById('workflow-list'),
        zoomLevel: doc.getElementById('zoom-level'),
        btnLogs: doc.getElementById('btn-logs'),
        errorModal: {
            root: doc.getElementById('modal-error'),
            title: doc.getElementById('error-modal-title'),
            msg: doc.getElementById('error-modal-msg'),
            detail: doc.getElementById('error-modal-detail')
        }
    };
}
/**
 * 统一缓存页面关键 DOM 引用，减少散落的选择器访问。
 */
