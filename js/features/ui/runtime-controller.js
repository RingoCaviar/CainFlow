import { confirmAction } from './app-dialogs.js';
import { canUseCanvasShortcuts, isTextEditingTarget } from './shortcut-guard.js';
import { installUiBoundaryAudit } from './ui-boundary-audit.js';
import { getSurfaceCoordinator } from './surface-coordinator.js';
import { createSelectionApi } from '../../canvas/selection.js';

export function hasOpenImmersivePreview(documentRef = document) {
    return documentRef.querySelector('.fullscreen-overlay.active') !== null;
}

/**
 * 负责运行时全局监听，包括快捷键、窗口焦点、模态框关闭与工具栏高度同步。
 */
export function createRuntimeControllerApi({
    state,
    canvasContainer,
    contextMenu,
    selectionApi = createSelectionApi({ state }),
    runWorkflow,
    saveState,
    flushWorkflows = async () => true,
    showToast,
    exportWorkflow,
    undo,
    redo,
    copySelectedNode,
    pasteNode,
    clipboardControllerApi,
    removeNode,
    zoomToFit,
    scheduleSave,
    scheduleConnectionRefresh = null,
    closeModal,
    getCanvasOrgApi = () => null,
    documentRef = document,
    windowRef = window
}) {
    installUiBoundaryAudit({ documentRef, windowRef });

    function clearSelection() {
        return selectionApi.clearSelection();
    }

    function initToolbarObserver() {
        const toolbar = documentRef.getElementById('toolbar');
        if (!toolbar) return;

        const syncToolbarHeight = () => {
            const height = toolbar.offsetHeight;
            if (height > 0) {
                documentRef.documentElement.style.setProperty('--toolbar-height', `${height}px`);
            }
        };

        // ResizeObserver callbacks are asynchronous. Write the initial value now so
        // startup notices and dialogs never position themselves against the 48px fallback.
        syncToolbarHeight();

        const ResizeObserverCtor = documentRef.defaultView?.ResizeObserver;
        if (!ResizeObserverCtor) return;
        const observer = new ResizeObserverCtor(syncToolbarHeight);

        observer.observe(toolbar);
    }

    function initCanvasChromePeek() {
        const body = documentRef.body;
        const toolbar = documentRef.getElementById('toolbar');
        if (!body || !toolbar) return;

        // Keep toolbar-dependent overlay geometry local to toolbar changes.
        // A body :has(#toolbar ...) rule invalidates unrelated canvas descendants
        // when focus or selection changes anywhere in the document.
        const syncToolbarActivity = () => {
            const active = !!(toolbar.matches?.(':hover')
                || toolbar.querySelector?.(':focus-visible')
                || toolbar.querySelector?.('details[open], .btn.active:not(#btn-prompt-agent), [aria-expanded="true"]:not(#btn-prompt-agent), #btn-stop:not([hidden])'));
            if (body.classList.contains('toolbar-controls-active') !== active) {
                body.classList.toggle('toolbar-controls-active', active);
            }
        };
        for (const name of ['pointerenter', 'pointerleave', 'focusin', 'focusout', 'keydown']) {
            toolbar.addEventListener?.(name, syncToolbarActivity);
        }
        const MutationObserverCtor = documentRef.defaultView?.MutationObserver;
        if (MutationObserverCtor) {
            new MutationObserverCtor(syncToolbarActivity).observe(toolbar, {
                subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'aria-expanded', 'open', 'hidden']
            });
        }
        syncToolbarActivity();

        let lastToolbarPeek = false;
        let gesturePeekPending = false;
        let peekResumeEpoch = 0;
        let lastPeekPointer = null;

        function getCssPx(element, propertyName, fallback) {
            const raw = windowRef.getComputedStyle(element).getPropertyValue(propertyName);
            const value = Number.parseFloat(raw);
            return Number.isFinite(value) ? value : fallback;
        }

        function isImmersivePreviewOpen() {
            if (hasOpenImmersivePreview(documentRef)) return true;
            const historyPreview = documentRef.getElementById('history-preview-modal');
            if (historyPreview && !historyPreview.classList.contains('hidden')) return true;
            return false;
        }

        function isPointerOverActiveDrawer(event) {
            const drawerIds = ['history-sidebar', 'workflow-sidebar', 'cache-sidebar', 'statistics-sidebar', 'log-drawer', 'prompt-agent-panel', 'image-parameter-panel'];
            return drawerIds.some((id) => {
                const drawer = documentRef.getElementById(id);
                if (!drawer || (id === 'image-parameter-panel' ? drawer.hidden : !drawer.classList.contains('active'))) return false;
                if (drawer.contains(event.target)) return true;

                const rect = drawer.getBoundingClientRect();
                return event.clientX >= rect.left
                    && event.clientX <= rect.right
                    && event.clientY >= rect.top
                    && event.clientY <= rect.bottom;
            });
        }

        function updatePeekState(event) {
            lastPeekPointer = event;
            // A held canvas gesture cannot use hover chrome. Avoid scanning
            // overlays and measuring the toolbar on every drag pointer event.
            if (state.dragging || state.resizing || state.connecting || state.marquee
                || state.isCutting || state.canvas?.isPanning) {
                gesturePeekPending = true;
                if (lastToolbarPeek) body.classList.remove('toolbar-peek-active');
                lastToolbarPeek = false;
                return;
            }
            gesturePeekPending = false;
            if (state.batchConnectionMode?.sourceNodeId || isImmersivePreviewOpen()) {
                body.classList.remove('toolbar-peek-active');
                lastToolbarPeek = false;
                return;
            }

            const toolbarDistance = getCssPx(documentRef.getElementById('app-container') || toolbar, '--toolbar-peek-height', 100);
            const toolbarRect = toolbar.getBoundingClientRect();
            const toolbarBottom = Math.max(toolbarRect.bottom, toolbarRect.top + toolbar.offsetHeight);
            const toolbarPeek = !isPointerOverActiveDrawer(event)
                && !body.classList.contains('toolbar-pinned')
                && event.clientY <= toolbarBottom + toolbarDistance;

            if (toolbarPeek !== lastToolbarPeek) {
                body.classList.toggle('toolbar-peek-active', toolbarPeek);
                lastToolbarPeek = toolbarPeek;
            }
        }

        windowRef.addEventListener('pointermove', updatePeekState, { passive: true });
        const resumePeek = event => {
            if (!gesturePeekPending) return;
            gesturePeekPending = false;
            const epoch = peekResumeEpoch;
            // Canvas listeners settle the gesture during this same event.
            queueMicrotask(() => { if (epoch === peekResumeEpoch) updatePeekState(event); });
        };
        windowRef.addEventListener('mouseup', resumePeek);
        windowRef.addEventListener('keydown', event => {
            if (event.key === 'Escape' && lastPeekPointer) resumePeek(lastPeekPointer);
        });
        windowRef.addEventListener('blur', () => {
            peekResumeEpoch++;
            gesturePeekPending = false;
            lastPeekPointer = null;
            body.classList.remove('toolbar-peek-active');
            lastToolbarPeek = false;
        });
    }

    function initKeyboardShortcuts() {
        documentRef.addEventListener('keydown', (e) => {
            if (getSurfaceCoordinator(documentRef)?.topModal()) return;
            if (documentRef.querySelector('.painter-overlay')) {
                return;
            }

            const activeElement = documentRef.activeElement;
            const inInput = isTextEditingTarget(activeElement);
            const hasTextSelection = windowRef.getSelection()?.toString().length > 0;
            const workflowRunShortcut = (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key === 'Enter';
            const canvasShortcutsEnabled = canUseCanvasShortcuts({
                event: e,
                state,
                canvasContainer,
                requireCanvasFocus: workflowRunShortcut,
                documentRef,
                windowRef
            });

            if ((e.ctrlKey || e.metaKey) && e.key === 'F5') {
                e.preventDefault();
                void hardReload();
                return;
            }

            if (e.code === 'Space' && canvasShortcutsEnabled) {
                if (!state.isSpacePressed) {
                    state.isSpacePressed = true;
                    canvasContainer.classList.add('space-pan-active');
                }
                if (e.target === documentRef.body || e.target === canvasContainer) e.preventDefault();
            }

            if ((e.ctrlKey || e.metaKey) && (e.key === 'a' || e.key === 'A') && canvasShortcutsEnabled) {
                e.preventDefault();
                selectionApi.selectAllNodes();
            }
            if (workflowRunShortcut && canvasShortcutsEnabled) {
                e.preventDefault();
                if (!e.repeat) runWorkflow();
            }
            // Suppress the browser's Save Page command; documents save automatically.
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') e.preventDefault();
            if ((e.ctrlKey || e.metaKey) && e.key === 'e') { e.preventDefault(); exportWorkflow(); }
            if ((e.ctrlKey || e.metaKey) && e.key === 'o') { e.preventDefault(); documentRef.getElementById('import-file')?.click(); }
            if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'c'
                && canvasShortcutsEnabled && !hasTextSelection) {
                e.preventDefault();
                copySelectedNode();
            }
            if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'v' || e.key === 'V') && canvasShortcutsEnabled) {
                e.preventDefault();
                e.stopPropagation();
                state.skipNextClipboardPasteUntil = Date.now() + 300;
                pasteNode({ includeExternalConnections: true });
            }
            if ((e.ctrlKey || e.metaKey)
                && ((e.key === 'y' || e.key === 'Y') || (e.shiftKey && (e.key === 'z' || e.key === 'Z')))
                && canvasShortcutsEnabled) {
                e.preventDefault();
                redo();
            } else if ((e.ctrlKey || e.metaKey) && (e.key === 'z' || e.key === 'Z') && canvasShortcutsEnabled) {
                e.preventDefault();
                undo();
            }

            if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'g' || e.key === 'G') && canvasShortcutsEnabled) {
                if (state.selectedGroupId) {
                    e.preventDefault();
                    getCanvasOrgApi?.()?.ungroup(state.selectedGroupId);
                }
            } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && (e.key === 'g' || e.key === 'G') && canvasShortcutsEnabled) {
                e.preventDefault();
                getCanvasOrgApi?.()?.createGroupFromSelection();
            }

            if ((e.key === 'Delete' || e.key === 'Backspace') && canvasShortcutsEnabled) {
                if (state.selectedGroupId) {
                    e.preventDefault();
                    getCanvasOrgApi?.()?.ungroup(state.selectedGroupId);
                } else if (state.selectedNoteId) {
                    e.preventDefault();
                    getCanvasOrgApi?.()?.deleteNote(state.selectedNoteId);
                } else if (e.key === 'Delete' && state.selectedNodes.size > 0) {
                    e.preventDefault();
                    removeNode(Array.from(state.selectedNodes)[0]);
                }
            }
            if ((e.key === 'f' || e.key === 'F') && canvasShortcutsEnabled) {
                e.preventDefault();
                zoomToFit();
                scheduleSave();
            }
            if (e.key === 'Escape') {
                contextMenu.classList.add('hidden');
                clearSelection();
                getCanvasOrgApi?.()?.clearSelection();
            }
        });

        documentRef.addEventListener('keyup', (e) => {
            if (e.code === 'Space') {
                state.isSpacePressed = false;
                canvasContainer.classList.remove('space-pan-active');
            }
        });
    }

    let hardReloadInProgress = false;

    async function hardReload() {
        if (hardReloadInProgress) return false;
        const button = documentRef.getElementById('btn-hard-reload');
        if (button?.disabled) {
            showToast(button.title, 'warning');
            return false;
        }
        hardReloadInProgress = true;
        let navigating = false;
        try {
            if (state.isRunning && !await confirmAction({ documentRef, title: '强制刷新', message: '工作流正在运行。强制刷新会中断当前界面的运行状态。', confirmLabel: '强制刷新', danger: true })) return false;
            navigating = await saveAndNavigate();
            return navigating;
        } finally {
            if (!navigating) hardReloadInProgress = false;
        }

    }

    async function saveAndNavigate() {
        try {
            const settingsSaved = saveState();
            if (settingsSaved === false) {
                showToast('设置保存失败，已取消强制刷新', 'error');
                return false;
            }
            const saved = await flushWorkflows();
            if (!saved) {
                showToast('工作流保存失败，已取消强制刷新，修改已保留', 'error');
                return false;
            }
        } catch (error) {
            showToast(`保存失败，已取消强制刷新：${error?.message || error}`, 'error');
            return false;
        }

        const url = new URL(windowRef.location.href);
        url.searchParams.set('__hard_reload', String(Date.now()));
        windowRef.location.replace(url.toString());
        return true;
    }

    function initWindowBindings() {
        // The ES module normally initializes after `load` (disk hydration happens first),
        // so registering only a load listener can miss the event entirely.
        initToolbarObserver();
        documentRef.addEventListener('copy', clipboardControllerApi.markNativeClipboardEvent);
        documentRef.addEventListener('cut', clipboardControllerApi.markNativeClipboardEvent);
        windowRef.addEventListener('focus', clipboardControllerApi.markNativeClipboardEvent);
        windowRef.addEventListener('blur', () => {
            clipboardControllerApi.markNativeClipboardEvent();
            state.isSpacePressed = false;
            canvasContainer.classList.remove('space-pan-active');
        });
    }

    function initModalBindings() {
        documentRef.getElementById('modal-error')?.addEventListener('mousedown', (e) => {
            if (e.target === documentRef.getElementById('modal-error')) {
                closeModal('modal-error');
            }
        });
    }

    function initRuntimeBindings() {
        initKeyboardShortcuts();
        initWindowBindings();
        initModalBindings();
        initCanvasChromePeek();
        documentRef.getElementById('btn-hard-reload')?.addEventListener('click', () => { void hardReload(); });
        windowRef.addEventListener('resize', () => scheduleConnectionRefresh?.({ force: true, settle: true, reason: 'window-resize' }));
    }

    return {
        initRuntimeBindings
    };
}
