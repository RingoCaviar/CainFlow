// Each action owns its status so an older completion cannot replace a newer message.
export function beginPreviewAction(preview, { successDuration = 3000 } = {}) {
    const status = preview.ownerDocument.createElement('div');
    status.className = 'preview-action-status';
    status.setAttribute('role', 'status');
    status.hidden = true;
    preview.querySelector('.preview-action-status')?.remove();
    preview.appendChild(status);
    return (message, type) => {
        status.textContent = message;
        status.hidden = false;
        if (type === 'success' && successDuration > 0) {
            preview.ownerDocument.defaultView.setTimeout(() => status.remove(), successDuration);
        }
    };
}
