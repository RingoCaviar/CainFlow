const clamp = (value, minimum, maximum) => Math.max(minimum, Math.min(maximum, value));

function placementOrigin({ rect, preferredWidth, zoom = 1 }, dx = 0, dy = 0) {
    return [rect.left + dx, rect.top + dy, preferredWidth, zoom];
}
function editGeometry({ rect, footprint, bounds }, dx = 0, dy = 0) {
    return [rect.width, rect.height, footprint.left + dx, footprint.right + dx, footprint.top + dy, footprint.bottom + dy,
        bounds.left, bounds.top, bounds.right, bounds.bottom, bounds.maxPanelLeft];
}
function sameGeometry(first, second) {
    // Translated edges can round to different subpixels on successive frames.
    return first.every((value, index) => Math.abs(value - second[index]) < 0.02);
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
export function solvePlacement({ rect, footprint, belowEdge = footprint.bottom, bounds, preferredWidth, height, minHeight, promptShrink = 0, fallbackHeight, ports, fixedSize }, dx = 0, dy = 0) {
    const gap = 12;
    const above = Math.min(bounds.bottom, footprint.top + dy - gap);
    const rightEdge = Math.max(bounds.left, footprint.right + dx + gap);
    const leftEdge = Math.min(bounds.right, footprint.left + dx - gap);
    const rightRoom = rightEdge <= bounds.maxPanelLeft ? bounds.right - rightEdge : 0;
    const leftRoom = leftEdge - bounds.left;
    const sideRoom = Math.max(rightRoom, leftRoom);
    // A projected result can use spare space below. Keep the full editor width when neither side fits it.
    const projectedBelow = belowEdge + dy + gap;
    const below = Math.max(bounds.top, footprint.bottom + dy + gap, sideRoom >= preferredWidth ? projectedBelow
        : Math.min(projectedBelow, bounds.bottom - height + promptShrink));
    const belowRoom = bounds.bottom - below, aboveRoom = above - bounds.top;
    const verticalRoom = Math.max(aboveRoom, belowRoom);
    // If neither orientation fits in full, keep the larger proportion of the editor.
    const compactSideFitsBetter = !fixedSize && sideRoom >= Math.min(280, bounds.width)
        && (verticalRoom < minHeight || sideRoom / preferredWidth > verticalRoom / height);
    let width = preferredWidth, top, maxHeight;
    let detached = false, vertical = true;
    const centered = clamp(rect.left + dx + rect.width / 2 - width / 2, bounds.left, bounds.right - width);
    let left = centered;
    if (belowRoom >= height - promptShrink) {
        top = below;
        maxHeight = belowRoom;
    } else if (sideRoom >= width || compactSideFitsBetter) {
        vertical = false;
        width = Math.min(width, sideRoom);
        // Check both adjacent edges before shifting past a column of neighboring cards.
        const onRight = rightRoom >= leftRoom;
        left = onRight ? rightEdge : leftEdge - width;
        // A narrower editor may wrap to more lines. Give it the full vertical space.
        top = width < preferredWidth ? bounds.top : clamp(rect.top + dy, bounds.top, bounds.bottom - height);
        maxHeight = bounds.bottom - top;
        const blocked = blockedLeftRanges(top, width, Math.min(height, maxHeight), ports, dx, dy);
        const clear = x => !blocked.some(([start, end]) => x > start && x < end);
        if (!clear(left)) {
            const opposite = onRight ? leftEdge - width : rightEdge;
            if (Math.min(rightRoom, leftRoom) >= width && clear(opposite)) left = opposite;
            else if (aboveRoom >= height) {
                vertical = true;
                top = above - height;
                maxHeight = height;
                left = centered;
            }
        }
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
        detached = true;
    }
    left = Math.min(left, bounds.maxPanelLeft);
    if (vertical && !detached) {
        const right = Math.min(bounds.right, bounds.maxPanelLeft + width);
        const blocked = blockedLeftRanges(top, width, Math.min(height, maxHeight), ports, dx, dy);
        left = avoidNeighborPorts(left, width, { left: bounds.left, right }, blocked);
    }
    detached ||= rect.right + dx < bounds.left || rect.left + dx > bounds.right
        || rect.bottom + dy < bounds.top || rect.top + dy > bounds.bottom
        || left > rightEdge + gap || left + width < leftEdge - gap;
    return { width, maxHeight, left, top, detached };
}

export function createOrdinaryPanelPlacement() {
    let anchor = null;
    let editing = false;
    let holdingRun = false;
    let pan = null;

    function place(node, measurement, dx = 0, dy = 0) {
        const box = solvePlacement(measurement, dx, dy);
        anchor = { node, origin: placementOrigin(measurement, dx, dy), geometry: editGeometry(measurement, dx, dy), box };
        return box;
    }

    return {
        editorChanged() { anchor = null; pan = null; editing = false; holdingRun = false; },
        holdForRun(node) { holdingRun = anchor?.node === node; pan = null; },
        interactionChanged(isEditing) { editing = isEditing; },
        disclosureChanged() { editing = false; },
        measurementsChanged() { pan = null; },

        position(node, frame, requiredHeight, measureContent, canvas) {
            pan = null;
            if ((editing || holdingRun) && anchor?.node === node && !frame.resizing && requiredHeight <= anchor.box.maxHeight + 1
                && sameGeometry(placementOrigin(frame), anchor.origin)) {
                // A new result can resize the card and add actions. Keep the open editor where the run started.
                const { box } = anchor;
                const { bounds } = frame;
                if (holdingRun && box.left >= bounds.left && box.left <= bounds.maxPanelLeft && box.left + box.width <= bounds.right + 0.02) {
                    const maxHeight = Math.min(box.maxHeight, bounds.bottom - bounds.top);
                    const top = clamp(box.top, bounds.top, bounds.bottom - maxHeight);
                    return top === box.top && maxHeight === box.maxHeight ? box : { ...box, top, maxHeight };
                }
                if (editing && sameGeometry(editGeometry(frame), anchor.geometry)) return box;
            }
            editing = false;
            holdingRun = false;
            const measurement = { ...frame, ...measureContent() };
            pan = canvas ? { node, measurement, x: canvas.x, y: canvas.y, zoom: canvas.zoom } : null;
            return place(node, measurement);
        },

        panTo(node, canvas) {
            if (!canvas || !pan || pan.node !== node || pan.zoom !== canvas.zoom ||
                ![canvas.x, canvas.y, canvas.zoom].every(Number.isFinite)) return null;
            const dx = canvas.x - pan.x, dy = canvas.y - pan.y;
            if (dx || dy) editing = false;
            return place(node, pan.measurement, dx, dy);
        }
    };
}
