export function moveSettingsCard(rows, keyOf, from, to, after) {
    const groups = new Map();
    for (const row of rows) {
        const id = keyOf(row);
        if (!id) continue;
        if (!groups.has(id)) groups.set(id, []);
        groups.get(id).push(row);
    }
    if (from === to || !groups.has(from) || !groups.has(to)) return rows;
    const order = [...groups.keys()];
    const origin = order.indexOf(from);
    order.splice(origin, 1);
    const destination = order.indexOf(to) + Number(after);
    if (origin === destination) return rows;
    order.splice(destination, 0, from);
    const sorted = order.flatMap(id => groups.get(id));
    let position = 0;
    // Other providers and legacy rows keep their original slots.
    return rows.map(row => keyOf(row) ? sorted[position++] : row);
}

export function createOrderHandle(doc, label, disabled) {
    const button = doc.createElement('button');
    button.type = 'button';
    button.className = 'settings-order-handle';
    button.disabled = disabled;
    button.setAttribute('aria-label', '调整' + label + '的顺序');
    button.title = '拖动排序，或使用方向键移动';
    button.innerHTML = '<svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor" aria-hidden="true"><circle cx="5" cy="5" r="1.6"/><circle cx="11" cy="5" r="1.6"/><circle cx="5" cy="11" r="1.6"/><circle cx="11" cy="11" r="1.6"/></svg>';
    return button;
}

export function bindSettingsCardOrder(list, busy, commit) {
    const doc = list.ownerDocument;
    let drag, target, frame;

    function clearTarget() {
        if (target) delete target.dataset.dropEdge;
        target = null;
    }

    function finish() {
        if (!drag) return false;
        const { row, handle, pointer } = drag;
        drag = null;
        clearTarget();
        cancelAnimationFrame(frame);
        row.classList.remove('is-reordering');
        if (handle.hasPointerCapture(pointer)) handle.releasePointerCapture(pointer);
        doc.defaultView.removeEventListener('blur', finish);
        return true;
    }

    function preview() {
        cancelAnimationFrame(frame);
        clearTarget();
        const { x, y, horizontal, scroller, row } = drag;
        const hit = doc.elementFromPoint(x, y);
        if (!list.contains(hit)) return;
        const point = horizontal ? x : y;
        const start = horizontal ? 'left' : 'top';
        const end = horizontal ? 'right' : 'bottom';
        const cards = [...list.children].filter(card => card.dataset.orderId);
        const card = cards.find(item => point < item.getBoundingClientRect()[end]) || cards.at(-1);
        if (card && row !== card) {
            const rect = card.getBoundingClientRect();
            target = card;
            card.dataset.dropEdge = point < (rect[start] + rect[end]) / 2 ? 'before' : 'after';
        }
        const bounds = scroller.getBoundingClientRect();
        const near = point - bounds[start], far = bounds[end] - point;
        const step = near < 30 ? -Math.ceil((30 - near) / 3) : far < 30 ? Math.ceil((30 - far) / 3) : 0;
        const axis = horizontal ? 'scrollLeft' : 'scrollTop';
        const previous = scroller[axis];
        if (step) scroller[axis] += step;
        if (scroller[axis] !== previous) frame = requestAnimationFrame(preview);
    }

    list.addEventListener('pointerdown', event => {
        const handle = event.target.closest('.settings-order-handle:enabled');
        if (!handle || !event.isPrimary || event.button !== 0 || busy()) return;
        const row = handle.closest('[data-order-id]');
        if (row.parentElement !== list) return;
        event.preventDefault();
        const horizontal = getComputedStyle(list).flexDirection === 'row' && list.id === 'providers-list';
        drag = { row, handle, pointer: event.pointerId, horizontal, startX: event.clientX, startY: event.clientY,
            scroller: horizontal ? list : list.closest('.modal-body') };
        handle.setPointerCapture(event.pointerId);
        doc.defaultView.addEventListener('blur', finish);
    });
    list.addEventListener('pointermove', event => {
        if (drag?.pointer !== event.pointerId) return;
        drag.x = event.clientX;
        drag.y = event.clientY;
        if (!drag.active && Math.hypot(drag.x - drag.startX, drag.y - drag.startY) < 4) return;
        drag.active = true;
        drag.row.classList.add('is-reordering');
        preview();
    });
    list.addEventListener('pointerup', event => {
        if (drag?.pointer !== event.pointerId) return;
        const from = drag.row.dataset.orderId;
        if (drag.active) {
            drag.x = event.clientX;
            drag.y = event.clientY;
            preview();
        }
        const to = target?.dataset.orderId, after = target?.dataset.dropEdge === 'after';
        finish();
        if (to && !busy()) commit(from, to, after);
    });
    for (const type of ['pointercancel', 'lostpointercapture']) {
        list.addEventListener(type, event => { if (drag?.pointer === event.pointerId) finish(); });
    }
    list.addEventListener('keydown', event => {
        const handle = event.target.closest('.settings-order-handle:enabled');
        if (!handle || busy() || !['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)) return;
        event.preventDefault();
        event.stopPropagation();
        const card = handle.closest('[data-order-id]');
        const after = event.key === 'ArrowDown' || event.key === 'ArrowRight';
        const neighbor = after ? card.nextElementSibling : card.previousElementSibling;
        if (neighbor?.dataset.orderId) commit(card.dataset.orderId, neighbor.dataset.orderId, after);
    });
    return finish;
}
