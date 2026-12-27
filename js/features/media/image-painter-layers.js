import { createMediaUtils } from './media-utils.js';

const UNDO_LIMIT = 20;
const ARROW_HEAD = 20;

function drawShape(ctx, shape, firstPoint = 0) {
    const { type, color, strokeWidth, points, start, end } = shape;
    ctx.beginPath();
    ctx.lineCap = ctx.lineJoin = 'round';
    ctx.strokeStyle = color;
    ctx.lineWidth = strokeWidth;
    if (type === 'pen') {
        ctx.moveTo(points[firstPoint].x, points[firstPoint].y);
        if (points.length === 1) ctx.lineTo(points[0].x, points[0].y);
        for (let i = firstPoint + 1; i < points.length; i++) ctx.lineTo(points[i].x, points[i].y);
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
    ctx.stroke();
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

export function createPainterLayers(image, canvas, draft) {
    const ink = canvas.getContext('2d');
    const live = draft.getContext('2d');
    const history = [];
    let archive = null;
    let lastPoint = 0;
    let bounds = null;

    function resize(layer) {
        layer.width = image.naturalWidth;
        layer.height = image.naturalHeight;
    }

    function initialize() {
        resize(image);
        resize(canvas);
        resize(draft);
    }

    function preview(shape) {
        if (shape.type === 'pen') {
            drawShape(live, shape, lastPoint);
            lastPoint = shape.points.length - 1;
        } else {
            if (bounds) live.clearRect(...bounds);
            bounds = previewBounds(shape);
            drawShape(live, shape);
        }
    }

    function commit(shape) {
        // Replay this stroke once from its samples, including any still waiting for a frame.
        drawShape(ink, shape);
        if (bounds) live.clearRect(...bounds);
        else if (lastPoint) live.clearRect(0, 0, draft.width, draft.height);
        bounds = null;
        lastPoint = 0;
        history.push(shape);
        if (history.length > UNDO_LIMIT) {
            // Allocate a checkpoint only after the first stroke leaves the undo window.
            if (!archive) {
                archive = canvas.ownerDocument.createElement('canvas');
                resize(archive);
            }
            drawShape(archive.getContext('2d'), history.shift());
        }
    }

    function undo() {
        if (!history.length) return false;
        history.pop();
        ink.clearRect(0, 0, canvas.width, canvas.height);
        if (archive) ink.drawImage(archive, 0, 0);
        for (const shape of history) drawShape(ink, shape);
        return history.length > 0;
    }

    async function exportPng() {
        // Input is locked during save. Reuse the empty draft instead of allocating another full-sized surface.
        draft.hidden = true;
        try {
            live.drawImage(image, 0, 0);
            live.drawImage(canvas, 0, 0);
            const blob = await new Promise(resolve => draft.toBlob(resolve, 'image/png'));
            if (!blob) throw new Error('无法生成标注图片');
            return createMediaUtils({}).blobToDataUrl(blob);
        } finally {
            live.clearRect(0, 0, draft.width, draft.height);
            draft.hidden = false;
        }
    }

    function dispose() {
        image.removeAttribute('src');
        canvas.width = draft.width = 0;
        if (archive) archive.width = 0;
        history.length = 0;
    }

    return { initialize, preview, commit, undo, exportPng, dispose };
}
