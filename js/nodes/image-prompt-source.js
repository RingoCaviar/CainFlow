import { getPrimaryTextInput } from '../features/execution/execution-data-utils.js';
import { getNodeDefinition } from './registry.js';

export function readImagePromptSource(state, nodeId, getCachedOutputValue) {
    const sourcePort = state.connections.findLast(edge => edge.to.nodeId === nodeId && edge.to.port === 'prompt')?.from;
    const source = state.nodes.get(sourcePort?.nodeId);
    const text = source ? getPrimaryTextInput(getCachedOutputValue(source, sourcePort.port)) : '';
    const active = Boolean(text.trim());
    const name = source?.customTitle || source?.el?.dataset?.nodeTitle || getNodeDefinition(source?.type)?.title || '来源节点';
    return { sourcePort, text, active, label: sourcePort ? `上游文本 · ${name}${active ? '' : '（暂无输出）'}` : '' };
}

// Disclosure belongs to the mounted field and survives moving that field into the overlay.
const imagePromptSourceLayouts = new WeakMap();

function syncImageLocalDraft(field, input, sourceView, active, sourcePort) {
    let layout = imagePromptSourceLayouts.get(field);
    if (!layout) {
        layout = { shownSource: null, draft: null };
        imagePromptSourceLayouts.set(field, layout);
    }
    let changed = false;
    if (sourceView) {
        sourceView.classList.toggle('is-active', active);
        // A temporarily empty output still belongs to the same source.
        if (layout.shownSource?.nodeId !== sourcePort?.nodeId || layout.shownSource?.port !== sourcePort?.port) {
            layout.shownSource = active ? { nodeId: sourcePort.nodeId, port: sourcePort.port } : null;
            if (active) sourceView.querySelector('details').open = true;
        }
    }
    if (active && input?.parentNode === field) {
        if (!layout.draft) {
            layout.draft = field.ownerDocument.createElement('details');
            layout.draft.className = 'image-local-prompt-draft';
            const summary = field.ownerDocument.createElement('summary');
            summary.className = 'image-local-prompt-draft-summary';
            summary.textContent = '本地草稿 · 未参与';
            layout.draft.append(summary);
        }
        const actions = field.querySelector(':scope > .image-prompt-actions');
        field.insertBefore(layout.draft, input);
        // Keep the original controls and listeners, never copy upstream
        // text into the independent local draft or wrap its source view.
        layout.draft.append(input);
        if (actions) layout.draft.append(actions);
        changed = true;
    } else if (!active && layout.draft?.parentNode === field) {
        for (const control of Array.from(layout.draft.children).slice(1)) {
            field.insertBefore(control, layout.draft);
        }
        layout.draft.remove();
        changed = true;
    }
    return changed;
}

export function renderImagePromptSource(field, { sourcePort, text, active, label }) {
    const input = field.querySelector('textarea.image-generate-prompt');
    const sourceView = field.querySelector('.image-prompt-source');
    let sourceChanged = false;
    field.classList.remove('hidden');
    field.removeAttribute('aria-hidden');
    if (input) input.readOnly = active;
    const fieldLabel = field.querySelector(':scope > label');
    if (fieldLabel) fieldLabel.hidden = active;
    if (sourceView) {
        sourceView.classList.toggle('hidden', !sourcePort);
        const heading = sourceView.querySelector('summary');
        const preview = sourceView.querySelector('.image-prompt-source-preview');
        const message = active ? text : '来源节点尚无文本输出。本地草稿已保留，运行时将重新读取上游。';
        if (heading.textContent !== label) {
            heading.textContent = label;
            sourceChanged = true;
        }
        if (preview.textContent !== message) {
            preview.textContent = message;
            sourceChanged = true;
        }
    }
    const layoutChanged = syncImageLocalDraft(field, input, sourceView, active, sourcePort);
    return layoutChanged || sourceChanged;
}

export function focusImagePromptSource(field, source) {
    if (!field) return;
    renderImagePromptSource(field, source);
    const selector = source.active ? '.image-prompt-source summary' : 'textarea.image-generate-prompt';
    field.querySelector(selector)?.focus();
}
