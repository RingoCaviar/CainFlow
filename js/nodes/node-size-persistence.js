const CHAT_LAYOUT_VERSION = 3;
const sizeFields = [
    'width', 'height', 'userResized', 'textareaHeights', 'chatLayoutVersion',
    'collapsed', 'collapsedExpandedHeight', 'collapsedCollapsedExpandedHeight'
];

export function serializeNodeSize(node, documentRef, id = node.id) {
    const userResized = node.userResized === true;
    const size = {
        width: node.width || null,
        height: node.type === 'ImageGenerate' && !userResized ? null : (node.height || null),
        userResized
    };
    const textareaHeights = {};
    const prefix = `${id}-`;
    const textareas = new Set(documentRef.querySelectorAll?.(`#${id} textarea[id^="${prefix}"]`));
    for (const control of node.parameterRoot?.querySelectorAll?.('textarea') || []) textareas.add(control);
    for (const textarea of textareas) {
        if (!textarea.id?.startsWith(prefix)) continue;
        const key = textarea.id.slice(prefix.length);
        // Older browsers use an inline height for automatic prompt sizing.
        if (node.type === 'ImageGenerate' && key === 'prompt'
            && !documentRef.defaultView?.CSS?.supports('field-sizing', 'content')) continue;
        const height = parseFloat(textarea.style?.height);
        if (key && Number.isFinite(height) && height > 0) {
            textareaHeights[key] = Math.round(height);
            textareaHeights.manual = true;
        }
    }
    if (node.type === 'TextChat') {
        size.chatLayoutVersion = CHAT_LAYOUT_VERSION;
        const responseHeight = parseFloat(documentRef.getElementById?.(`${id}-response`)?.style?.height);
        if (userResized && Number.isFinite(responseHeight) && responseHeight > 0) {
            textareaHeights.response = Math.round(responseHeight);
        }
    }
    if (Object.keys(textareaHeights).length) size.textareaHeights = textareaHeights;
    return size;
}

export function normalizeRestoredNodeSize(data, { type, usesImageCard }) {
    if (!data) return { data, restoredUserResized: false, initialUserResized: false };
    const { collapsed, collapsedExpandedHeight, collapsedCollapsedExpandedHeight, ...restored } = data;
    const legacyExpandedHeight = Number(collapsedExpandedHeight || collapsedCollapsedExpandedHeight);
    if (collapsed === true) {
        if (Number.isFinite(legacyExpandedHeight) && legacyExpandedHeight > 0) restored.height = legacyExpandedHeight;
        else delete restored.height;
    }
    const isChat = type === 'TextChat';
    const legacyChat = isChat && restored.chatLayoutVersion !== CHAT_LAYOUT_VERSION;
    const restoredUserResized = restored.userResized === true;
    const initialUserResized = restoredUserResized && !legacyChat;
    if (legacyChat) delete restored.textareaHeights;
    if ((usesImageCard || isChat) && !initialUserResized) delete restored.height;
    return { data: restored, restoredUserResized, initialUserResized };
}

export function preserveEditorNodeSize(result, editorNode) {
    for (const field of sizeFields) {
        if (Object.hasOwn(editorNode, field)) result[field] = editorNode[field];
        else delete result[field];
    }
    return result;
}
