/** A result's source position and its original asset are separate identities. */
export function createImageResultReferenceIdentity(reference, { fallbackIdentity = '' } = {}) {
    const index = Number.isInteger(reference.sourceImageIndex) && reference.sourceImageIndex >= 0 ? reference.sourceImageIndex : 0;
    const point = reference.resultId && reference.roundId
        ? ['experiment', reference.workflowId || '', reference.sourceNodeId || '', reference.roundId, reference.resultId, index]
        : reference.sourceNodeId
        ? ['node', reference.workflowId || '', reference.sourceNodeId, reference.sourcePort || 'image', index]
        : reference.runId ? ['run', reference.workflowId || '', reference.runId, index]
            : reference.historyId ? ['history', String(reference.historyId)] : ['original'];
    const identity = JSON.stringify([...point, reference.assetKey || fallbackIdentity]);
    return { referenceId: `result:${identity}`, historyId: reference.historyId && !reference.sourceNodeId && !reference.runId
        ? String(reference.historyId) : `agent-asset:${identity}` };
}

/** Older conversation attachments kept the original asset only in their canvas reference ID. */
export function recordedReferenceAssetKey(reference) {
    const index = reference.sourceImageIndex ?? 0;
    const key = reference.assetKey || reference.assetKeys?.[index];
    if (!reference.referenceId?.startsWith('canvas:')) return key;
    const prefix = `canvas:${reference.sourceNodeId}:${index}:`;
    const encoded = reference.referenceId.slice(prefix.length);
    if (!reference.referenceId.startsWith(prefix) || !/^media:[^\s]+$/.test(encoded) || key && key !== encoded) {
        throw new Error('无法确认方案参考原图，请重新选择。');
    }
    return encoded;
}

export function hasKeyedCanvasSnapshot(reference) {
    if (!reference.sourceNodeId || !reference.dataUrl?.startsWith('data:image/') || reference.targetPort
        || reference.images || reference.mentionMode === 'upstream') return false;
    if (!reference.referenceId?.startsWith('canvas:') && !reference.referenceId?.startsWith('result:') && !reference.runId) return false;
    try {
        return /^media:[0-9a-f]{64}$/.test(recordedReferenceAssetKey(reference));
    } catch {
        return false;
    }
}

export async function restoreGeneratedReference(reference, context) {
    if (!context?.nodes.some(node => node.id === reference.sourceNodeId && node.type === 'ImageGenerate')) return reference;
    const recorded = recordedReferenceAssetKey(reference);
    if (recorded) return { ...reference, assetKey: recorded };
    if (!reference.dataUrl) return reference;
    return { ...reference, assetKey: await snapshotAssetKey(reference.dataUrl) };
}

export async function snapshotAssetKey(dataUrl) {
    // The local media store addresses originals by SHA-256 of the decoded bytes.
    const snapshot = /^data:image\/[^;,]+;base64,(.+)$/is.exec(dataUrl);
    if (!snapshot) throw new Error('无法确认参考图快照，请重新选择。');
    let bytes;
    try { bytes = Uint8Array.from(atob(snapshot[1]), char => char.charCodeAt(0)); }
    catch { throw new Error('无法确认参考图快照，请重新选择。'); }
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    return 'media:' + Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}
