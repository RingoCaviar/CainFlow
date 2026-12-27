import { getSurfaceCoordinator } from '../ui/surface-coordinator.js';
import { confirmAction } from '../ui/app-dialogs.js';
import { createPainterLayers } from './image-painter-layers.js';
import { painterMarkup, painterShortcuts, bindPalette } from './image-painter-controls.js';

function positiveSize(value, fallback) {
    return Math.max(1, Math.min(1024, Math.round(Number(value)) || fallback));
}

export function createImagePainterApi({
    state,
    showToast,
    documentRef = document,
    windowRef = window,
    requestAnimationFrameRef = requestAnimationFrame
}) {
    function openImagePainter(src, { onSave, onSaveCopy, saveLabel }) {
        const overlay = documentRef.createElement('div');
        overlay.className = 'painter-overlay';
        overlay.setAttribute('role', 'dialog');
        overlay.setAttribute('aria-label', '图片编辑');
        overlay.innerHTML = painterMarkup();
        documentRef.body.classList.add('preview-active');
        documentRef.body.appendChild(overlay);

        const find = selector => overlay.querySelector(selector);
        const field = name => find('#painter-' + name);
        const container = find('.painter-canvas-container');
        const img = find('.painter-source');
        const canvas = field('canvas');
        const layers = createPainterLayers(img, canvas, find('.painter-draft'));
        const cursor = find('.painter-cursor');
        const undoBtn = field('undo');
        const redoBtn = field('redo');
        const saveMore = field('save-more');
        const menu = field('save-options');
        const textBox = find('.painter-type');
        const textActions = find('.painter-type-actions');
        const input = field('text');
        const fontSize = field('font-size');
        const color = field('color');
        const fill = field('fill-color');
        const shapeStyle = field('shape-style');
        const sizeSlider = field('size-slider');
        const sizeValue = field('size-value');
        const buttons = overlay.querySelectorAll('[data-tool]');
        const palette = bindPalette(overlay, windowRef, setColor);
        container.classList.toggle('painter-composited', state.canvasGpuAccelerationEnabled !== false);

        let ready = false;
        let saving = false;
        let viewFrame = null;
        let strokeFrame = null;
        let strokeRect = null;
        let scale = 1, offsetX = 0, offsetY = 0;
        let tool = 'pen';
        let returnTool = 'pen';
        let pickFill = false;
        let brush = 'pen';
        const sizes = { pen: 4, eraser: 32, mask: 48, shape: 4 };
        const brushSettings = { pen: {}, eraser: {}, shape: {}, mask: {} };
        let useFill = false;
        let eraseMask = false;
        let shape = null;
        let pan = null;
        let textStart = null;
        let move = null;

        function historyState() {
            undoBtn.disabled = !layers.canUndo();
            redoBtn.disabled = !layers.canRedo();
        }

        function commit(operation) {
            layers.commit(operation);
            historyState();
        }

        function historyStep(forward) {
            if (saving || shape || move) return;
            if (textStart) finishText();
            if (forward ? redoBtn.disabled : undoBtn.disabled) return;
            if (forward) layers.redo();
            else layers.undo();
            historyState();
        }

        function setSize(value) {
            sizes[brush] = positiveSize(value, sizes[brush]);
            sizeSlider.value = sizeValue.value = sizes[brush];
        }

        function setColor(hex) {
            (useFill ? fill : color).value = hex;
            if (textStart) updateText();
        }

        function settings() {
            strokeRect = null;
            const closed = tool === 'rect' || tool === 'circle';
            const stroke = !closed || shapeStyle.value !== 'fill';
            const colored = ['pen', 'text', 'picker'].includes(tool) || (brush === 'shape' && stroke);
            const filled = closed && shapeStyle.value !== 'stroke';
            useFill = filled && (!stroke || useFill);
            const visible = new Set([tool]);
            if (colored) visible.add('color');
            if (filled) visible.add('fill');
            if (stroke && !['text', 'picker'].includes(tool)) visible.add('width');
            if (visible.has('width') && tool !== 'mask') visible.add('opacity');
            for (const section of overlay.querySelectorAll('[data-for]')) {
                section.hidden = !section.dataset.for.split(' ').some(name => visible.has(name));
            }
            find('.painter-colors').hidden = !colored && !filled;
            field('width-name').textContent = brush === 'shape' ? '线宽' : '大小';
            field('color-name').textContent = closed ? '描边' : '颜色';
            palette.sync((useFill ? fill : color).value);
            setSize(sizes[brush]);
            find('.painter-settings').scrollLeft = 0;
        }

        function selectTool(next) {
            if (saving || shape || move || (next === 'mask' && !onSaveCopy)) return;
            if (next !== tool) finishText();
            if (next === 'picker' && tool !== 'picker') {
                returnTool = ['eraser', 'mask'].includes(tool) ? 'pen' : tool;
                pickFill = useFill;
            }
            tool = next;
            brush = Object.hasOwn(sizes, tool) ? tool : 'shape';
            for (const name of ['opacity', 'hardness']) {
                const range = field(name);
                range.value = brushSettings[brush][name] ?? 100;
                range.nextElementSibling.value = range.value + '%';
            }
            for (const button of buttons) {
                const active = button.dataset.tool === tool;
                button.classList.toggle('active', active);
                button.setAttribute('aria-pressed', String(active));
                if (active) field('active-name').textContent = button.getAttribute('aria-label');
            }
            const mask = tool === 'mask';
            layers.showMask(mask);
            find('.painter-save-group').hidden = mask;
            field('save-mask').hidden = !mask;
            cursor.hidden = true;
            container.dataset.mode = tool;
            settings();
            historyState();
        }

        for (const button of buttons) {
            if (button.dataset.tool === 'mask' && !onSaveCopy) button.hidden = true;
            button.addEventListener('click', () => selectTool(button.dataset.tool));
        }
        for (const button of [field('mask-add'), field('mask-erase')]) {
            button.addEventListener('click', () => {
                eraseMask = button === field('mask-erase');
                field('mask-add').setAttribute('aria-pressed', String(!eraseMask));
                field('mask-erase').setAttribute('aria-pressed', String(eraseMask));
            });
        }
        for (const control of [fill, color]) {
            control.addEventListener('focus', () => { useFill = control === fill; });
            control.addEventListener('input', () => {
                useFill = control === fill;
                palette.sync(control.value);
                updateText();
            });
        }
        shapeStyle.addEventListener('change', settings);
        sizeSlider.addEventListener('input', () => setSize(sizeSlider.value));
        sizeValue.addEventListener('input', () => {
            if (sizeValue.value) sizeSlider.value = sizes[brush] = positiveSize(sizeValue.value, sizes[brush]);
        });
        sizeValue.addEventListener('change', () => setSize(sizeValue.value));
        for (const name of ['opacity', 'hardness', 'fill-opacity']) {
            const range = field(name);
            range.addEventListener('input', () => {
                if (name !== 'fill-opacity') brushSettings[brush][name] = range.value;
                range.nextElementSibling.value = range.value + '%';
            });
        }

        function updateView() {
            strokeRect = null;
            cursor.hidden = true;
            container.style.setProperty('--check-size', `calc(var(--painter-board-check-size) / ${scale})`);
            const transform = `translate(${offsetX}px, ${offsetY}px) scale(${scale})`;
            for (const layer of container.querySelectorAll('.painter-layer')) layer.style.transform = transform;
            updateText();
        }

        function resetView() {
            viewFrame = null;
            if (!img.naturalWidth || !overlay.isConnected) return;
            const rect = container.getBoundingClientRect();
            if (!rect.width || !rect.height) return onResize();
            const pad = Math.min(100, rect.width / 4, rect.height / 4);
            scale = Math.min((rect.width - pad) / canvas.width, (rect.height - pad) / canvas.height);
            offsetX = (rect.width - canvas.width * scale) / 2;
            offsetY = (rect.height - canvas.height * scale) / 2;
            updateView();
            ready = true;
        }
        function onResize() {
            if (viewFrame === null) viewFrame = requestAnimationFrameRef(resetView);
        }
        img.onload = () => {
            layers.initialize();
            onResize();
        };
        img.onerror = () => {
            cleanup();
            showToast?.('无法加载原图，请重新打开图片', 'error');
        };
        img.src = src;
        windowRef.addEventListener('resize', onResize);

        function getPos(e) {
            strokeRect ??= canvas.getBoundingClientRect();
            return { x: (e.clientX - strokeRect.left) / scale, y: (e.clientY - strokeRect.top) / scale };
        }
        container.addEventListener('wheel', e => {
            e.preventDefault();
            if (!ready || move || shape || pan) return;
            const zoom = Math.max(0.05, Math.min(50, scale * (e.deltaY > 0 ? 0.9 : 1.1)));
            const p = getPos(e);
            offsetX += p.x * (scale - zoom);
            offsetY += p.y * (scale - zoom);
            scale = zoom;
            updateView();
        }, { passive: false });

        // The input follows image coordinates. Its drag handle stays usable at any zoom.
        function updateText() {
            if (!textStart) return;
            const x = offsetX + textStart.x * scale;
            const y = offsetY + textStart.y * scale;
            const pixels = positiveSize(fontSize.value, 32) * scale;
            textBox.style.transform = `translate(${x}px, ${y}px)`;
            input.style.color = color.value;
            input.style.fontSize = pixels + 'px';
            input.style.width = '1px';
            input.style.width = Math.max(100, input.scrollWidth + 5) + 'px';
            input.rows = input.value.split('\n').length;
            textActions.style.left = Math.max(0, Math.min(x, container.clientWidth - 78)) + 'px';
            const toolbarY = y >= 46 ? y - 44 : y + input.offsetHeight + 6;
            textActions.style.top = Math.max(0, Math.min(toolbarY, container.clientHeight - 40)) + 'px';
        }
        function finishText(discard = false) {
            if (!textStart) return;
            if (!discard && input.value.trim()) {
                commit({ type: 'text', start: textStart, text: input.value,
                    fontSize: positiveSize(fontSize.value, 32), color: color.value });
            }
            textStart = null;
            input.value = '';
            textBox.hidden = textActions.hidden = true;
        }
        input.addEventListener('input', updateText);
        fontSize.addEventListener('input', updateText);
        fontSize.addEventListener('change', () => {
            fontSize.value = positiveSize(fontSize.value, 32);
            updateText();
        });
        field('text-apply').addEventListener('click', () => finishText());
        field('text-move').addEventListener('keydown', e => {
            const delta = { ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0] }[e.key];
            if (!delta || !textStart) return;
            e.preventDefault();
            textStart.x += delta[0];
            textStart.y += delta[1];
            updateText();
        });

        function beginStroke(p) {
            const mask = tool === 'mask';
            const style = {
                type: tool, strokeWidth: sizes[brush], color: color.value,
                opacity: mask ? 1 : Number(field('opacity').value) / 100
            };
            if (brush !== 'shape') {
                return { ...style, points: [p], hardness: mask ? 1 : Number(field('hardness').value) / 100,
                    erase: mask ? eraseMask : field('erase-mode').value };
            }
            const closed = tool === 'rect' || tool === 'circle';
            return { ...style, start: p, end: p, stroke: !closed || shapeStyle.value !== 'fill',
                fillColor: closed && shapeStyle.value !== 'stroke' ? fill.value : null,
                fillOpacity: Number(field('fill-opacity').value) / 100 };
        }

        function onMouseDown(e) {
            if (!ready || saving || shape || move || pan || e.target === input) return;
            if (e.button === 1 || (e.button === 0 && e.altKey)) {
                e.preventDefault();
                pan = { x: e.clientX - offsetX, y: e.clientY - offsetY };
                container.classList.add('panning');
                cursor.hidden = true;
                return;
            }
            if (e.button !== 0) return;
            if (textActions.contains(e.target)) {
                if (e.target.closest('#painter-text-move')) {
                    move = { x: e.clientX, y: e.clientY, start: textStart };
                    e.preventDefault();
                }
                return;
            }
            const p = getPos(e);
            if (tool === 'picker') {
                const hex = layers.sample(p.x, p.y);
                if (!hex) return;
                useFill = pickFill;
                selectTool(returnTool);
                setColor(hex);
                palette.sync(hex);
            } else if (tool === 'text') {
                finishText();
                const hit = layers.textAt(p);
                if (hit) {
                    move = { x: e.clientX, y: e.clientY, start: hit.start, hit };
                } else if (p.x >= 0 && p.x < canvas.width && p.y >= 0 && p.y < canvas.height) {
                    textStart = p;
                    textBox.hidden = textActions.hidden = false;
                    updateText();
                    input.focus({ preventScroll: true });
                }
            } else {
                shape = beginStroke(p);
            }
        }

        function previewStroke() {
            strokeFrame = null;
            if (shape) layers.preview(shape);
            if (move?.hit && move.to) layers.previewMove(move.hit, move.to);
        }

        function showCursor(e) {
            if (brush === 'shape' || saving || pan || !ready) return;
            const point = getPos(e);
            const diameter = sizes[brush] * scale;
            cursor.style.width = cursor.style.height = diameter + 'px';
            cursor.style.transform = `translate(${offsetX + point.x * scale - diameter / 2}px, ${offsetY + point.y * scale - diameter / 2}px)`;
            cursor.hidden = false;
        }

        function onMouseMove(e) {
            if (pan) {
                offsetX = e.clientX - pan.x;
                offsetY = e.clientY - pan.y;
                updateView();
                return;
            }
            if (move) {
                move.to = { x: move.start.x + (e.clientX - move.x) / scale, y: move.start.y + (e.clientY - move.y) / scale };
                if (!move.hit) {
                    textStart = move.to;
                    updateText();
                    return;
                }
            } else if (shape) {
                const p = getPos(e);
                if (shape.points) shape.points.push(p);
                else shape.end = p;
            } else return;
            if (strokeFrame === null) strokeFrame = requestAnimationFrameRef(previewStroke);
        }

        function onMouseUp() {
            if (strokeFrame !== null) windowRef.cancelAnimationFrame(strokeFrame);
            strokeFrame = null;
            if (pan) container.classList.remove('panning');
            if (move?.hit && move.to) {
                layers.moveText(move.hit, move.to);
                historyState();
            }
            if (shape) commit(shape);
            move = shape = pan = null;
            strokeRect = null;
        }

        container.addEventListener('mousedown', onMouseDown);
        container.addEventListener('mousemove', showCursor);
        container.addEventListener('mouseleave', () => { cursor.hidden = true; });
        windowRef.addEventListener('mousemove', onMouseMove);
        windowRef.addEventListener('mouseup', onMouseUp);
        windowRef.addEventListener('blur', onMouseUp);

        function cleanup() {
            img.onload = img.onerror = null;
            if (viewFrame !== null) windowRef.cancelAnimationFrame(viewFrame);
            if (strokeFrame !== null) windowRef.cancelAnimationFrame(strokeFrame);
            palette.dispose();
            overlay.classList.remove('active');
            documentRef.body.classList.remove('preview-active');
            const removeOverlay = () => {
                overlay.remove();
                layers.dispose();
            };
            const fade = overlay.getAnimations?.().find(animation => animation.transitionProperty === 'opacity');
            if (fade) fade.finished.then(removeOverlay, removeOverlay);
            else removeOverlay();
            windowRef.removeEventListener('mousemove', onMouseMove);
            windowRef.removeEventListener('mouseup', onMouseUp);
            windowRef.removeEventListener('blur', onMouseUp);
            windowRef.removeEventListener('resize', onResize);
            documentRef.removeEventListener('keydown', onKey);
        }

        const primary = field('save');
        if (saveLabel) {
            primary.title = field('save-current').textContent = saveLabel;
            primary.setAttribute('aria-label', saveLabel);
            primary.textContent = '保存标记副本';
        }
        saveMore.hidden = !onSaveCopy;

        function setMenu(open) {
            saveMore.setAttribute('aria-expanded', String(open));
            menu.hidden = !open;
        }

        async function save(destination) {
            if (saving || !ready) return;
            onMouseUp();
            finishText();
            setMenu(false);
            saving = true;
            overlay.setAttribute('aria-busy', 'true');
            const mask = destination === 'mask';
            let returnToDrawing = false;
            try {
                const data = mask ? await layers.exportMask() : await layers.exportPng();
                if (!data) {
                    showToast?.('请先涂抹需要重绘的区域', 'warning');
                    return;
                }
                if (destination === 'current') await onSave(data);
                else await onSaveCopy(data, { mask });
                // A mask is a separate output. Keep any regular drawing available for saving.
                if (mask && layers.hasEdits()) {
                    layers.markMaskSaved();
                    returnToDrawing = true;
                } else cleanup();
            } catch (error) {
                console.warn('Saving edited image failed:', error);
                showToast?.(error.message || '保存编辑结果失败，请重试', 'error');
            } finally {
                saving = false;
                overlay.removeAttribute('aria-busy');
                if (returnToDrawing) selectTool('pen');
            }
        }

        async function saveImage(destination) {
            if (layers.hasUnsavedMask() && !await confirmAction({
                documentRef, title: '还有未导出的重绘遮罩',
                message: '仅保存图片会丢弃遮罩。也可以返回编辑器，先导出遮罩。',
                confirmLabel: '仅保存图片', cancelLabel: '返回编辑器'
            })) return;
            return save(destination);
        }
        primary.addEventListener('click', () => saveImage('current'));
        field('save-current').addEventListener('click', () => saveImage('current'));
        field('save-copy').addEventListener('click', () => saveImage('copy'));
        field('save-mask').addEventListener('click', () => save('mask'));
        saveMore.addEventListener('click', e => {
            setMenu(menu.hidden);
            if (!menu.hidden && e.detail === 0) field('save-current').focus();
        });
        overlay.addEventListener('click', e => {
            if (!e.target.closest('.painter-save-group')) setMenu(false);
        });
        undoBtn.addEventListener('click', () => historyStep(false));
        redoBtn.addEventListener('click', () => historyStep(true));
        field('cancel').addEventListener('click', () => { if (!saving) cleanup(); });

        function onKey(e) {
            const top = getSurfaceCoordinator(documentRef)?.topModal();
            if ((top && top !== overlay) || saving || e.isComposing) return;
            if (e.key === 'Escape') {
                if (!e.target) return cleanup();
                if (!menu.hidden) {
                    setMenu(false);
                    saveMore.focus({ preventScroll: true });
                } else if (!palette.close()) {
                    if (textStart) finishText(true);
                    else cleanup();
                }
                return;
            }
            const key = e.key.toLowerCase();
            if (e.ctrlKey || e.metaKey) {
                if (key === 's') {
                    e.preventDefault();
                    if (tool === 'mask') save('mask');
                    else saveImage('current');
                } else if (key === 'enter' && textStart) {
                    e.preventDefault();
                    finishText();
                } else if ((key === 'z' || key === 'y') && !e.target.matches?.('input[type="number"],textarea')) {
                    e.preventDefault();
                    historyStep(e.shiftKey || key === 'y');
                }
                return;
            }
            if (!e.altKey && !e.target.matches?.('input,textarea,select') && painterShortcuts.has(key)) {
                selectTool(painterShortcuts.get(key));
            }
        }

        selectTool('pen');
        documentRef.addEventListener('keydown', onKey);
        getSurfaceCoordinator(documentRef)?.registerEscape(overlay, onKey);
        requestAnimationFrameRef(() => overlay.classList.add('active'));
    }

    return { openImagePainter };
}
