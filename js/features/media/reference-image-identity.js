/** Identity of one output position and the exact original displayed there. */
export function createCanvasImageSourceId(nodeId, port, index, identity, legacyAssetIndex, fingerprint) {
    const parts = ['canvas', nodeId, port, index, identity, legacyAssetIndex ?? null];
    if (legacyAssetIndex !== undefined && fingerprint) parts.push(fingerprint);
    return JSON.stringify(parts);
}

export function getImageFingerprint(value) {
    let hash = 0x811c9dc5;
    let check = 5381;
    for (let index = 0; index < value.length; index++) {
        const code = value.charCodeAt(index);
        hash = Math.imul(hash ^ code, 0x01000193);
        check = Math.imul(check, 33) ^ code;
    }
    return `${value.length}:${(hash >>> 0).toString(36)}:${(check >>> 0).toString(36)}`;
}
