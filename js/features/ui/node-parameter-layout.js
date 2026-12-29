import { createOrdinaryPanelPlacement, solvePlacement } from './ordinary-panel-placement.js';
import { CANVAS_GEOMETRY_SETTLED_EVENT } from '../../canvas/canvas-geometry-settled.js';

const dockWidthKeys = new Map([
    ['VideoGenerate', 'cainflow_video_dock_width'],
    ['ECommerceImageSet', 'cainflow_ecommerce_image_set_dock_width'],
    ['ProductRetouch', 'cainflow_product_retouch_dock_width']
]);
const dockMinWidth = 300;
const dockMaxWidth = 640;
const dockCompactWidth = 240;
const dockCanvasReserve = 240;
const dockNarrowCanvasReserve = 72;
// The desktop dock layout leaves 136px beside Agent's normal 320px minimum.
const dockAgentReserve = 456;
const dockWidthProperty = '--node-parameter-dock-width';
// Allow space for the prompt, a batch heading and expanded rows, and the footer.
const compactBatchHeight = 280;

export function createNodeParameterLayout({ state, documentRef, windowRef, storage, panel, views, editor, nodeLabels, toolIcon,
    setText, surfaces, cancelDeferredRetouchDock, entrance }) {
    const dock = documentRef.getElementById('main-layout') || documentRef.body;
    const agent = documentRef.getElementById('prompt-agent-panel');
    const canvasContainer = documentRef.getElementById('canvas-container');
    const header = panel.querySelector('.image-parameter-header');
    const scroll = panel.querySelector('.image-parameter-scroll');
    const colorPreview = documentRef.createElement('img');
    colorPreview.className = 'parameter-color-preview';
    colorPreview.alt = '实时调色预览';
    colorPreview.hidden = true;
    scroll.before(colorPreview);
    colorPreview.addEventListener('click', event => {
        void editor.current?.sampleWhiteBalanceFromPreview?.(colorPreview, event);
    });
    const targetContext = panel.querySelector('.image-parameter-context');
    const targetPreview = documentRef.createElement('img');
    targetPreview.alt = '当前节点预览';
    const targetLabel = documentRef.createElement('span');
    targetContext.append(targetLabel);
    const footer = panel.querySelector('.image-parameter-footer');
    const generate = panel.querySelector('[data-parameter-action="generate"]');
    const closeButton = panel.querySelector('[data-parameter-action="close"]');
    const promptSizing = new WeakMap();
    function readWidth(key) {
        const value = Number(storage?.getItem(key));
        return value >= 280 && value <= 960 ? value : null;
    }
    const legacyWidth = readWidth('cainflow_node_parameter_width');
    const widthKeys = {
        TextChat: 'cainflow_chat_parameter_width',
        VideoGenerate: 'cainflow_video_generate_parameter_width',
        ImageGenerate: 'cainflow_image_generate_parameter_width',
        ImageImport: 'cainflow_image_import_parameter_width',
        compactInput: 'cainflow_compact_input_parameter_width',
        ordinary: 'cainflow_ordinary_parameter_width'
    };
    const widths = {
        TextChat: readWidth(widthKeys.TextChat) ?? legacyWidth ?? 560,
        VideoGenerate: readWidth(widthKeys.VideoGenerate) ?? legacyWidth ?? 512,
        ImageGenerate: readWidth(widthKeys.ImageGenerate) ?? legacyWidth ?? 512,
        ImageImport: readWidth(widthKeys.ImageImport) ?? 280,
        compactInput: readWidth(widthKeys.compactInput) ?? 320,
        ordinary: readWidth(widthKeys.ordinary) ?? legacyWidth ?? 440
    };
    const widthGroup = () => panel.dataset.compactInput === 'true' ? 'compactInput' : Object.hasOwn(widthKeys, editor.current?.type) ? editor.current.type : 'ordinary';
    const dockWidthPreferences = new Map();
    for (const [type, key] of dockWidthKeys) {
        const width = Number(storage?.getItem(key));
        if (width >= dockMinWidth && width <= dockMaxWidth) dockWidthPreferences.set(type, width);
    }
    const persistDockWidth = type => storage?.setItem(dockWidthKeys.get(type), String(dockWidthPreferences.get(type)));
    const currentWidthPreference = () => widths[widthGroup()];
    const persistWidthPreference = group => storage?.setItem(widthKeys[group], String(Math.round(widths[group])));
    let positionFrame = null, gesture = null, expanded = false, expandedRect = null;
    const ordinary = createOrdinaryPanelPlacement(entrance.relocate);
    let workflowSidebarMoving = false;
    const expandButton = panel.querySelector('[data-parameter-action="expand"]');
    const dragHandle = panel.querySelector('.image-parameter-drag-handle');
    const widthHandle = panel.querySelector('[data-parameter-resize="width"]');
    const heightHandle = panel.querySelector('[data-parameter-resize="height"]');
    const cornerHandle = panel.querySelector('[data-parameter-resize="both"]');
    const clamp = (value, minimum, maximum) => Math.max(minimum, Math.min(maximum, value));
    const isDocked = () => views.get(editor.current)?.videoEditor
        ? views.get(editor.current).videoEditor === 'docked' : dockWidthKeys.has(editor.current?.type);
    function dockWidthBounds() {
        const layoutWidth = Math.max(1, Math.floor(Math.min(dock.clientWidth || windowRef.innerWidth, windowRef.innerWidth)));
        // Keep a compact editor usable before increasing the canvas reserve in narrow windows.
        const agentBesideDock = windowRef.innerWidth > 800 && agent?.classList.contains('active') && !agent.hidden;
        const minimumCanvasReserve = Math.min(dockNarrowCanvasReserve, Math.floor(layoutWidth / 2));
        const canvasReserve = agentBesideDock ? dockAgentReserve
            : clamp(layoutWidth - dockCompactWidth, minimumCanvasReserve, dockCanvasReserve);
        const maximum = clamp(layoutWidth - canvasReserve, 1, dockMaxWidth);
        return { min: Math.min(dockMinWidth, maximum), max: maximum, layoutWidth };
    }
    function dockResizeBoundsChanged(previous, next) {
        return previous.layoutWidth !== next.layoutWidth || previous.min !== next.min || previous.max !== next.max;
    }
    function dockWidth(type, { min, max }) {
        const defaultWidth = clamp(windowRef.innerWidth * .34, dockMinWidth, 380);
        return Math.round(clamp(dockWidthPreferences.get(type) ?? defaultWidth, min, max));
    }
    function positionDock() {
        const bounds = dockWidthBounds();
        if (gesture?.dockType && dockResizeBoundsChanged(gesture.dockBounds, bounds)) {
            finishGesture(true);
            return;
        }
        const { min, max } = bounds;
        const width = dockWidth(editor.current.type, bounds);
        const value = `${width}px`;
        if (documentRef.body.style.getPropertyValue(dockWidthProperty) !== value) documentRef.body.style.setProperty(dockWidthProperty, value);
        widthHandle.setAttribute('aria-valuemin', String(min));
        widthHandle.setAttribute('aria-valuemax', String(max));
        widthHandle.setAttribute('aria-valuenow', String(width));
        widthHandle.setAttribute('aria-valuetext', `${width} 像素`);
        widthHandle.setAttribute('aria-disabled', String(min === max));
    }
    const toastContainer = documentRef.getElementById('toast-container');
    const available = ({ reserveAlerts = true, localObstacles = false } = {}) => {
        const toolbar = documentRef.getElementById('toolbar');
        // Reserve the toolbar only while it is exposed; a collapsed, wrapping
        // toolbar must not consume the editor's usable height in small windows.
        const toolbarActive = toolbar && (documentRef.body.matches('.toolbar-pinned, .toolbar-peek-active')
            || toolbar.matches(':hover, :has(:focus-visible)')
            || toolbar.querySelector('details[open], .btn.active:not(#btn-prompt-agent), [aria-expanded="true"]:not(#btn-prompt-agent), #btn-stop:not([hidden])'));
        let top = toolbarActive
            ? Math.min(toolbar.offsetHeight + 12, Math.max(12, windowRef.innerHeight - 12)) : 12;
        const canvas = canvasContainer?.getBoundingClientRect();
        let left = Math.max(12, (canvas?.left || 0) + 12);
        const workflowPanel = documentRef.getElementById('workflow-sidebar');
        if (workflowPanel?.classList.contains('active') && !workflowPanel.hidden) {
            left = Math.max(left, workflowPanel.getBoundingClientRect().right + 12);
        }
        let right = Math.min(windowRef.innerWidth - 12, (canvas?.right || windowRef.innerWidth) - 12);
        const agentPanel = agent;
        let agentEdge;
        if (agentPanel?.classList.contains('active') && !agentPanel.hidden) {
            const agentLeft = agentPanel.getBoundingClientRect().left;
            const besideAgent = Math.min(right, agentLeft - 12);
            // Narrow windows overlap; a visible edge lets either editor be clicked
            // to the front without squeezing its controls into a strip.
            if (besideAgent - left >= 280) right = besideAgent;
            else {
                right = windowRef.innerWidth - 12;
                agentEdge = agentLeft - 44;
            }
        }
        // Keep the screen-space editor usable when sidebars or a scrolled
        // layout leave less canvas visible than its minimum control width.
        if (right - left < Math.min(280, windowRef.innerWidth - 24)) {
            left = 12;
            right = windowRef.innerWidth - 12;
        }
        right = Math.max(left + 1, right);
        let bottom = windowRef.innerHeight - 12;
        // Keep the stack and navigation separate. A short warning may occupy
        // only the rightmost part of the much wider navigation bar.
        const bottomObstacles = [];
        function reserveBottom(area) {
            if (localObstacles) bottomObstacles.push({
                left: area.left - 8, right: area.right + 8, top: Math.max(top + 1, area.top - 8)
            });
            else bottom = Math.min(bottom, area.top - 8);
        }
        if (toastContainer?.childElementCount) {
            const reserveTop = windowRef.getComputedStyle(toastContainer).getPropertyValue('--reserve-parameter-toast-space').trim() === '1';
            const feedback = toastContainer.getBoundingClientRect();
            if (feedback.width && feedback.height && feedback.right > left && feedback.left < right) {
                if (reserveTop) top = Math.max(top, feedback.bottom + 4);
                else if (reserveAlerts && toastContainer.querySelector('[role="alert"]')) {
                    if (feedback.top < windowRef.innerHeight - feedback.bottom) top = Math.max(top, feedback.bottom + 4);
                    else reserveBottom(feedback);
                }
            }
        }
        let navOverlap = false;
        const nav = documentRef.getElementById('canvas-navigation')?.getBoundingClientRect();
        if (nav?.width && nav.height && nav.right > left && nav.left < right && nav.top - 8 < bottom) {
            const limit = nav.top - 8;
            if (limit - top < 120) navOverlap = true;
            else reserveBottom(nav);
        }
        // In narrow windows the horizontal navigation docks below Agent.
        // Keep its raised composer reachable when parameters are in front.
        if (agentPanel?.classList.contains('active') && agentPanel.classList.contains('needs-navigation-space') && !agentPanel.hidden) {
            const composer = documentRef.getElementById('prompt-agent-form')?.getBoundingClientRect();
            if (composer && composer.right > left && composer.left < right) bottom = Math.min(bottom, composer.top - 8);
        }
        bottom = Math.max(top + 1, bottom);
        const maxPanelLeft = clamp(agentEdge ?? right, left, right);
        bottomObstacles.sort((a, b) => b.top - a.top);
        return { left, right, bottom, width: right - left, height: Math.max(1, bottom - top), top, maxPanelLeft, navOverlap, bottomObstacles,
            canvasLeft: canvas?.left, canvasTop: canvas?.top };
    };
    function updateMode() {
        entrance.stopRelocation();
        const docked = isDocked();
        const canExpand = !docked && !['ImageImport', 'ImageSave', 'CameraControl'].includes(editor.current?.type);
        if (!canExpand) { expanded = false; expandedRect = null; }
        expandButton.hidden = expandButton.disabled = !canExpand;
        panel.classList.toggle('is-expanded', expanded);
        panel.classList.toggle('is-detached', expanded);
        panel.classList.toggle('is-docked', docked);
        panel.dataset.mode = docked ? 'docked' : expanded ? 'expanded' : 'normal';
        const parent = docked ? dock : documentRef.body;
        if (panel.parentNode !== parent) parent.append(panel);
        widthHandle.setAttribute('aria-label', docked ? `调整${nodeLabels[editor.current.type]}参数宽度` : '调整节点参数浮层宽度');
        if (docked) widthHandle.setAttribute('aria-controls', panel.id);
        else {
            for (const attribute of ['aria-controls', 'aria-valuemin', 'aria-valuemax', 'aria-valuenow', 'aria-valuetext', 'aria-disabled']) widthHandle.removeAttribute(attribute);
            documentRef.body.style.removeProperty(dockWidthProperty);
        }
        closeButton.setAttribute('aria-label', docked ? `关闭${nodeLabels[editor.current.type]}参数` : '关闭节点参数浮层');
        if (docked) {
            for (const property of ['left', 'top', 'width', 'height', 'min-width', 'max-height']) panel.style.removeProperty(property);
        }
        expandButton.setAttribute('aria-label', expanded ? '还原节点参数浮层' : '放大节点参数浮层');
        expandButton.setAttribute('aria-pressed', String(expanded));
        expandButton.innerHTML = toolIcon(expanded ? 'restore' : 'expand');
        dragHandle.hidden = heightHandle.hidden = cornerHandle.hidden = !expanded;
        if (header.parentNode !== panel) panel.prepend(header);
    }
    // A running image adds controls under the preview. Keep the editor on
    // the same side if its auto-sized prompt can give up a few lines.
    function measurePromptShrink() {
        if (editor.current.type !== 'ImageGenerate') return 0;
        const prompt = editor.current?.parameterRoot?.querySelector('.image-generate-prompt');
        if (!prompt?.offsetHeight || prompt.style.height) return 0;
        const minimum = parseFloat(windowRef.getComputedStyle(prompt).minHeight);
        return Number.isFinite(minimum) && minimum > 0 ? Math.max(0, prompt.offsetHeight - Math.ceil(minimum)) : 0;
    }

    function sizePrompt() {
        if (windowRef.CSS?.supports('field-sizing', 'content')) return;
        const prompt = editor.current?.parameterRoot?.querySelector('.image-generate-prompt');
        if (!prompt?.getClientRects().length) return;
        let sizing = promptSizing.get(prompt);
        if (!sizing) {
            sizing = { key: '' };
            promptSizing.set(prompt, sizing);
        }
        const key = `${panel.style.width}\n${prompt.value}`;
        if (sizing.key === key) return;
        sizing.key = key;
        const style = windowRef.getComputedStyle(prompt);
        const line = Number.parseFloat(style.lineHeight) || 21;
        const padding = Number.parseFloat(style.paddingTop) + Number.parseFloat(style.paddingBottom);
        const border = Number.parseFloat(style.borderTopWidth) + Number.parseFloat(style.borderBottomWidth);
        // Collapse before measuring: height:auto retains the textarea's rows
        // intrinsic height and would prevent shrinking to two lines.
        prompt.style.height = '0px';
        const height = Math.min(line * 6 + padding + border,
            Math.max(line * 2 + padding + border, prompt.scrollHeight + border));
        prompt.style.height = `${Math.ceil(height)}px`;
        prompt.style.overflowY = prompt.scrollHeight > prompt.clientHeight ? 'auto' : 'hidden';
    }

    function syncColorPreview() {
        const node = editor.current;
        const source = node?.type === 'ColorReset' && views.get(node)?.group === 'settings'
            ? node.el.querySelector('.color-reset-preview img') : null;
        let url = '';
        if (source && !panel.hidden) {
            const frame = source.getBoundingClientRect();
            const cover = panel.getBoundingClientRect();
            const w = Math.max(0, Math.min(frame.right, cover.right) - Math.max(frame.left, cover.left));
            const h = Math.max(0, Math.min(frame.bottom, cover.bottom) - Math.max(frame.top, cover.top));
            if (frame.width && frame.height && w * h >= frame.width * frame.height * .5) url = source.getAttribute('src') || '';
        }
        colorPreview.hidden = !url;
        if (url && colorPreview.getAttribute('src') !== url) colorPreview.src = url;
        if (!url && colorPreview.hasAttribute('src')) colorPreview.removeAttribute('src');
    }
    function position({ viewportFrame = false } = {}) {
        // A synchronous placement already includes any changes queued for the next frame.
        if (positionFrame !== null) {
            windowRef.cancelAnimationFrame(positionFrame);
            positionFrame = null;
        }
        ordinary.measurementsChanged();
        // Keep the action under the pointer until the native button press ends.
        if (generate.matches(':active')) {
            schedulePosition();
            return;
        }
        positionPanel();
        // A toast or resize can queue this measurement before the pan transform
        // reaches the DOM. Only a viewport frame can seed the next pan delta.
        if (!viewportFrame && state.canvas?.isPanning) ordinary.measurementsChanged();
        if (editor.current?.type === 'TextChat' && !panel.hidden) {
            // Match the prompt's usable right edge when the body has a vertical scrollbar.
            footer.style.setProperty('--chat-scrollbar-width', `${scroll.offsetWidth - scroll.clientWidth}px`);
        }
        if (editor.current?.type === 'ColorReset' || !colorPreview.hidden) syncColorPreview();
        positionSettingsPopup();
    }
    function positionSettingsPopup() {
        const view = views.get(editor.current);
        const popup = view?.settingsPopup;
        if (!popup?.matches(':popover-open')) return;
        if (['TextChat', 'ImageGenerate', 'VideoGenerate'].includes(editor.current.type)) {
            const bounds = available();
            const trigger = view.groupButtons.get(view.group).getBoundingClientRect();
            const panelRect = panel.getBoundingClientRect();
            const image = editor.current.type !== 'TextChat';
            const width = Math.min(image ? panel.offsetWidth : 336, bounds.width);
            popup.style.width = `${width}px`;
            let aboveEdge = panelRect.top - 6;
            let above = Math.max(0, aboveEdge - bounds.top);
            const below = Math.max(0, bounds.bottom - panelRect.bottom - 6);
            // In short windows the editor can fill the whole available area.
            // Borrow space from the prompt while keeping the footer actionable.
            if (Math.max(above, below) < Math.min(96, popup.scrollHeight)) {
                aboveEdge = footer.getBoundingClientRect().top - 6;
                above = Math.max(0, aboveEdge - bounds.top);
            }
            // The model disclosure opens a second, scrollable column. A short
            // summary alone must not choose a side the menu cannot occupy.
            const providerMenu = view.group === 'model' && popup.querySelector('.provider-picker');
            let placeBelow = below >= above || (!providerMenu && below >= popup.scrollHeight);
            // A transient alert can shorten the scrollable list without moving
            // its rows across the editor. Switch sides if controls no longer fit.
            if (providerMenu && toastContainer?.childElementCount && Math.min(above, below) >= 96) {
                const steady = available({ reserveAlerts: false });
                placeBelow = steady.bottom - panelRect.bottom - 6 >= aboveEdge - steady.top;
            }
            const space = placeBelow ? below : above;
            popup.style.maxHeight = `${space}px`;
            popup.style.left = `${clamp(image ? panelRect.left : trigger.left, bounds.left, bounds.right - width)}px`;
            // offsetHeight rounds fractional pixels at the scroll limit.
            const height = Math.min(space, popup.offsetHeight);
            popup.style.top = `${clamp(placeBelow ? panelRect.bottom + 6 : aboveEdge - height,
                bounds.top, Math.max(bounds.top, bounds.bottom - height))}px`;
            return placeBelow ? 'below' : 'above';
        }
        const rect = footer.getBoundingClientRect();
        const bottom = Math.min(rect.top - 6, windowRef.innerHeight - 12);
        const width = view.group === 'more' ? Math.min(400, panel.offsetWidth) : panel.offsetWidth - 24;
        popup.style.width = `${Math.max(0, Math.min(width, windowRef.innerWidth - 24))}px`;
        popup.style.maxHeight = `${Math.max(0, bottom - 12)}px`;
        const anchorLeft = view.group === 'more'
            ? view.groupButtons.get('more').getBoundingClientRect().right - popup.offsetWidth
            : rect.left + 12;
        popup.style.left = `${clamp(anchorLeft, 12, Math.max(12, windowRef.innerWidth - popup.offsetWidth - 12))}px`;
        popup.style.top = `${Math.max(12, bottom - popup.offsetHeight)}px`;
        return 'above';
    }
    function readCardFootprint(element, rect) {
        const footprint = { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
        for (const part of element.querySelectorAll(':scope > .node-header, .image-result-actions, .node-run-cancel-btn, .node-port .port-dot')) {
            const box = part.getBoundingClientRect();
            if (!box.width || !box.height) continue;
            footprint.left = Math.min(footprint.left, box.left);
            footprint.right = Math.max(footprint.right, box.right);
            footprint.top = Math.min(footprint.top, box.top);
            footprint.bottom = Math.max(footprint.bottom, box.bottom);
        }
        return footprint;
    }
    function measureNextRun(batch, rect, footprint, zoom) {
        if (editor.current.type !== 'ImageGenerate' || !batch || editor.current.el.classList.contains('running')) return;
        const cancel = editor.current.el.querySelector('.node-run-cancel-btn');
        if (!cancel) return;
        // The hidden absolute button still has its CSS inset. Its containing block
        // ends at the padding edge, and only canvas distances scale with zoom.
        const inset = parseFloat(windowRef.getComputedStyle(cancel).bottom);
        const border = parseFloat(windowRef.getComputedStyle(editor.current.el).borderBottomWidth);
        const bottom = Math.max(footprint.bottom, rect.bottom - (inset + border) * zoom);
        let row = 0;
        if (batch.hidden && batch.parentNode === panel) {
            // A single status and the collapsed multi-image heading share a row height.
            const heading = windowRef.getComputedStyle(batch.querySelector('.image-generation-batch-heading'));
            const style = windowRef.getComputedStyle(batch);
            row = parseFloat(heading.minHeight) + parseFloat(style.borderTopWidth) + parseFloat(style.marginBottom);
        }
        if (Number.isFinite(bottom + row)) return { bottom, row };
    }
    function readNeighborObstacles() {
        const rectangles = [];
        if (!canvasContainer) return rectangles;
        // Frozen sources can hide their ports. Keep the upstream preview available for comparison.
        for (const edge of state.connections) {
            if (edge.to.nodeId !== editor.current.id || edge.type !== 'image') continue;
            const source = state.nodes.get(edge.from.nodeId)?.el;
            if (source && !source.classList.contains('is-virtualized')) rectangles.push(source.getBoundingClientRect());
        }
        // Measuring a port inside a content-visibility:hidden shell forces its subtree to lay out.
        for (const dot of canvasContainer.querySelectorAll('.node:not(.is-virtualized) .node-port .port-dot')) {
            if (editor.current.el.contains(dot)) continue;
            const rect = dot.getBoundingClientRect();
            if (rect.width && rect.height) rectangles.push(rect);
        }
        return rectangles;
    }
    function applyOrdinaryPlacement({ width, maxHeight, left, top, detached }) {
        panel.classList.toggle('is-detached', detached);
        if (panel.style.width !== `${width}px`) panel.style.width = `${width}px`;
        if (panel.style.maxHeight !== `${maxHeight}px`) panel.style.maxHeight = `${maxHeight}px`;
        if (panel.style.left !== `${left}px`) panel.style.left = `${left}px`;
        if (panel.style.top !== `${top}px`) panel.style.top = `${top}px`;
        const widthValue = String(Math.round(width));
        if (widthHandle.getAttribute('aria-valuenow') !== widthValue) widthHandle.setAttribute('aria-valuenow', widthValue);
    }
    function positionPanel() {
        if (panel.hidden || !editor.current?.el?.isConnected) return;
        const name = editor.current.customTitle || editor.current.el.dataset.nodeTitle || nodeLabels[editor.current.type] || editor.current.type;
        const panelTitle = panel.querySelector('.image-parameter-title');
        setText(panelTitle, name);
        panelTitle.title = name;
        if (panel.dataset.mode === 'docked') {
            positionDock();
            return;
        }
        const url = editor.current.el.querySelector('.image-node-result-preview img')?.getAttribute('src');
        if (url) {
            if (targetPreview.getAttribute('src') !== url) targetPreview.src = url;
            if (!targetPreview.isConnected) targetContext.prepend(targetPreview);
        } else if (targetPreview.isConnected) {
            targetPreview.remove();
            targetPreview.removeAttribute('src');
        }
        setText(targetLabel, `当前编辑：${name}`);
        const scrollTop = scroll.scrollTop;
        const rect = editor.current.el.getBoundingClientRect();
        const bounds = available({ localObstacles: !expanded });
        const batch = views.get(editor.current)?.batch?.element;
        if (batch) {
            const batchHeight = Math.min(bounds.bottom, ...bounds.bottomObstacles.map(area => area.top)) - bounds.top;
            const batchParent = batchHeight < compactBatchHeight ? scroll : panel;
            if (batch.parentNode !== batchParent) {
                const active = documentRef.activeElement;
                batchParent.insertBefore(batch, batchParent === panel ? footer : null);
                if (batch.contains(active)) active.focus({ preventScroll: true });
            }
        }
        panel.style.maxHeight = `${bounds.height}px`;
        panel.classList.toggle('overlaps-canvas-navigation', Boolean(bounds.navOverlap));
        panel.style.minWidth = `${Math.min(280, bounds.width)}px`;
        if (expanded) {
            ordinary.editorChanged();
            if (!expandedRect?.manual) {
                const width = Math.min(860, bounds.width);
                const height = Math.min(680, bounds.height, Math.max(160, windowRef.innerHeight - bounds.top * 2));
                const { left, top } = solvePlacement({
                    rect, footprint: readCardFootprint(editor.current.el, rect), bounds, preferredWidth: width,
                    height, minHeight: height, fallbackHeight: height, fixedSize: true, ports: readNeighborObstacles()
                });
                expandedRect = { left, top, width, height };
            }
            const width = Math.min(expandedRect.width, bounds.width), height = Math.min(expandedRect.height, bounds.height);
            panel.style.setProperty('--image-parameter-available-height', `${bounds.height}px`);
            panel.style.width = `${width}px`; panel.style.height = `${height}px`;
            panel.style.left = `${clamp(expandedRect.left, bounds.left, Math.min(bounds.maxPanelLeft, bounds.right - width))}px`;
            panel.style.top = `${clamp(expandedRect.top, bounds.top, Math.max(bounds.top, bounds.bottom - height))}px`;
            heightHandle.setAttribute('aria-valuenow', String(Math.round(height)));
            widthHandle.setAttribute('aria-valuenow', String(Math.round(width)));
            sizePrompt();
            scroll.scrollTop = scrollTop;
            return;
        }
        const compactImport = editor.current.type === 'ImageImport' && panel.dataset.importMode !== 'url';
        const modeWidth = editor.current.parameterRoot.querySelector('.image-import-mode-shell')?.offsetWidth || 112;
        const desiredWidth = editor.current.type === 'CameraControl' ? 300 : compactImport ? modeWidth + 72 : currentWidthPreference();
        // Position with the same minimum width that CSS actually renders.
        const width = Math.min(Math.max(desiredWidth, Math.min(280, bounds.width)), bounds.width);
        panel.style.width = `${width}px`;
        panel.style.height = '';
        const footprint = readCardFootprint(editor.current.el, rect);
        const zoom = state.canvas?.zoom || 1;
        const frame = { rect, footprint, bounds, preferredWidth: width, zoom, resizing: state.resizing?.node === editor.current };
        const requiredHeight = editor.current.type === 'ImageImport' && panel.dataset.importMode === 'url' ? panel.offsetHeight : 0;
        const moving = state.canvas?.isPanning || canvasContainer?.classList.contains('is-zooming');
        const placement = ordinary.position(editor.current, frame, requiredHeight, () => {
            sizePrompt();
            const height = panel.offsetHeight;
            const fixedHeight = height - scroll.clientHeight;
            // Keep a field and footer usable. URL replacement needs its apply action inside the scroll area.
            const minHeight = Math.min(height, fixedHeight + 64);
            const fallbackHeight = panel.dataset.importMode === 'url' ? height : Math.min(height, fixedHeight + 140);
            const nextRun = !moving && measureNextRun(batch, rect, footprint, zoom);
            return { height, promptShrink: measurePromptShrink(), minHeight, fallbackHeight, nextRun, ports: moving ? [] : readNeighborObstacles() };
        }, state.canvas, moving);
        // Native scrolling can clamp when the transform changes.
        if (moving && (canvasContainer?.scrollLeft || canvasContainer?.scrollTop)) ordinary.measurementsChanged();
        applyOrdinaryPlacement(placement);
        sizePrompt();
        // Measuring at the viewport limit can temporarily remove overflow and
        // clamp the browser's scroll offset. Restore it after final layout.
        scroll.scrollTop = scrollTop;
    }
    function schedulePosition() {
        ordinary.measurementsChanged();
        if (positionFrame !== null || panel.hidden) return;
        positionFrame = windowRef.requestAnimationFrame(() => {
            positionFrame = null;
            position();
        });
    }
    function positionDuringViewportMove() {
        if (panel.hidden || isDocked() || !editor.current?.el?.isConnected) return;
        if (expanded) {
            if (!expandedRect?.manual) schedulePosition();
            return;
        }
        entrance.stopRelocation();
        const canReuseLayout = editor.current.type !== 'ColorReset' && !workflowSidebarMoving
            && !views.get(editor.current)?.settingsPopup?.matches(':popover-open');
        const placement = canReuseLayout && ordinary.panTo(editor.current, state.canvas);
        if (!placement) return position({ viewportFrame: true });
        applyOrdinaryPlacement(placement);
    }
    expandButton.addEventListener('click', () => {
        if (expandButton.disabled) return;
        finishGesture(true); expanded = !expanded; expandedRect = null; updateMode(); position(); surfaces?.bringToFront?.(panel);
    });
    const toolbar = documentRef.getElementById('toolbar');
    if (toolbar) {
        for (const event of ['focusin', 'focusout', 'pointerenter', 'pointerleave', 'transitionend']) toolbar.addEventListener(event, schedulePosition);
        new windowRef.MutationObserver(schedulePosition).observe(toolbar, { attributes: true, subtree: true, attributeFilter: ['class', 'aria-expanded', 'open', 'hidden'] });
        new windowRef.MutationObserver(schedulePosition).observe(documentRef.body, { attributes: true, attributeFilter: ['class'] });
    }
    function sidebarChanged() {
        schedulePosition();
        documentRef.dispatchEvent(new windowRef.Event('cainflow:canvas-sidebar-changed'));
    }
    const workflowSidebar = documentRef.getElementById('workflow-sidebar');
    for (const sidebar of [agent, workflowSidebar]) {
        if (!sidebar) continue;
        new windowRef.MutationObserver(sidebarChanged).observe(sidebar, { attributes: true, attributeFilter: ['class', 'hidden', 'style'] });
        if (windowRef.ResizeObserver) new windowRef.ResizeObserver(sidebarChanged).observe(sidebar);
        sidebar.addEventListener('transitionend', sidebarChanged);
    }
    // The workflow drawer can slide without resizing or mutating another attribute.
    const trackWorkflowSidebar = event => {
        if (event.target !== workflowSidebar || event.propertyName !== 'translate') return;
        workflowSidebarMoving = event.type === 'transitionrun';
        schedulePosition();
    };
    for (const type of ['transitionrun', 'transitionend', 'transitioncancel']) {
        workflowSidebar?.addEventListener(type, trackWorkflowSidebar);
    }
    canvasContainer?.addEventListener('scroll', schedulePosition, { passive: true });
    if (toastContainer) {
        // Invalidate the gesture cache on insertion/removal and when a
        // progress handle becomes an alert without changing size.
        new windowRef.MutationObserver(schedulePosition).observe(toastContainer, {
            childList: true, subtree: true, attributeFilter: ['role']
        });
        toastContainer.addEventListener('transitionend', event => {
            if (event.target === toastContainer) schedulePosition();
        });
    }
    if (windowRef.ResizeObserver) {
        if (toastContainer) new windowRef.ResizeObserver(schedulePosition).observe(toastContainer);
        const observePanelBounds = new windowRef.ResizeObserver(() => {
            if (!expanded && !isDocked()) schedulePosition();
        });
        for (const element of [panel, toolbar, canvasContainer,
            documentRef.getElementById('canvas-navigation'), documentRef.getElementById('prompt-agent-form')]) {
            if (element) observePanelBounds.observe(element);
        }
    }
    if (windowRef.ResizeObserver) new windowRef.ResizeObserver(() => {
        if (isDocked()) schedulePosition();
    }).observe(dock);
    panel.addEventListener('click', event => {
        if (editor.current?.type === 'ImageGenerate' && !expanded &&
            event.target.closest('[data-parameter-action="generate"]:enabled, [data-image-batch-retry]:enabled')) {
            ordinary.holdForRun(editor.current);
        }
    }, true);
    for (const type of ['pointerdown', 'click', 'keydown', 'input']) {
        panel.addEventListener(type, event => {
            // A field edit keeps its anchor while the node geometry is unchanged.
            ordinary.interactionChanged(!event.target.closest('[data-parameter-action], [data-parameter-resize], [data-image-batch-retry], [data-image-batch-toggle]'));
        }, true);
    }
    function finishGesture(cancelled = false) {
        const previous = gesture;
        if (!previous) return;
        gesture = null; panel.classList.remove('is-dragging', 'is-resizing');
        if (cancelled || previous.dockType && (panel.closest('[inert]')
            || dockResizeBoundsChanged(previous.dockBounds, dockWidthBounds()))) {
            widths[previous.group] = previous.preferredWidth;
            if (previous.dockType) dockWidthPreferences.set(previous.dockType, previous.dockPreferredWidth);
            expandedRect = previous.expandedRect;
        } else if (previous.changed && previous.dockType) {
            persistDockWidth(previous.dockType);
        } else if (!expanded && previous.changed) persistWidthPreference(previous.group);
        if (previous.handle.hasPointerCapture?.(previous.id)) previous.handle.releasePointerCapture(previous.id);
        position();
    }
    for (const [handle, kind] of [[dragHandle, 'drag'], [widthHandle, 'width'], [heightHandle, 'height'], [cornerHandle, 'both']]) {
        handle.addEventListener('pointerdown', event => {
            if (event.button !== 0 || panel.hidden || handle.hidden || handle.getAttribute('aria-disabled') === 'true' || (!expanded && kind !== 'width')) return;
            event.preventDefault(); event.stopPropagation(); finishGesture(true);
            const rect = panel.getBoundingClientRect();
            const dockType = isDocked() ? editor.current.type : null;
            gesture = { kind, id: event.pointerId, handle, x: event.clientX, y: event.clientY,
                rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
                group: widthGroup(), preferredWidth: currentWidthPreference(), dockType, dockPreferredWidth: dockWidthPreferences.get(dockType),
                dockBounds: dockType ? dockWidthBounds() : null,
                expandedRect: expandedRect ? { ...expandedRect } : null, changed: false };
            if (expandedRect) expandedRect.manual = true;
            panel.classList.add(kind === 'drag' ? 'is-dragging' : 'is-resizing'); handle.setPointerCapture?.(event.pointerId);
        });
        handle.addEventListener('lostpointercapture', event => { if (gesture?.id === event.pointerId) finishGesture(true); });
        handle.addEventListener('keydown', event => {
            if (handle.hidden) return;
            if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
            if (!expanded && !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
            event.preventDefault(); event.stopPropagation(); finishGesture(true);
            if (isDocked()) {
                const { min, max } = dockWidthBounds();
                const width = Math.round(panel.getBoundingClientRect().width);
                const step = event.key === 'ArrowLeft' ? 10 : -10;
                const requested = event.key === 'Home' ? min : event.key === 'End' ? max : width + step;
                const next = clamp(requested, min, max);
                if (next !== width) {
                    dockWidthPreferences.set(editor.current.type, next);
                    persistDockWidth(editor.current.type);
                    positionDock();
                }
                return;
            }
            const rect = panel.getBoundingClientRect(), bounds = available();
            const dx = event.key === 'ArrowRight' ? 10 : event.key === 'ArrowLeft' ? -10 : 0;
            if (expandedRect) expandedRect.manual = true;
            const dy = event.key === 'ArrowDown' ? 10 : event.key === 'ArrowUp' ? -10 : 0;
            if (!expanded) {
                widths[widthGroup()] = clamp(event.key === 'Home' ? 280 : event.key === 'End' ? 960 : rect.width + dx, 280, 960);
                persistWidthPreference(widthGroup());
            } else if (kind === 'drag') {
                expandedRect.left = clamp(rect.left + dx, 12, Math.max(12, windowRef.innerWidth - rect.width - 12));
                expandedRect.top = clamp(rect.top + dy, bounds.top, Math.max(bounds.top, windowRef.innerHeight - rect.height - 12));
            } else {
                const maxWidth = Math.max(1, windowRef.innerWidth - rect.left - 12), maxHeight = Math.max(1, windowRef.innerHeight - rect.top - 12);
                if (kind !== 'height') expandedRect.width = clamp(event.key === 'Home' ? 280 : event.key === 'End' ? maxWidth : rect.width + dx, Math.min(280, bounds.width), maxWidth);
                if (kind !== 'width') expandedRect.height = clamp(event.key === 'Home' ? 160 : event.key === 'End' ? maxHeight : rect.height + dy, Math.min(160, bounds.height), maxHeight);
            }
            position();
        });
    }
    windowRef.addEventListener('pointermove', event => {
        if (!gesture || event.pointerId !== gesture.id) return;
        event.preventDefault(); event.stopPropagation();
        const { rect, kind } = gesture, dx = event.clientX - gesture.x, dy = event.clientY - gesture.y;
        if (gesture.dockType) {
            if (panel.closest('[inert]')) { finishGesture(true); return; }
            const { min, max } = dockWidthBounds();
            const startWidth = Math.round(rect.width);
            const next = clamp(Math.round(startWidth - dx), min, max);
            gesture.changed = next !== startWidth;
            dockWidthPreferences.set(gesture.dockType, gesture.changed ? next : gesture.dockPreferredWidth);
            positionDock();
            return;
        }
        const bounds = available();
        if (!expanded) {
            gesture.changed = dx !== 0;
            widths[gesture.group] = gesture.changed ? clamp(rect.width + dx, 280, 960) : gesture.preferredWidth;
        } else if (kind === 'drag') {
            expandedRect.left = clamp(rect.left + dx, 12, Math.max(12, windowRef.innerWidth - rect.width - 12));
            expandedRect.top = clamp(rect.top + dy, bounds.top, Math.max(bounds.top, windowRef.innerHeight - rect.height - 12));
        } else {
            if (kind !== 'height') expandedRect.width = clamp(rect.width + dx, Math.min(280, bounds.width), Math.max(1, windowRef.innerWidth - rect.left - 12));
            if (kind !== 'width') expandedRect.height = clamp(rect.height + dy, Math.min(160, bounds.height), Math.max(1, windowRef.innerHeight - rect.top - 12));
        }
        position();
    });
    windowRef.addEventListener('pointerup', event => {
        if (gesture?.id === event.pointerId) finishGesture();
    });
    windowRef.addEventListener('pointercancel', event => { if (gesture?.id === event.pointerId) finishGesture(true); });
    windowRef.addEventListener('blur', () => { cancelDeferredRetouchDock(); finishGesture(true); });
    windowRef.addEventListener('keydown', event => {
        if (event.key !== 'Escape' || event.isComposing) return;
        cancelDeferredRetouchDock();
        if (!gesture?.dockType) return;
        if (panel.closest('[inert]')) { finishGesture(true); return; }
        event.preventDefault(); event.stopImmediatePropagation();
        finishGesture(true);
    }, true);
    documentRef.addEventListener('cainflow:canvas-transform', () => {
        if (!isDocked()) schedulePosition();
    });
    // The canvas transform has already been applied in this animation frame.
    documentRef.addEventListener('cainflow:canvas-pan-frame', positionDuringViewportMove);
    documentRef.addEventListener('cainflow:canvas-zoom-frame', () => {
        if (!expanded) positionDuringViewportMove();
    });
    // Focused form controls can defer the usual transform event after wheel zoom.
    documentRef.addEventListener(CANVAS_GEOMETRY_SETTLED_EVENT, () => {
        if (!isDocked() && !expanded) schedulePosition();
    });
    windowRef.addEventListener('resize', () => { schedulePosition(); });

    return {
        position, schedulePosition, positionSettingsPopup, updateMode, isDocked,
        dockLeft: type => dock.getBoundingClientRect().right - dockWidth(type, dockWidthBounds()),
        setWidthHandleHidden: hidden => { widthHandle.hidden = hidden; },
        cancelGesture: () => finishGesture(true),
        closeLayout() { finishGesture(true); expanded = false; expandedRect = null; colorPreview.hidden = true; colorPreview.removeAttribute('src'); },
        editorChanged: ordinary.editorChanged,
        formToggled(target) {
            if (target.matches('details')) ordinary.disclosureChanged();
            schedulePosition();
        }
    };
}
