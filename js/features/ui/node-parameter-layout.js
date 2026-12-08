const dockWidthKeys = new Map([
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
    setText, surfaces, cancelDeferredRetouchDock }) {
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
        ImageGenerate: 'cainflow_image_generate_parameter_width',
        ImageImport: 'cainflow_image_import_parameter_width',
        compactInput: 'cainflow_compact_input_parameter_width',
        ordinary: 'cainflow_ordinary_parameter_width'
    };
    const widths = {
        TextChat: readWidth(widthKeys.TextChat) ?? legacyWidth ?? 560,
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
    let ordinaryAnchor = null;
    let panLayout = null;
    let workflowSidebarMoving = false;
    let preserveOrdinaryAnchor = false;
    const expandButton = panel.querySelector('[data-parameter-action="expand"]');
    const dragHandle = panel.querySelector('.image-parameter-drag-handle');
    const widthHandle = panel.querySelector('[data-parameter-resize="width"]');
    const heightHandle = panel.querySelector('[data-parameter-resize="height"]');
    const cornerHandle = panel.querySelector('[data-parameter-resize="both"]');
    const clamp = (value, minimum, maximum) => Math.max(minimum, Math.min(maximum, value));
    const isDocked = () => dockWidthKeys.has(editor.current?.type);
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
    const available = () => {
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
        if (toastContainer?.childElementCount
            && windowRef.getComputedStyle(toastContainer).getPropertyValue('--reserve-parameter-toast-space').trim() === '1') {
            const feedback = toastContainer.getBoundingClientRect();
            if (feedback.width && feedback.height && feedback.right > left && feedback.left < right) {
                top = Math.max(top, feedback.bottom + 4);
            }
        }
        // Canvas navigation must not cover the
        // parameter footer, especially in short/narrow viewports.
        let bottom = windowRef.innerHeight - 12;
        for (const control of [documentRef.getElementById('canvas-navigation')]) {
            if (!control?.getClientRects().length) continue;
            const area = control.getBoundingClientRect();
            if (area.right > left && area.left < right) bottom = Math.min(bottom, area.top - 8);
        }
        // In narrow windows the horizontal navigation docks below Agent.
        // Keep its raised composer reachable when parameters are in front.
        if (agentPanel?.classList.contains('active') && agentPanel.classList.contains('needs-navigation-space') && !agentPanel.hidden) {
            const composer = documentRef.getElementById('prompt-agent-form')?.getBoundingClientRect();
            if (composer && composer.right > left && composer.left < right) bottom = Math.min(bottom, composer.top - 8);
        }
        bottom = Math.max(top + 1, bottom);
        const maxPanelLeft = clamp(agentEdge ?? right, left, right);
        return { left, right, bottom, width: right - left, height: Math.max(1, bottom - top), top, maxPanelLeft };
    };
    function updateMode() {
        const docked = isDocked();
        const canExpand = !docked && !['ImageImport', 'ImageSave', 'CameraControl'].includes(editor.current?.type);
        if (!canExpand) { expanded = false; expandedRect = null; }
        expandButton.hidden = expandButton.disabled = !canExpand;
        panel.classList.toggle('is-expanded', expanded);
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
    function position({ rememberPanLayout = false } = {}) {
        panLayout = null;
        // Keep the action under the pointer until the native button press ends.
        if (generate.matches(':active')) {
            schedulePosition();
            return;
        }
        positionPanel(rememberPanLayout);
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
        if (['TextChat', 'ImageGenerate'].includes(editor.current.type)) {
            const bounds = available();
            const trigger = view.groupButtons.get(view.group).getBoundingClientRect();
            const panelRect = panel.getBoundingClientRect();
            const image = editor.current.type === 'ImageGenerate';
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
            const placeBelow = below >= popup.scrollHeight || below >= above;
            const space = placeBelow ? below : above;
            popup.style.maxHeight = `${space}px`;
            popup.style.left = `${clamp(image ? panelRect.left : trigger.left, bounds.left, bounds.right - width)}px`;
            popup.style.top = `${clamp(placeBelow ? panelRect.bottom + 6 : aboveEdge - popup.offsetHeight,
                bounds.top, Math.max(bounds.top, bounds.bottom - popup.offsetHeight))}px`;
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
    function anchorGeometry(rect, footprint, bounds, width, dx = 0, dy = 0) {
        return [rect.left + dx, rect.top + dy, rect.width, rect.height, footprint.left + dx, footprint.right + dx,
            footprint.top + dy, footprint.bottom + dy, bounds.left, bounds.top, bounds.right, bounds.bottom, bounds.maxPanelLeft, width];
    }
    function readNeighborPortRects() {
        const rectangles = [];
        if (!canvasContainer) return rectangles;
        for (const dot of canvasContainer.querySelectorAll('.node-port .port-dot')) {
            if (editor.current.el.contains(dot)) continue;
            const rect = dot.getBoundingClientRect();
            if (rect.width && rect.height) rectangles.push(rect);
        }
        return rectangles;
    }
    function blockedLeftRanges(top, width, height, ports, offsetX, offsetY) {
        const gap = 4;
        const blocked = [];
        for (const rect of ports) {
            if (rect.bottom + offsetY + gap <= top || rect.top + offsetY - gap >= top + height) continue;
            // The panel's left edge cannot start in this range without covering the port.
            blocked.push([rect.left + offsetX - width - gap, rect.right + offsetX + gap]);
        }
        return blocked;
    }
    function avoidNeighborPorts(left, width, bounds, blocked) {
        if (!blocked.some(([start, end]) => left > start && left < end)) return left;

        blocked.sort(([a], [b]) => a - b);
        let rightward = left;
        for (const [start, end] of blocked) {
            if (rightward > start && rightward < end) rightward = end;
        }
        let leftward = left;
        for (const [start, end] of blocked.reverse()) {
            if (leftward > start && leftward < end) leftward = start;
        }
        const canMoveLeft = leftward >= bounds.left;
        const canMoveRight = rightward <= bounds.right - width;
        if (canMoveLeft && (!canMoveRight || left - leftward <= rightward - left)) return leftward;
        return canMoveRight ? rightward : left;
    }
    function chooseFallbackPosition(columns, rows, width, height, ports, dx, dy) {
        let best;
        let fewest = Infinity;
        const horizontal = { left: Math.min(...columns), right: Math.max(...columns) + width };
        for (const top of rows) {
            const blocked = blockedLeftRanges(top, width, height, ports, dx, dy);
            for (const left of columns) {
                const covered = blocked.reduce((count, [start, end]) => count + Number(left > start && left < end), 0);
                if (!covered) return { left, top };
                if (covered < fewest) { best = { left, top }; fewest = covered; }
            }
            // Prefer a clear corner on the next row to a clear position between corners.
            if (fewest > 0) {
                const shifted = avoidNeighborPorts(columns[0], width, horizontal, blocked);
                if (shifted !== columns[0]) {
                    best = { left: shifted, top };
                    fewest = 0;
                }
            }
        }
        return best;
    }
    function placeOrdinaryPanel({ rect, footprint, bounds, preferredWidth, height, minHeight, fallbackHeight, ports }, dx = 0, dy = 0) {
        const gap = 12;
        const below = Math.max(bounds.top, footprint.bottom + dy + gap);
        const above = Math.min(bounds.bottom, footprint.top + dy - gap);
        const rightEdge = Math.max(bounds.left, footprint.right + dx + gap);
        const leftEdge = Math.min(bounds.right, footprint.left + dx - gap);
        const belowRoom = bounds.bottom - below, aboveRoom = above - bounds.top;
        const rightRoom = rightEdge <= bounds.maxPanelLeft ? bounds.right - rightEdge : 0;
        const leftRoom = leftEdge - bounds.left;
        const sideRoom = Math.max(rightRoom, leftRoom);
        const verticalRoom = Math.max(aboveRoom, belowRoom);
        // If neither orientation fits in full, keep the larger proportion of the editor.
        const compactSideFitsBetter = sideRoom >= Math.min(280, bounds.width)
            && (verticalRoom < minHeight || sideRoom / preferredWidth > verticalRoom / height);
        let width = preferredWidth, top, maxHeight;
        let horizontalBounds = bounds;
        let left = clamp(rect.left + dx + rect.width / 2 - width / 2, bounds.left, bounds.right - width);
        if (belowRoom >= height) {
            top = below;
            maxHeight = belowRoom;
        } else if (sideRoom >= width || compactSideFitsBetter) {
            width = Math.min(width, sideRoom);
            const onRight = rightRoom >= leftRoom;
            left = onRight ? rightEdge : leftEdge - width;
            horizontalBounds = onRight ? { left, right: bounds.right } : { left: bounds.left, right: leftEdge };
            // A narrower editor may wrap to more lines. Give it the full vertical space.
            top = width < preferredWidth ? bounds.top : clamp(rect.top + dy, bounds.top, bounds.bottom - height);
            maxHeight = bounds.bottom - top;
        } else if (verticalRoom >= minHeight) {
            if (aboveRoom > belowRoom) {
                top = above - Math.min(height, aboveRoom);
                maxHeight = above - top;
            } else {
                top = below;
                maxHeight = belowRoom;
            }
        } else {
            // The card fills every usable opening. Keep the footer and some editable content
            // visible at the corner with the least overlap, leaving the canvas transform alone.
            maxHeight = fallbackHeight;
            const right = Math.min(bounds.right - width, bounds.maxPanelLeft);
            const bottom = bounds.bottom - maxHeight;
            const columns = rightRoom >= leftRoom ? [right, bounds.left] : [bounds.left, right];
            const rows = belowRoom >= aboveRoom ? [bottom, bounds.top] : [bounds.top, bottom];
            ({ left, top } = chooseFallbackPosition(columns, rows, width, maxHeight, ports, dx, dy));
            horizontalBounds = null;
        }
        left = Math.min(left, bounds.maxPanelLeft);
        if (horizontalBounds) {
            const portCheckHeight = width < preferredWidth ? maxHeight : Math.min(height, maxHeight);
            const right = Math.min(horizontalBounds.right, bounds.maxPanelLeft + width);
            const blocked = blockedLeftRanges(top, width, portCheckHeight, ports, dx, dy);
            left = avoidNeighborPorts(left, width, { left: horizontalBounds.left, right }, blocked);
        }
        if (panel.style.width !== `${width}px`) panel.style.width = `${width}px`;
        if (panel.style.maxHeight !== `${maxHeight}px`) panel.style.maxHeight = `${maxHeight}px`;
        if (panel.style.left !== `${left}px`) panel.style.left = `${left}px`;
        if (panel.style.top !== `${top}px`) panel.style.top = `${top}px`;
        const widthValue = String(Math.round(width));
        if (widthHandle.getAttribute('aria-valuenow') !== widthValue) widthHandle.setAttribute('aria-valuenow', widthValue);
        ordinaryAnchor = { node: editor.current, geometry: anchorGeometry(rect, footprint, bounds, preferredWidth, dx, dy),
            left, top, width, maxHeight };
    }
    function positionPanel(rememberPanLayout) {
        if (panel.hidden || !editor.current?.el?.isConnected) return;
        const name = editor.current.customTitle || editor.current.el.dataset.nodeTitle || nodeLabels[editor.current.type] || editor.current.type;
        const panelTitle = panel.querySelector('.image-parameter-title');
        setText(panelTitle, name);
        panelTitle.title = name;
        if (panel.dataset.mode === 'docked') {
            positionDock();
            return;
        }
        setText(targetContext, `当前编辑：${name}`);
        const scrollTop = scroll.scrollTop;
        const rect = editor.current.el.getBoundingClientRect();
        const bounds = available();
        const batch = views.get(editor.current)?.batch?.element;
        if (batch) {
            const batchParent = bounds.height < compactBatchHeight ? scroll : panel;
            if (batch.parentNode !== batchParent) {
                const active = documentRef.activeElement;
                batchParent.insertBefore(batch, batchParent === panel ? footer : null);
                if (batch.contains(active)) active.focus({ preventScroll: true });
            }
        }
        panel.style.maxHeight = `${bounds.height}px`;
        panel.style.minWidth = `${Math.min(280, bounds.width)}px`;
        if (expanded) {
            ordinaryAnchor = null;
            if (!expandedRect) {
                const width = Math.min(860, bounds.width);
                const height = Math.min(680, bounds.height, Math.max(160, windowRef.innerHeight - bounds.top * 2));
                expandedRect = { left: bounds.left + (bounds.width - width) / 2, top: (windowRef.innerHeight - height) / 2, width, height };
            }
            const width = Math.min(expandedRect.width, bounds.width), height = Math.min(expandedRect.height, bounds.height);
            panel.style.setProperty('--image-parameter-available-height', `${bounds.height}px`);
            panel.style.width = `${width}px`; panel.style.height = `${height}px`;
            panel.style.left = `${clamp(expandedRect.left, bounds.left, Math.max(bounds.left, bounds.right - width))}px`;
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
        // Ordinary edits keep controls under the pointer. Explicit disclosure
        // changes release this anchor so the new content can use the viewport.
        const geometry = anchorGeometry(rect, footprint, bounds, width);
        // A measured rectangle may round a translated edge to a slightly different subpixel.
        const importUrlFits = editor.current.type !== 'ImageImport' || panel.dataset.importMode !== 'url'
            || (ordinaryAnchor && panel.offsetHeight <= ordinaryAnchor.maxHeight + 1);
        if (preserveOrdinaryAnchor && importUrlFits && ordinaryAnchor?.node === editor.current &&
            geometry.every((value, index) => Math.abs(value - ordinaryAnchor.geometry[index]) < 0.02)) {
            panel.style.width = `${ordinaryAnchor.width}px`;
            panel.style.left = `${ordinaryAnchor.left}px`;
            panel.style.top = `${ordinaryAnchor.top}px`;
            panel.style.maxHeight = `${ordinaryAnchor.maxHeight}px`;
            widthHandle.setAttribute('aria-valuenow', String(Math.round(ordinaryAnchor.width)));
            sizePrompt();
            scroll.scrollTop = scrollTop;
            return;
        }
        preserveOrdinaryAnchor = false;
        sizePrompt();
        // The entrance tilts the surface. Anchor to its resting layout box.
        const height = panel.offsetHeight;
        // Keep one field and the footer in a free strip. When overlap is unavoidable,
        // leave several lines available for editing the prompt or scrolling the form.
        const fixedHeight = height - scroll.clientHeight;
        const minHeight = Math.min(height, fixedHeight + 64);
        // Original-file URL replacement has its apply action inside the scroll area.
        const fallbackHeight = panel.dataset.importMode === 'url' ? height : Math.min(height, fixedHeight + 140);
        const placement = { rect, footprint, bounds, preferredWidth: width, height, minHeight, fallbackHeight, ports: readNeighborPortRects() };
        placeOrdinaryPanel(placement);
        if (ordinaryAnchor.width < width) sizePrompt();
        // Some locate actions scroll the viewport natively. That offset can also
        // clamp as the transform changes, so keep measuring while it is nonzero.
        if (rememberPanLayout && state.canvas && !canvasContainer?.scrollLeft && !canvasContainer?.scrollTop) {
            const { x, y, zoom } = state.canvas;
            panLayout = { node: editor.current, ...placement, x, y, zoom };
        }
        // Measuring at the viewport limit can temporarily remove overflow and
        // clamp the browser's scroll offset. Restore it after final layout.
        scroll.scrollTop = scrollTop;
    }
    function schedulePosition() {
        panLayout = null;
        if (positionFrame !== null || panel.hidden) return;
        positionFrame = windowRef.requestAnimationFrame(() => { positionFrame = null; position(); });
    }
    function positionDuringCanvasPan() {
        if (expanded || panel.hidden || isDocked() || !editor.current?.el?.isConnected) return;
        const { x, y, zoom } = state.canvas || {};
        const canReuseLayout = editor.current.type !== 'ColorReset' && !workflowSidebarMoving && !views.get(editor.current)?.settingsPopup?.matches(':popover-open');
        if (!canReuseLayout || panLayout?.node !== editor.current || panLayout.zoom !== zoom ||
            ![x, y, zoom].every(Number.isFinite)) {
            if (positionFrame !== null) {
                windowRef.cancelAnimationFrame(positionFrame);
                positionFrame = null;
            }
            position({ rememberPanLayout: canReuseLayout });
            return;
        }
        const offsetX = x - panLayout.x, offsetY = y - panLayout.y;
        if (x !== panLayout.x || y !== panLayout.y) preserveOrdinaryAnchor = false;
        placeOrdinaryPanel(panLayout, offsetX, offsetY);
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
    for (const type of ['pointerdown', 'click', 'keydown', 'input']) {
        panel.addEventListener(type, event => {
            // Freeze only while editing. Execution/result layout must finish
            // settling before it becomes the anchor for the next edit.
            preserveOrdinaryAnchor = !event.target.closest('[data-parameter-action], [data-parameter-resize], [data-image-batch-retry], [data-image-batch-toggle]');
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
    documentRef.addEventListener('cainflow:canvas-pan-frame', positionDuringCanvasPan);
    windowRef.addEventListener('resize', () => { schedulePosition(); });

    return {
        position, schedulePosition, positionSettingsPopup, updateMode, isDocked,
        dockLeft: type => dock.getBoundingClientRect().right - dockWidth(type, dockWidthBounds()),
        setWidthHandleHidden: hidden => { widthHandle.hidden = hidden; },
        cancelGesture: () => finishGesture(true),
        closeLayout() { finishGesture(true); expanded = false; expandedRect = null; colorPreview.hidden = true; colorPreview.removeAttribute('src'); },
        releaseAnchor() { preserveOrdinaryAnchor = false; },
        resetAnchor() { ordinaryAnchor = null; panLayout = null; preserveOrdinaryAnchor = false; }
    };
}
