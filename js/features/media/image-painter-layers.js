import { createMediaUtils } from './media-utils.js';

const UNDO_LIMIT = 20;
const ARROW_HEAD = 20;
const MASK_COLOR = '#ff354e';

function textBounds(ctx, { start, fontSize, text }) {
    ctx.font = fontSize + 'px sans-serif';
    const lines = text.split('\n');
    return [start.x, start.y, Math.max(...lines.map(line => ctx.measureText(line).width)), lines.length * fontSize * 1.2];
}

// Concentric paths keep the result independent of the distance between pointer
// samples. Scale each pass by its remaining coverage so the core reaches opacity.
function strokeBrush(ctx, { strokeWidth, hardness = 1, opacity = 1 }, dot) {
    const feather = strokeWidth * (1 - hardness);
    // Keep every pass representable on an 8-bit canvas, even at 1% opacity.
    const passes = Math.max(1, Math.min(32, Math.round(255 * opacity), Math.ceil(feather / 2)));
    for (let i = 0; i < passes; i++) {
        ctx.lineWidth = strokeWidth - i * feather / passes;
        ctx.globalAlpha = opacity / (passes - i * opacity);
        if (dot) {
            ctx.beginPath();
            ctx.arc(dot.x, dot.y, ctx.lineWidth / 2, 0, Math.PI * 2);
            ctx.fillStyle = ctx.strokeStyle;
            ctx.fill();
        } else ctx.stroke();
    }
}

// A 1 px mask dab centred at an integer corner spreads over four pixels,
// none of which can reach the binary selection threshold.
function pixelCenter({ x, y }) {
    return { x: Math.floor(x) + 0.5, y: Math.floor(y) + 0.5 };
}

function drawShape(ctx, shape, firstPoint = 0) {
    const { type, color, strokeWidth, points, start, end } = shape;
    ctx.save();
    if (type === 'text') {
        ctx.font = shape.fontSize + 'px sans-serif';
        ctx.textBaseline = 'top';
        ctx.fillStyle = color;
        shape.text.split('\n').forEach((line, i) =>
            ctx.fillText(line, start.x, start.y + (i * 1.2 + 0.1) * shape.fontSize));
        ctx.restore();
        return;
    }
    ctx.beginPath();
    ctx.lineCap = ctx.lineJoin = 'round';
    ctx.strokeStyle = type === 'mask' ? MASK_COLOR : (color || '#000');
    ctx.lineWidth = strokeWidth;
    if (points) {
        if (type === 'eraser' || (type === 'mask' && shape.erase)) ctx.globalCompositeOperation = 'destination-out';
        const snap = type === 'mask' && strokeWidth === 1;
        const startPoint = snap ? pixelCenter(points[firstPoint]) : points[firstPoint];
        ctx.moveTo(startPoint.x, startPoint.y);
        let dot = startPoint;
        for (let i = firstPoint + 1; i < points.length; i++) {
            const { x, y } = snap ? pixelCenter(points[i]) : points[i];
            if (x !== startPoint.x || y !== startPoint.y) dot = null;
            ctx.lineTo(x, y);
        }
        // Some canvas backends ignore zero-length lines, even with round caps.
        if (!dot || firstPoint === 0) strokeBrush(ctx, shape, dot);
    } else if (type === 'rect') {
        ctx.rect(start.x, start.y, end.x - start.x, end.y - start.y);
    } else if (type === 'circle') {
        ctx.arc(start.x, start.y, Math.hypot(end.x - start.x, end.y - start.y), 0, 2 * Math.PI);
    } else {
        ctx.moveTo(start.x, start.y);
        ctx.lineTo(end.x, end.y);
        if (type === 'arrow') {
            const angle = Math.atan2(end.y - start.y, end.x - start.x);
            for (const a of [angle - Math.PI / 6, angle + Math.PI / 6]) {
                ctx.moveTo(end.x, end.y);
                ctx.lineTo(end.x - ARROW_HEAD * Math.cos(a), end.y - ARROW_HEAD * Math.sin(a));
            }
        }
    }
    if (!points) {
        if (shape.fillColor && (type === 'circle' || type === 'rect')) {
            ctx.globalAlpha = shape.fillOpacity ?? 1;
            ctx.fillStyle = shape.fillColor;
            ctx.fill();
        }
        if (shape.stroke !== false || (type !== 'circle' && type !== 'rect')) {
            ctx.globalAlpha = shape.opacity ?? 1;
            ctx.stroke();
        }
    }
    ctx.restore();
}

// Include the stroke, antialiasing fringe and both ends of the arrowhead.
function previewBounds({ type, start, end, strokeWidth }) {
    const padding = strokeWidth / 2 + 2 + (type === 'arrow' ? ARROW_HEAD : 0);
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    if (type === 'circle') {
        const r = Math.hypot(dx, dy) + padding;
        return [start.x - r, start.y - r, 2 * r, 2 * r];
    }
    return [Math.min(start.x, end.x) - padding, Math.min(start.y, end.y) - padding,
        Math.abs(dx) + 2 * padding, Math.abs(dy) + 2 * padding];
}

function targets(shape) {
    if (shape.type === 'mask') return ['mask'];
    if (shape.type === 'eraser' && shape.erase === 'alpha') return ['ink', 'alpha'];
    return ['ink'];
}

// Repaint only the new part of an eraser stroke when opacity is below 100%.
// Otherwise overlapping pointer samples erase the same pixels repeatedly.
function brushBounds(shape, first) {
    const pad = shape.strokeWidth / 2 + 2;
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    for (let i = first; i < shape.points.length; i++) {
        const { x, y } = shape.points[i];
        left = Math.min(left, x - pad);
        top = Math.min(top, y - pad);
        right = Math.max(right, x + pad);
        bottom = Math.max(bottom, y + pad);
    }
    return [Math.floor(left), Math.floor(top), Math.ceil(right - left) + 1, Math.ceil(bottom - top) + 1];
}

function journal() {
    return { done: [], redo: [], checkpoint: {}, floor: 0 };
}

export function createPainterLayers(image, canvas, draft) {
    const display = { ink: canvas.getContext('2d') };
    const live = draft.getContext('2d');
    const edits = journal();
    const mask = journal();
    let savedMask, archivedMask;
    let history = edits;
    let lastPoint = null;
    let bounds = null;
    let moveFrom = null;
    let picker;

    function resize(layer) {
        layer.width = image.naturalWidth;
        layer.height = image.naturalHeight;
    }

    function initialize() {
        resize(image);
        resize(canvas);
        resize(draft);
    }

    // The image stays an <img> until the first operation that changes its alpha.
    // Only allocate a mask or a checkpoint when the user actually needs it.
    function context(layers, name) {
        if (layers[name]) return layers[name];
        const layer = canvas.ownerDocument.createElement('canvas');
        resize(layer);
        const ctx = layer.getContext('2d');
        if (name === 'alpha') ctx.drawImage(image, 0, 0);
        if (layers === display) {
            layer.className = 'painter-layer painter-' + name;
            layer.setAttribute('aria-hidden', 'true');
            layer.style.transform = canvas.style.transform;
            if (name === 'alpha') {
                image.hidden = true;
                canvas.before(layer);
            } else {
                layer.hidden = history !== mask;
                layer.style.opacity = '0.5';
                draft.before(layer);
            }
        }
        layers[name] = ctx;
        return ctx;
    }

    function paint(layers, shape, first = 0) {
        for (const name of targets(shape)) {
            // An empty ink checkpoint is unchanged by an eraser.
            if (name === 'ink' && !layers.ink && shape.type === 'eraser') continue;
            drawShape(context(layers, name), shape, first);
        }
    }

    function replay(name, clip, pending) {
        const ctx = context(display, name);
        ctx.save();
        if (clip) {
            ctx.beginPath();
            ctx.rect(...clip);
            ctx.clip();
        }
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        const archived = history.checkpoint[name]?.canvas;
        if (archived) ctx.drawImage(archived, 0, 0);
        else if (name === 'alpha') ctx.drawImage(image, 0, 0);
        for (const shape of history.done) {
            if (shape.type !== 'move' && targets(shape).includes(name)) drawShape(ctx, shape);
        }
        if (pending) drawShape(ctx, pending);
        ctx.restore();
    }

    function preview(shape) {
        const first = lastPoint ?? 0;
        if (shape.type === 'eraser' || shape.type === 'mask') {
            if (shape.opacity < 1 || shape.hardness < 1) {
                const clip = brushBounds(shape, first);
                for (const name of targets(shape)) replay(name, clip, shape);
            } else paint(display, shape, first);
            lastPoint = shape.points.length - 1;
        } else if (shape.type === 'pen') {
            if (shape.opacity < 1) draft.style.opacity = String(shape.opacity);
            drawShape(live, { ...shape, opacity: 1 }, first);
            lastPoint = shape.points.length - 1;
        } else {
            if (bounds) live.clearRect(...bounds);
            bounds = previewBounds(shape);
            drawShape(live, shape);
        }
    }

    function record(shape) {
        const { done, checkpoint } = history;
        history.redo.length = 0;
        done.push(shape);
        // Text moves refer to the original command. Delay flattening that text
        // until its last reversible move leaves the undo window.
        history.floor = Math.max(history.floor, done.length - UNDO_LIMIT);
        while (history.floor > 0) {
            if (done[0].type === 'text' && done.slice(history.floor).some(step => step.target === done[0])) break;
            const old = done.shift();
            if (old.type !== 'move') paint(checkpoint, old);
            if (old.type === 'mask') archivedMask = old;
            history.floor--;
        }
    }

    function commit(shape) {
        // A segmented preview overlaps at each join. Replace only that region
        // with a single path so exported pixels match undo/redo and checkpoints.
        if (lastPoint !== null && (shape.type === 'eraser' || shape.type === 'mask')) {
            const clip = brushBounds(shape, 0);
            for (const name of targets(shape)) replay(name, clip, shape);
        } else paint(display, shape);
        if (bounds) live.clearRect(...bounds);
        else if (shape.type === 'pen') live.clearRect(0, 0, draft.width, draft.height);
        draft.style.opacity = '';
        bounds = null;
        lastPoint = null;
        record(shape);
    }

    function textAt(point) {
        if (history !== edits) return null;
        for (let i = edits.done.length - 1; i >= edits.floor; i--) {
            const shape = edits.done[i];
            if (shape.type !== 'text') continue;
            const [x, y, width, height] = textBounds(display.ink, shape);
            if (point.x >= x && point.y >= y && point.x <= x + width && point.y <= y + height) return shape;
        }
        return null;
    }

    function previewMove(shape, start) {
        const original = shape.start;
        const { x, y } = moveFrom || original;
        const [, , width, height] = textBounds(display.ink, shape);
        const pad = shape.fontSize;
        const clip = [Math.floor(Math.min(x, start.x) - pad), Math.floor(Math.min(y, start.y) - pad),
            Math.ceil(width + Math.abs(start.x - x) + 2 * pad), Math.ceil(height + Math.abs(start.y - y) + 2 * pad)];
        shape.start = start;
        replay('ink', clip);
        moveFrom = start;
        shape.start = original;
    }

    function moveText(shape, start) {
        moveFrom = null;
        const previous = shape.start;
        if (previous.x !== start.x || previous.y !== start.y) {
            shape.start = start;
            record({ type: 'move', target: shape, previous, start });
        }
        replay('ink');
    }

    const canUndo = () => history.done.length > history.floor;
    const canRedo = () => history.redo.length > 0;
    const hasEdits = () => edits.done.length > 0 || Boolean(edits.checkpoint.ink || edits.checkpoint.alpha);

    function undo() {
        if (!canUndo()) return false;
        const shape = history.done.pop();
        history.redo.push(shape);
        if (shape.type === 'move') shape.target.start = shape.previous;
        for (const name of targets(shape)) replay(name);
        return canUndo();
    }

    function redo() {
        if (!canRedo()) return false;
        const shape = history.redo.pop();
        history.done.push(shape);
        if (shape.type === 'move') {
            shape.target.start = shape.start;
            replay('ink');
        } else paint(display, shape);
        return canRedo();
    }

    function showMask(visible) {
        history = visible ? mask : edits;
        if (display.mask) display.mask.canvas.hidden = !visible;
    }

    function composite(ctx, x = 0, y = 0) {
        ctx.drawImage(display.alpha?.canvas || image, -x, -y);
        ctx.drawImage(canvas, -x, -y);
    }

    function sample(x, y) {
        if (!(x >= 0 && y >= 0 && x < canvas.width && y < canvas.height)) return null;
        if (!picker) {
            const pixel = canvas.ownerDocument.createElement('canvas');
            pixel.width = pixel.height = 1;
            picker = pixel.getContext('2d', { willReadFrequently: true });
        }
        picker.clearRect(0, 0, 1, 1);
        composite(picker, Math.floor(x), Math.floor(y));
        const [r, g, b, a] = picker.getImageData(0, 0, 1, 1).data;
        return a ? '#' + [r, g, b].map(c => c.toString(16).padStart(2, '0')).join('') : null;
    }

    // A binary PNG with transparent selected pixels is consumed by the image
    // generation node. Never burn the red overlay into the image or the mask.
    function prepareMask(checkOnly = false) {
        const src = display.mask;
        if (!src) return false;
        let selected = false;
        for (let y = 0; y < draft.height; y += 128) {
            const strip = src.getImageData(0, y, draft.width, Math.min(128, draft.height - y));
            const data = strip.data;
            for (let i = 0; i < data.length; i += 4) {
                if (checkOnly && data[i + 3] >= 128) return true;
                data[i] = data[i + 1] = data[i + 2] = 0;
                data[i + 3] = data[i + 3] >= 128 ? 0 : 255;
                if (!data[i + 3]) selected = true;
            }
            if (!checkOnly) live.putImageData(strip, 0, y);
        }
        return selected;
    }

    // Only inspect pixels if the mask changed since its last export. Erasing
    // everything or undoing back to the exported state needs no discard prompt.
    const maskVersion = () => mask.done.at(-1) || archivedMask;
    const markMaskSaved = () => { savedMask = maskVersion(); };
    const hasUnsavedMask = () => savedMask !== maskVersion() && prepareMask(true);

    async function encode(asMask) {
        // Saving locks input. Reuse the empty draft instead of another full-sized surface.
        draft.hidden = true;
        try {
            if (asMask) {
                if (!prepareMask()) return null;
            } else composite(live);
            const blob = await new Promise(resolve => draft.toBlob(resolve, 'image/png'));
            if (!blob) throw new Error('无法生成编辑图片');
            return createMediaUtils({}).blobToDataUrl(blob);
        } finally {
            live.clearRect(0, 0, draft.width, draft.height);
            draft.hidden = false;
        }
    }

    function dispose() {
        image.removeAttribute('src');
        draft.width = 0;
        for (const layers of [display, edits.checkpoint, mask.checkpoint]) {
            for (const ctx of Object.values(layers)) ctx.canvas.width = 0;
        }
        for (const entry of [edits, mask]) entry.done.length = entry.redo.length = 0;
    }

    return {
        initialize, preview, commit, textAt, previewMove, moveText, sample, showMask,
        undo, redo, canUndo, canRedo, hasEdits, markMaskSaved, hasUnsavedMask,
        exportPng: () => encode(false), exportMask: () => encode(true), dispose
    };
}
