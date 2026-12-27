import { findNearbyNodePosition } from '../execution/node-placement.js';

/** Save a painted or cropped copy without replacing the preview's source. */
export async function createEditedImageImport({ sourceNode, dataUrl, occupied, addNode, loadImageData, removeNode, selectNode }) {
    const sourceWidth = sourceNode.el?.offsetWidth || sourceNode.width || 240;
    const { x, y } = findNearbyNodePosition({ x: sourceNode.x + sourceWidth + 80, y: sourceNode.y, occupied });
    const importId = addNode('ImageImport', x, y);
    if (!importId) return false;

    try {
        if (await loadImageData(importId, dataUrl)) {
            selectNode(importId, false);
            return true;
        }
    } catch (error) {
        console.warn('Edited image import failed:', error);
    }

    await removeNode(importId, { onlyId: true, skipHistory: true, showToast: false });
    return false;
}
