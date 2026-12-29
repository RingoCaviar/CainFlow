const clamp = (value, minimum, maximum) => Math.max(minimum, Math.min(maximum, value));
const gap = 12;
const widthTolerance = 32;
const returnClearance = 12;

function placementOrigin({ rect, preferredWidth, zoom = 1 }) {
    return [rect.left, rect.top, preferredWidth, zoom];
}
function editGeometry({ rect, footprint, bounds }, box) {
    return [rect.width, rect.height, footprint.left, footprint.right, footprint.top, footprint.bottom,
        bounds.left, bounds.top, bounds.right, bounds.bottom, bounds.maxPanelLeft,
        availableBottom(bounds, box.left, box.width)];
}
function sameGeometry(first, second) {
    // Translated edges can round to different subpixels on successive frames.
    return first.every((value, index) => Math.abs(value - second[index]) < 0.02);
}
function blockedLeftRanges(top, width, height, ports) {
    const gap = 4;
    const blocked = [];
    for (const rect of ports) {
        if (rect.bottom + gap <= top || rect.top - gap >= top + height) continue;
        // The panel's left edge cannot start in this range without covering the port.
        blocked.push([rect.left - width - gap, rect.right + gap]);
    }
    return blocked;
}
function avoidNeighborPorts(left, minLeft, maxLeft, blocked) {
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
    const canMoveLeft = leftward >= minLeft;
    const canMoveRight = rightward <= maxLeft;
    if (canMoveLeft && (!canMoveRight || left - leftward <= rightward - left)) return leftward;
    return canMoveRight ? rightward : null;
}
function availableBottom(bounds, left, width) {
    let bottom = bounds.bottom;
    for (const area of bounds.bottomObstacles ?? []) {
        if (left < area.right && left + width > area.left) bottom = Math.min(bottom, area.top);
    }
    return bottom;
}

export function solvePlacement(measurement, previous) {
    const { bounds } = measurement;
    let box = placeInBounds(measurement, previous);
    // A side change to clear the navigation may move the editor under an
    // alert. Check each higher obstacle against the updated footprint.
    for (const area of bounds.bottomObstacles ?? []) {
        if (box.left >= area.right || box.left + box.width <= area.left || box.top + box.maxHeight <= area.top) continue;
        if (box.top + measurement.height <= area.top) {
            box.maxHeight = area.top - box.top;
            continue;
        }
        const height = area.top - bounds.top;
        box = placeInBounds({ ...measurement, bounds: { ...bounds, bottom: area.top, height },
            height: Math.min(measurement.height, height), fallbackHeight: Math.min(measurement.fallbackHeight, height) }, previous);
    }
    return box;
}

function placeInBounds(measurement, previous) {
    const { rect, footprint, bounds, preferredWidth, height, minHeight, fallbackHeight, ports, fixedSize } = measurement;
    const rightEdge = Math.max(bounds.left, footprint.right + gap);
    const leftEdge = Math.min(bounds.right, footprint.left - gap);
    const rightRoom = rightEdge <= bounds.maxPanelLeft ? bounds.right - rightEdge : 0;
    const leftRoom = leftEdge - bounds.left;
    const sideRoom = Math.max(rightRoom, leftRoom);
    const below = Math.max(bounds.top, footprint.bottom + gap);
    const belowRoom = bounds.bottom - below;
    const minSideWidth = Math.min(280, bounds.width);
    let width = preferredWidth, top, maxHeight;
    let side = 'below', compactSide = false;
    const centered = clamp(rect.left + rect.width / 2 - width / 2, bounds.left, bounds.right - width);
    let left = centered;
    function clearSideAt(y, preferRight) {
        const blocked = blockedLeftRanges(y, width, Math.min(height, bounds.bottom - y), ports);
        const clear = x => !blocked.some(([start, end]) => x > start && x < end);
        const rightClear = rightRoom >= width && clear(rightEdge);
        if (preferRight && rightClear) return 'right';
        if (leftRoom >= width && clear(leftEdge - width)) return 'left';
        return rightClear ? 'right' : null;
    }
    // Scroll the body before moving sideways. A small dead band prevents
    // repeated switches when panning along the minimum usable height.
    const sideWidth = previous?.side === 'left' ? leftRoom : rightRoom;
    const keepSide = (previous?.side === 'left' || previous?.side === 'right')
        && sideWidth >= (previous.compactSide ? minSideWidth : Math.max(minSideWidth, preferredWidth - widthTolerance));
    const belowThreshold = fixedSize ? height : minHeight + (keepSide ? returnClearance : 0);
    if (belowRoom >= belowThreshold) {
        top = below;
        maxHeight = belowRoom;
    } else if (sideRoom >= (fixedSize ? preferredWidth : minSideWidth)) {
        width = Math.min(width, keepSide ? sideWidth : sideRoom);
        // Check both adjacent edges before shifting past a column of neighboring cards.
        const onRight = keepSide ? previous.side === 'right' : rightRoom >= leftRoom;
        // Keep even a narrowed editor next to the card, away from the top of the viewport.
        compactSide = width < preferredWidth && (!keepSide || previous.compactSide);
        top = clamp(rect.top, bounds.top, bounds.bottom - height);
        maxHeight = bounds.bottom - top;
        const clearSide = clearSideAt(top, onRight);
        if (keepSide && clearSide !== previous.side) return placeInBounds(measurement);
        side = clearSide ?? (onRight ? 'right' : 'left');
        left = side === 'right' ? rightEdge : leftEdge - width;
    } else {
        // Overlap the lower part of the card if necessary, never flip above it.
        maxHeight = fallbackHeight;
        top = bounds.bottom - maxHeight;
        const right = Math.min(bounds.right - width, bounds.maxPanelLeft);
        const keepCorner = previous?.side === 'corner';
        const preferRight = keepCorner ? previous.left > (bounds.left + right) / 2 : rightRoom >= leftRoom;
        const blocked = blockedLeftRanges(top, width, maxHeight, ports);
        const covered = x => blocked.filter(([start, end]) => x > start && x < end).length;
        const preferred = preferRight ? right : bounds.left;
        const other = preferRight ? bounds.left : right;
        left = avoidNeighborPorts(preferred, bounds.left, right, blocked)
            ?? (covered(other) < covered(preferred) ? other : preferred);
        side = 'corner';
    }
    left = Math.min(left, bounds.maxPanelLeft);
    let shift = 0;
    if (side === 'below') {
        const blocked = blockedLeftRanges(top, width, Math.min(height, maxHeight), ports);
        const start = left;
        // Keep the editor centered when clearing a row of ports would take it away from the card.
        const maxShift = Math.min(rect.width, width) / 3;
        const minLeft = Math.max(bounds.left, start - maxShift);
        const maxLeft = Math.min(bounds.right - width, bounds.maxPanelLeft, start + maxShift);
        const nearby = avoidNeighborPorts(start, minLeft, maxLeft, blocked);
        if (nearby !== null) {
            left = nearby;
            shift = left - start;
        } else if (sideRoom >= width) {
            // Leave the row below reachable if the full editor fits beside the selected card.
            const sideTop = clamp(rect.top, bounds.top, bounds.bottom - height);
            const clearSide = clearSideAt(sideTop, keepSide ? previous.side === 'right' : rightRoom >= leftRoom);
            if (clearSide) {
                side = clearSide;
                left = side === 'right' ? rightEdge : leftEdge - width;
                top = sideTop;
                maxHeight = bounds.bottom - top;
            }
        }
    }
    const detached = side === 'corner' || rect.right < bounds.left || rect.left > bounds.right
        || rect.bottom < bounds.top || rect.top > bounds.bottom
        || left > rightEdge + gap || left + width < leftEdge - gap;
    const heightLimit = maxHeight < height ? maxHeight : Infinity;
    return { width, maxHeight, left, top, detached, side, shift, compactSide, heightLimit, startLeft: left };
}

// Project only the selected card. Neighbor searches and side selection wait
// until release, so crossing a boundary cannot flip the editor mid-gesture.
function followCard({ rect, footprint, bounds, height }, box, start, canvas) {
    const scale = canvas.zoom / start.zoom;
    const project = (value, origin, from, to) => origin + to + (value - origin - from) * scale;
    const x = value => project(value, bounds.canvasLeft ?? 0, start.x, canvas.x);
    const y = value => project(value, bounds.canvasTop ?? 0, start.y, canvas.y);
    const width = Math.min(box.width, bounds.width);
    const right = Math.min(bounds.maxPanelLeft, bounds.right - width);
    let left = clamp(x(rect.left + rect.width / 2) - width / 2, bounds.left, right) + box.shift;
    let top = y(rect.top);
    switch (box.side) {
        case 'below': top = y(footprint.bottom) + gap; break;
        case 'left': left = x(footprint.left) - gap - width; break;
        case 'right': left = x(footprint.right) + gap; break;
        case 'corner': left = box.left; top = box.top; break;
    }
    left = clamp(left, bounds.left, right);
    // Walk the bottom edges from lowest to highest. A narrower alert must
    // not lift an editor travelling beside it along the navigation bar.
    let bottom = bounds.bottom;
    for (const area of bounds.bottomObstacles ?? []) {
        if (area.top >= bottom) continue;
        if (box.startLeft < area.right && box.startLeft + width > area.left) {
            const clearance = Math.max(0, area.left - left - width, left - area.right);
            bottom = Math.min(bottom, area.top + clearance);
            continue;
        }
        if (left >= area.right || left + width <= area.left) continue;
        // Slide around the corner on the side the editor approached from.
        const fromLeft = box.startLeft < area.left;
        const beside = fromLeft ? area.left - width : area.right;
        const across = Math.abs(left - beside);
        const depth = Math.min(bottom, top + Math.min(height, box.heightLimit)) - area.top;
        bottom = area.top;
        if (beside < bounds.left || beside > right) continue;
        if (across < depth) {
            left = beside;
            bottom += depth - across;
        } else if (across < 2 * depth) {
            left += (fromLeft ? -1 : 1) * (2 * depth - across);
        }
    }
    bottom = Math.min(bottom, availableBottom(bounds, left, width));
    const visibleHeight = Math.min(height, bottom - bounds.top, box.heightLimit);
    top = clamp(top, bounds.top, bottom - visibleHeight);
    const maxHeight = box.side === 'corner' ? visibleHeight : Math.min(box.heightLimit, bottom - top);
    return { ...box, width, left, top, maxHeight };
}

export function createOrdinaryPanelPlacement(onSideChange) {
    let anchor = null;
    let editing = false;
    let holdingRun = false;
    let pan = null;

    return {
        editorChanged() { anchor = null; pan = null; editing = false; holdingRun = false; },
        holdForRun(node) { holdingRun = anchor?.node === node; pan = null; },
        interactionChanged(isEditing) { editing = isEditing; },
        disclosureChanged() { editing = false; },
        measurementsChanged() { pan = null; },

        position(node, frame, requiredHeight, measureContent, canvas, moving = false) {
            pan = null;
            if (!moving && !anchor?.moving && (editing || holdingRun) && anchor?.node === node && !frame.resizing && requiredHeight <= anchor.box.maxHeight + 1
                && sameGeometry(placementOrigin(frame), anchor.origin)) {
                const { box } = anchor;
                const { bounds, footprint } = frame;
                // A lower editor follows the actual preview and controls as they appear or disappear.
                const followsBottom = box.side === 'below' && Math.abs(box.top - (footprint.bottom + gap)) > 0.02;
                if (holdingRun && !followsBottom && box.left >= bounds.left && box.left <= bounds.maxPanelLeft && box.left + box.width <= bounds.right + 0.02) {
                    const bottom = availableBottom(bounds, box.left, box.width);
                    const maxHeight = Math.min(box.maxHeight, bottom - bounds.top);
                    const top = clamp(box.top, bounds.top, bottom - maxHeight);
                    return top === box.top && maxHeight === box.maxHeight ? box : { ...box, top, maxHeight };
                }
                if (editing && sameGeometry(editGeometry(frame, box), anchor.geometry)) return box;
            }
            editing = false;
            holdingRun = false;
            const measurement = { ...frame, ...measureContent() };
            const previous = anchor?.node === node && !frame.resizing ? anchor : null;
            const viewport = canvas && { x: canvas.x, y: canvas.y, zoom: canvas.zoom };
            const changed = viewport && previous?.viewport && (viewport.x !== previous.viewport.x
                || viewport.y !== previous.viewport.y || viewport.zoom !== previous.viewport.zoom);
            const origin = placementOrigin(frame);
            const settling = previous && (previous.moving || changed);
            const sticky = settling || (previous?.sticky && sameGeometry(origin, previous.origin)
                && sameGeometry(editGeometry(frame, previous.box), previous.geometry) && measurement.height === previous.height);
            let box;
            if (moving && previous) {
                box = followCard(measurement, previous.box, viewport, viewport);
            } else {
                box = solvePlacement(measurement, sticky ? previous.box : null);
                // Check the running layout before opening below, without leaving
                // a gap for an invisible cancel button or an empty status row.
                const run = measurement.nextRun;
                if (box.side === 'below' && run) {
                    const projected = solvePlacement({
                        ...measurement, footprint: { ...measurement.footprint, bottom: run.bottom },
                        height: measurement.height + run.row, minHeight: measurement.minHeight + run.row
                    });
                    if (projected.side !== 'below' && projected.side !== 'corner') box = projected;
                }
                if (settling && previous.box.side !== box.side) onSideChange?.(previous.box, box);
            }
            anchor = { node, origin, geometry: editGeometry(frame, box), viewport, moving, sticky, box, height: measurement.height };
            if (moving) pan = { node, measurement, viewport, box };
            return box;
        },

        panTo(node, canvas) {
            if (!canvas || !pan || pan.node !== node || ![canvas.x, canvas.y, canvas.zoom].every(Number.isFinite)) return null;
            anchor.box = followCard(pan.measurement, pan.box, pan.viewport, canvas);
            return anchor.box;
        }
    };
}
