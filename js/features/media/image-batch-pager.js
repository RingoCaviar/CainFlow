export function createImagePageStep(documentRef, direction) {
    const previous = direction < 0;
    const button = documentRef.createElement('button');
    button.type = 'button';
    button.className = `image-save-preview-nav image-save-preview-${previous ? 'prev' : 'next'}`;
    button.dataset.direction = String(direction);
    button.title = previous ? '上一张' : '下一张';
    button.setAttribute('aria-label', button.title);
    const chevron = previous ? 'm15 6-6 6 6 6' : 'm9 6 6 6-6 6';
    button.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true" fill="none"
        stroke="currentColor" stroke-width="2.4">
        <path d="${chevron}"/>
    </svg>`;
    return button;
}

export function createImageBatchPager(documentRef) {
    const row = documentRef.createElement('div');
    row.className = 'image-batch-pager';
    row.setAttribute('role', 'group');
    row.setAttribute('aria-label', '图片翻页');
    const previous = createImagePageStep(documentRef, -1);
    const next = createImagePageStep(documentRef, 1);
    const counter = documentRef.createElement('button');
    counter.type = 'button';
    counter.className = 'image-node-result-count image-save-preview-counter';
    counter.dataset.nodeReadAction = 'true';
    counter.title = '查看整批图片';
    counter.setAttribute('aria-expanded', 'false');
    row.append(previous, counter, next);
    return row;
}

export function updateImageBatchPager(row, index, count, { wrap = false } = {}) {
    const [previous, counter, next] = row.children;
    if (!wrap) {
        previous.disabled = index === 0;
        next.disabled = index === count - 1;
    }
    const page = `${index + 1} / ${count}`;
    if (counter.textContent !== page) {
        counter.textContent = page;
        counter.setAttribute('aria-label', `查看整批 ${count} 张图片，当前第 ${index + 1} 张`);
    }
}

export function focusCurrentBatchThumbnail(grid) {
    const item = grid?.querySelector('[aria-pressed="true"]');
    if (!item) return;
    item.focus({ preventScroll: true });
    // Use grid-local offsets: the canvas can be zoomed and must stay in place.
    grid.scrollLeft = Math.min(item.offsetLeft, Math.max(grid.scrollLeft, item.offsetLeft + item.offsetWidth - grid.clientWidth));
    grid.scrollTop = Math.min(item.offsetTop, Math.max(grid.scrollTop, item.offsetTop + item.offsetHeight - grid.clientHeight));
}
