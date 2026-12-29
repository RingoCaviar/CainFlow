/**
 * 统一管理侧边栏与抽屉类面板的开关状态，避免多个面板交互时相互冲突。
 */
import { bindPromptAgentCanvasDismiss } from '../prompt-agent/prompt-agent-canvas-dismiss.js';
import { getSurfaceCoordinator } from './surface-coordinator.js';

export function createPanelManager(documentRef = document, canvasContainer = null) {
    const surfaces = getSurfaceCoordinator(documentRef);
    const panels = {
        history: { id: 'history-sidebar', btn: 'btn-history' },
        assetKit: { id: 'asset-kit-drawer', btn: 'btn-asset-kit' },
        workflow: { id: 'workflow-sidebar', btn: 'btn-toggle-workflow' },
        cache: { id: 'cache-sidebar', btn: 'btn-toggle-cache' },
        statistics: { id: 'statistics-sidebar', btn: 'btn-toggle-statistics' },
        logs: { id: 'log-drawer', btn: 'btn-logs' },
        agent: { id: 'prompt-agent-panel', btn: 'btn-prompt-agent' },
        help: { id: 'help-panel', btn: 'btn-help' }
    };
    const auxiliaryPanels = new Map();
    let canvasBlankCloseBound = false;
    for (const [key, panel] of Object.entries(panels)) {
        const element = documentRef.getElementById(panel.id);
        if (element) surfaces?.registerModeless(element, {
            isOpen: () => element.classList.contains('active'),
            close: () => close(key),
            opener: () => documentRef.getElementById(panel.btn)
        });
    }

    function close(panelKey) {
        const target = panels[panelKey] || auxiliaryPanels.get(panelKey);
        if (!target) return;
        if (target.close) { target.close(); return; }
        const button = documentRef.getElementById(target.btn);
        const element = documentRef.getElementById(target.id);
        element?.classList.remove('active');
        element?.setAttribute?.('inert', '');
        element?.setAttribute?.('aria-hidden', 'true');
        button?.classList.remove('active');
        button?.setAttribute?.('aria-expanded', 'false');
        if (button && documentRef.activeElement === button) {
            button.blur();
        }
    }

    function toggle(panelKey, onOpen = null) {
        const target = panels[panelKey];
        if (!target) return;
        const el = documentRef.getElementById(target.id);
        const isOpen = el?.classList.contains('active');

        beforeOpen(panelKey);

        const btn = documentRef.getElementById(target.btn);
        if (isOpen) {
            close(panelKey);
        } else {
            el?.classList.add('active');
            el?.removeAttribute?.('inert');
            el?.setAttribute?.('aria-hidden', 'false');
            btn?.classList.add('active');
            btn?.setAttribute?.('aria-expanded', 'true');
            if (onOpen) onOpen();
        }
    }

    function closeAll({ keepAgent = false } = {}) {
        Object.keys(panels).forEach((key) => {
            if (!keepAgent || key !== 'agent') close(key);
        });
        auxiliaryPanels.forEach((_entry, key) => close(key));
    }

    function beforeOpen(panelKey) {
        surfaces?.closePopovers();
        Object.keys(panels).forEach(key => {
            if (key !== panelKey && !(panelKey === 'parameters' && key === 'agent')) close(key);
        });
        auxiliaryPanels.forEach((_entry, key) => {
            if (key !== panelKey && !(panelKey === 'agent' && key === 'parameters')) close(key);
        });
    }

    function register(panelKey, callbacks) { Object.assign(panels[panelKey], callbacks); }
    function registerAuxiliary(panelKey, callbacks) {
        auxiliaryPanels.set(panelKey, callbacks);
        return () => { if (auxiliaryPanels.get(panelKey) === callbacks) auxiliaryPanels.delete(panelKey); };
    }

    function bindCanvasBlankClose() {
        if (!canvasContainer || canvasBlankCloseBound) return;

        bindPromptAgentCanvasDismiss({ documentRef, close: () => closeAll({ keepAgent: true }) });

        canvasBlankCloseBound = true;
    }

    return {
        panels,
        toggle,
        close,
        closeAll,
        beforeOpen,
        register,
        registerAuxiliary,
        bindCanvasBlankClose
    };
}
