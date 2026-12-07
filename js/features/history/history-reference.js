export function historyReference(id, version) {
    const historyId = String(id);
    return { historyId, historyVersion: version, referenceId: JSON.stringify(['history', historyId, version]) };
}

export async function readSelectedHistoryImage(getEntry, { historyId, historyVersion }) {
    if (!historyVersion) return '';
    const entry = await getEntry(historyId, { fileVersion: historyVersion });
    return entry?.fileVersion === historyVersion && entry.image?.startsWith('data:image/') ? entry.image : '';
}

export function startHistoryImageDrag(event, state, card, getEntry) {
    const id = Number(card.dataset.id), fileVersion = card.dataset.fileVersion;
    if (!fileVersion) { event.preventDefault(); return; }
    const source = historyReference(id, fileVersion);
    state.draggedHistoryImage = { id, readImage: () => readSelectedHistoryImage(getEntry, source) };
    event.dataTransfer.effectAllowed = 'copy';
    event.dataTransfer.setData('application/x-cainflow-history-image', String(id));
    event.dataTransfer.setData('application/x-cainflow-history-version', fileVersion);
}
