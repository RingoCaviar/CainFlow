import { imageVariantId } from '../features/execution/seedream.js';
import { renderVisualStyleBody } from './visual-style-view.js';
/**
 * 根据节点类型与恢复数据生成节点的 HTML 结构。
 */
import {
    DOUBAO_VIDEO_RATIO_OPTIONS,
    DOUBAO_VIDEO_RESOLUTION_OPTIONS,
    getEffectiveProtocol,
    getGenerationInputProtocolId,
    getImageResolutionOptionsForModel,
    getModelProviders,
    getResolvedProviderForModel,
    getResolvedProviderIdForModel,
    getModelsForTask,
    getVideoProtocolOptionMeta,
    VIDEO_ASPECT_OPTIONS
} from '../features/execution/provider-request-utils.js';
import { getImageAspectSelectState, normalizeImageSizeControls, resolveImageRequestSize } from '../features/execution/image-generation-size.js';
import { getImageParameterValues, renderImageParameterOptions, supportsImageWebSearch } from './image-parameter-controls.js';
import { splitTextForTextSplitNode } from '../core/common-utils.js';
import { fileImportOutputs, isOriginalFileImport } from '../features/workflow/file-import.js';
import { applyReferenceImagePorts } from './reference-image-ports.js';
import { renderCommerceImageSetBody } from './commerce-image-set-view.js';
import { renderProductRetouchBody } from './product-retouch-view.js';
import { getCustomParamsInputPorts } from './types/custom-params.js';
import { formatSystemPromptPreview } from './types/text-chat.js';
import { getProtocol } from '../features/execution/protocols/index.js';
import { describeVideoProtocolCard } from './video-protocol-card.js';

function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

export function renderPorts(id, ports, direction) {
    if (!ports.length) return '';

    const items = ports.map((port) => {
        const multipleAttributes = port.multiple === true
            ? ` data-multiple="true" data-base-label="${escapeHtml(port.label)}"`
            : '';
        if (direction === 'input') {
            return `<div class="node-port input" data-node-id="${id}" data-port="${port.name}" data-type="${port.type}" data-direction="input"${multipleAttributes}>
                <div class="port-dot type-${port.type}"></div>
                <span class="port-label">${escapeHtml(port.label)}</span>
            </div>`;
        }

        return `<div class="node-port output" data-node-id="${id}" data-port="${port.name}" data-type="${port.type}" data-direction="output">
                <span class="port-label">${escapeHtml(port.label)}</span>
                <div class="port-dot type-${port.type}"></div>
            </div>`;
    }).join('');

    return `<div class="node-${direction === 'input' ? 'inputs' : 'outputs'}-section">${items}</div>`;
}

function getTextSplitTextValue(restoreData = {}) {
    const rd = restoreData || {};
    return rd.text || rd.lastText || '';
}

function getTextSplitDelimiterValue(restoreData = {}) {
    const rd = restoreData || {};
    return rd.delimiter !== undefined ? rd.delimiter : '\n\n';
}

function getTextSplitRemoveEmptyLinesValue(restoreData = {}) {
    const rd = restoreData || {};
    return rd.removeEmptyLines === true;
}

function getTextSplitPreviewEnabledValue(restoreData = {}) {
    const rd = restoreData || {};
    return rd.previewEnabled !== false;
}

function getTextSplitMergeOutputEnabledValue(restoreData = {}) {
    const rd = restoreData || {};
    return rd.mergeOutputEnabled === true;
}

function normalizeTextSplitOutputCountValue(value, fallback = 1) {
    const parsed = parseInt(value ?? fallback, 10);
    return Number.isFinite(parsed) ? Math.max(0, parsed) : Math.max(0, fallback);
}

function getTextSplitPartsFromRestoreData(restoreData = {}) {
    const rd = restoreData || {};
    if (Array.isArray(rd.parts) && rd.parts.length > 0) return rd.parts;
    return splitTextForTextSplitNode(
        getTextSplitTextValue(rd),
        getTextSplitDelimiterValue(rd),
        { removeEmptyLines: getTextSplitRemoveEmptyLinesValue(rd) }
    );
}

function getTextSplitOutputCountSettingValue(restoreData = {}) {
    const rd = restoreData || {};
    if (getTextSplitMergeOutputEnabledValue(rd)) return 0;
    if (rd.outputCount !== undefined && rd.outputCount !== '') {
        return normalizeTextSplitOutputCountValue(rd.outputCount);
    }
    return 0;
}

function getTextSplitRenderedOutputCountValue(restoreData = {}) {
    const setting = getTextSplitOutputCountSettingValue(restoreData);
    if (setting > 0) return setting;
    const storedCount = Number.isSafeInteger(restoreData?.fileTextPartCount) ? restoreData.fileTextPartCount : 0;
    return Math.max(1, getTextSplitPartsFromRestoreData(restoreData).length, storedCount);
}

function getTextSplitOutputPorts(restoreData = {}) {
    if (getTextSplitMergeOutputEnabledValue(restoreData)) {
        return [{
            name: 'text',
            type: 'text',
            label: '多文本输出'
        }];
    }
    const count = getTextSplitRenderedOutputCountValue(restoreData);
    return Array.from({ length: count }, (_, index) => ({
        name: `part_${index + 1}`,
        type: 'text',
        label: `片段 ${index + 1}`
    }));
}

function normalizeImageMergeInputCountValue(value, fallback = 1) {
    const parsed = parseInt(value ?? fallback, 10);
    return Number.isFinite(parsed) ? Math.max(1, parsed) : Math.max(1, fallback);
}

function getImageMergeInputPorts(restoreData = {}) {
    const count = normalizeImageMergeInputCountValue(restoreData?.inputCount || restoreData?.imageMergeInputCount || 1);
    return Array.from({ length: count }, (_, index) => ({
        name: `image_${index + 1}`,
        type: 'image',
        label: `图片 ${index + 1}`
    }));
}

function getTextMergeInputPorts(restoreData = {}) {
    const count = normalizeImageMergeInputCountValue(restoreData?.inputCount || restoreData?.textMergeInputCount || 1);
    return Array.from({ length: count }, (_, index) => ({
        name: `text_${index + 1}`,
        type: 'text',
        label: `文本 ${index + 1}`
    }));
}

export function getDynamicNodePorts(type, direction, restoreData) {
    if (direction === 'outputs' && isOriginalFileImport({ ...restoreData, type })) {
        return fileImportOutputs(restoreData?.fileImport ?? restoreData?.data?.fileImport);
    }
    if (type === 'TextSplit' && direction === 'outputs') return getTextSplitOutputPorts(restoreData);
    if (type === 'TextMerge' && direction === 'inputs') return getTextMergeInputPorts(restoreData);
    if (type === 'ImageMerge' && direction === 'inputs') return getImageMergeInputPorts(restoreData);
    return null;
}

function renderPortSections(id, config) {
    const inputPorts = renderPorts(id, config.inputs || [], 'input');
    const outputPorts = renderPorts(id, config.outputs || [], 'output');

    if (!inputPorts && !outputPorts) return '';

    const rowClasses = ['node-ports-row'];
    if (inputPorts && outputPorts) rowClasses.push('has-inputs', 'has-outputs');
    else if (inputPorts) rowClasses.push('has-inputs-only');
    else if (outputPorts) rowClasses.push('has-outputs-only');

    return `
        <div class="${rowClasses.join(' ')}">
            ${inputPorts}
            ${outputPorts}
        </div>
    `;
}

function renderNodeHeader(id, config, options = {}) {
    const displayTitle = options.customTitle || config.title;
    const cloneBadge = options.isClone
        ? `
        <button type="button" class="node-clone-badge" data-node-id="${id}" title="跳转到源节点" aria-label="跳转到源节点">
            <span class="node-clone-badge__icon" aria-hidden="true">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
                    <rect x="9" y="9" width="11" height="11" rx="2"></rect>
                    <path d="M6 15H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v1"></path>
                </svg>
            </span>
            <span class="node-clone-badge__label">克隆</span>
        </button>`
        : '';
    return `
        <div class="node-glass-bg"></div>
        ${cloneBadge}
        <div class="node-header" data-node-id="${id}">
            <div class="header-left">
                ${config.icon}
                <span class="node-title">${escapeHtml(displayTitle)}</span>
            </div>
            <div class="header-right">
                <button type="button" class="node-failure-indicator hidden" data-node-id="${id}" title="查看执行错误" aria-label="查看执行错误">
                    <span aria-hidden="true">! Err</span>
                </button>
                <span class="node-time-badge" id="${id}-time-container" style="display:none">
                    <div class="heartbeat-dot" id="${id}-heartbeat" title="连接正常"></div>
                    <span id="${id}-time"></span>
                </span>
                <button type="button" class="node-mode-bypass-btn" data-node-id="${id}" data-execution-mode-action="bypass" title="跳过节点 (B)" aria-label="跳过节点">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 17c3-7 13-7 16 0"></path><polyline points="17 13 20 17 16 18"></polyline></svg>
                </button>
                <button type="button" class="node-mode-freeze-btn" data-node-id="${id}" data-execution-mode-action="freeze" title="锁定结果 (L)" aria-label="锁定结果">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="11" width="14" height="10" rx="2"></rect><path d="M8 11V7a4 4 0 0 1 8 0v4"></path></svg>
                </button>
                <button class="node-bypass-btn" data-node-id="${id}" title="启用/禁用节点">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18.36 6.64a9 9 0 1 1-12.73 0"></path><line x1="12" y1="2" x2="12" y2="12"></line></svg>
                </button>
                <button class="node-delete" data-node-id="${id}" title="删除节点">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                </button>
            </div>
        </div>
        <button type="button" class="node-failure-summary hidden" data-node-id="${id}" title="查看完整错误"></button>
        <div class="node-resize-handle node-resize-handle--left" data-node-id="${id}" data-resize-edge="left"></div>
        <div class="node-resize-handle node-resize-handle--right" data-node-id="${id}" data-resize-edge="right"></div>
        <div class="node-resize-handle node-resize-handle--top" data-node-id="${id}" data-resize-edge="top"></div>
        <div class="node-resize-handle node-resize-handle--bottom" data-node-id="${id}" data-resize-edge="bottom"></div>
        <div class="node-resize-handle node-resize-handle--bottom-right" data-node-id="${id}" data-resize-edge="bottom-right"></div>
    `;
}

function renderNodeRunCancelButton(id) {
    return `
        <button type="button" class="node-run-cancel-btn" data-node-id="${id}" tabindex="0" title="长按鼠标、Enter 或空格 2 秒取消此节点运行" aria-label="长按鼠标、Enter 或空格 2 秒取消此节点运行">
            <span class="node-run-cancel-btn__icon" aria-hidden="true">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4">
                    <line x1="18" y1="6" x2="6" y2="18"></line>
                    <line x1="6" y1="6" x2="18" y2="18"></line>
                </svg>
            </span>
            <span class="node-run-cancel-btn__label">取消</span>
            <span class="node-run-cancel-btn__progress-track" aria-hidden="true">
                <span class="node-run-cancel-btn__progress-fill functional-animation"></span>
            </span>
        </button>
    `;
}

function renderApiConfigOptions(models, providers, selectedId, taskType) {
    const filteredModels = getModelsForTask(models, taskType);
    const hasSelectedModel = filteredModels.some((model) => model.id === selectedId);
    const missingSelectedOption = selectedId && !hasSelectedModel
        ? `<option value="${escapeHtml(selectedId)}" selected>缺失模型：${escapeHtml(selectedId)}</option>`
        : '';
    if (filteredModels.length === 0) {
        return missingSelectedOption || '<option value="">-- 暂无可用模型 --</option>';
    }

    const empty = !selectedId && filteredModels.some(m => m.providerModelId) ? '<option value="" selected>选择模型</option>' : '';
    return empty + missingSelectedOption + filteredModels.map((model) => {
        const selected = selectedId === model.id ? 'selected' : '';
        return `<option value="${escapeHtml(model.id)}" ${selected}>${escapeHtml(model.name || model.modelId || model.id)}</option>`;
    }).join('');
}

function getSelectedModelForTask(models, selectedId, taskType) {
    const filteredModels = getModelsForTask(models, taskType);
    return filteredModels.find((model) => model.id === selectedId) ||
        (selectedId || filteredModels.some(m => m.providerModelId) ? null : filteredModels[0] || null);
}

function renderProviderOptions(model, providers, requestedId, resolvedId) {
    // Without an explicit selected option the browser silently activates the first site.
    const missing = requestedId && !resolvedId
        ? `<option value="${escapeHtml(requestedId)}" selected>缺失供应商 · ${escapeHtml(requestedId)}</option>`
        : !resolvedId && model ? '<option value="" selected>选择供应商</option>' : '';
    return missing + getModelProviders(model, providers).map(provider =>
        `<option value="${escapeHtml(provider.id)}" ${resolvedId === provider.id ? 'selected' : ''}>${escapeHtml(provider.name || provider.id)}</option>`
    ).join('');
}

function renderImageResolutionOptions(model, providers, selectedResolution, providerId) {
    return getImageResolutionOptionsForModel(model, providers, providerId)
        .map((option) => {
            const selected = option.value === selectedResolution ? 'selected' : '';
            return `<option value="${option.value}" ${selected}>${option.label}</option>`;
        })
        .join('');
}

function getTextareaHeightStyle(restoreData = {}, key) {
    // Older workflows recorded the measured height of every editor.
    if (restoreData?.textareaHeights?.manual !== true) return '';
    const height = Number(restoreData?.textareaHeights?.[key]);
    return Number.isFinite(height) && height > 0 ? ` style="height:${Math.round(height)}px"` : '';
}

function getChatResponseHeightStyle(restoreData) {
    if (restoreData.userResized !== true) return '';
    const height = Number(restoreData.textareaHeights?.response);
    return Number.isFinite(height) && height > 0 ? ` style="height:${Math.round(height)}px"` : '';
}

function renderNodeFormField({
    label = '',
    content = '',
    inputId = '',
    fieldClass = '',
    fieldId = '',
    note = ''
} = {}) {
    const classes = ['node-field', 'node-form-field'];
    if (fieldClass) classes.push(fieldClass);
    const idAttr = fieldId ? ` id="${fieldId}"` : '';
    return `
        <div class="${classes.join(' ')}"${idAttr}>
            ${label ? `<label${inputId ? ` for="${inputId}"` : ''}>${label}</label>` : ''}
            ${content}
            ${note ? `<div class="node-form-note">${note}</div>` : ''}
        </div>
    `;
}

function renderNodeFormToggleField({
    label = '',
    inputId = '',
    checked = false,
    hidden = false,
    fieldId = '',
    note = ''
} = {}) {
    return renderNodeFormField({
        fieldClass: `node-field-row node-field-row-compact${hidden ? ' hidden' : ''}`,
        fieldId,
        content: `
            <label class="node-field-inline-label" for="${inputId}">${label}</label>
            <label class="toggle-switch">
                <input type="checkbox" id="${inputId}" ${checked ? 'checked' : ''} />
                <span class="toggle-slider"></span>
            </label>
        `,
        note
    });
}

function renderNodeModelSettings(id, modelOptions, providerOptions, { placement = 'leading', extra = '', summary = '' } = {}) {
    const disclosure = placement === 'disclosure';
    const container = disclosure ? 'details' : 'section';
    const heading = disclosure ? 'summary' : 'h3';
    return `
        <${container} class="node-model-settings node-model-settings--${placement}" aria-labelledby="${id}-model-settings-heading">
            <${heading} id="${id}-model-settings-heading" class="node-model-settings-heading">模型与供应商${disclosure ? `<span class="node-model-settings-current" id="${id}-model-settings-current">${escapeHtml(summary)}</span>` : ''}</${heading}>
            <div class="node-model-settings-fields">
                <div class="node-field node-form-field">
                    <label for="${id}-apiconfig">模型</label>
                    <select id="${id}-apiconfig">${modelOptions}</select>
                </div>
                <div class="node-field node-form-field" id="${id}-provider-field">
                    <label for="${id}-provider">供应商</label>
                    <select id="${id}-provider">${providerOptions || '<option value="">-- 暂无可用供应商 --</option>'}</select>
                </div>
            </div>
            ${extra}
        </${container}>`;
}

function renderNodeFormNote(note, options = {}) {
    return renderNodeFormField({
        fieldClass: `${options.fieldClass || ''} node-field-note`.trim(),
        fieldId: options.fieldId || '',
        content: note ? `<div class="video-generate-note">${note}</div>` : ''
    });
}

function renderImageImportUrlPreviewContent(imageUrl, message = '') {
    const safeUrl = escapeHtml(imageUrl || '');
    const fallbackMessage = imageUrl ? '请输入有效的图片 URL' : '输入 URL 后自动显示预览';
    if (imageUrl) {
        return `
            <img src="${safeUrl}" alt="URL 图片预览" draggable="false" style="pointer-events: none;" loading="eager" decoding="async" fetchpriority="high" referrerpolicy="no-referrer" />
            <button type="button" class="image-import-url-refresh" title="重新加载预览" aria-label="重新加载 URL 图片预览">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg>
            </button>
        `;
    }
    return `<div class="drop-text">
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>
        ${escapeHtml(message || fallbackMessage)}
    </div>`;
}

function renderImageImportBody(id, restoreData) {
    const rd = restoreData || {};
    const importMode = rd.importMode === 'url' ? 'url' : 'upload';
    const imageUrl = rd.imageUrl || '';
    const hasLocalImage = !!rd.imageData;
    const hasUrlImage = importMode === 'url' && !!imageUrl;
    const originalFileHint = '随本地原件更新';

    return `
        <div class="image-resize-mode-shell image-import-mode-shell">
            <div class="image-resize-mode-group image-import-mode-group" role="group" aria-label="导入来源">
                <button type="button" class="image-resize-mode-btn image-import-mode-btn ${importMode === 'upload' ? 'active' : ''}" data-target="${id}" data-mode="upload" aria-pressed="${importMode === 'upload'}">本地</button>
                <button type="button" class="image-resize-mode-btn image-import-mode-btn ${importMode === 'url' ? 'active' : ''}" data-target="${id}" data-mode="url" aria-pressed="${importMode === 'url'}">URL</button>
            </div>
        </div>
        <input type="hidden" id="${id}-import-mode" value="${importMode}" />

        <div class="image-import-upload-section ${importMode === 'upload' ? '' : 'hidden'}" id="${id}-upload-section">
            <div class="file-drop-zone${hasLocalImage ? ' has-image' : ''}" id="${id}-drop">
                ${hasLocalImage
                    ? `<div class="drop-text">正在恢复图片预览...</div>`
                    : `<div class="drop-text">
                        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
                        拖拽图片到此处
                    </div>`}
            </div>
            <button type="button" class="select-file-btn" id="${id}-select-btn" aria-labelledby="${id}-select-label">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>
                <span class="image-import-action-label" id="${id}-select-label">选择图片</span>
                <span class="image-import-action-hint" id="${id}-select-hint" hidden>${originalFileHint}</span>
            </button>
            <button type="button" class="select-file-btn image-import-action" data-image-import-copy hidden
                    aria-labelledby="${id}-copy-label" aria-describedby="${id}-copy-hint">
                <span class="image-import-action-label" id="${id}-copy-label">导入图片副本</span>
                <span class="image-import-action-hint" id="${id}-copy-hint">原件移走后仍可用</span>
            </button>
            <input type="file" accept="image/*" id="${id}-file" style="display:none" />
            <div class="original-file-import">
                <div class="file-drop-zone original-file-preview" hidden>
                    <textarea class="text-node-editor" data-file-import-preview aria-label="原文件内容" placeholder="原文件为空" readonly hidden></textarea>
                    <img data-file-import-image alt="原图预览" draggable="false" hidden>
                    <video data-file-import-video controls preload="metadata" hidden></video>
                </div>
                <div class="original-file-summary" hidden>
                    <span data-file-import-name hidden></span>
                    <small data-file-import-status role="status" hidden></small>
                    <button type="button" data-file-import-recover hidden>重新定位原件</button>
                </div>
                <div class="original-file-actions">
                    <div class="original-file-identity">
                        <button type="button" class="select-file-btn hidden" data-file-import-open title="打开原文件" disabled></button>
                        <small data-file-import-details hidden></small>
                    </div>
                    <button type="button" class="select-file-btn image-import-action" data-file-import-replace
                            aria-labelledby="${id}-replace-label" aria-describedby="${id}-replace-hint">
                        <span class="image-import-action-label" id="${id}-replace-label">选择本地原件</span>
                        <span class="image-import-action-hint" id="${id}-replace-hint">${originalFileHint}</span>
                    </button>
                </div>
            </div>
        </div>

        <div class="image-import-url-section ${importMode === 'url' ? '' : 'hidden'}" id="${id}-url-section">
            <div class="node-field">
                <label for="${id}-url-input">图片链接</label>
                <input type="url" id="${id}-url-input" value="${escapeHtml(imageUrl)}" placeholder="https://example.com/image.png"
                    aria-describedby="${id}-url-feedback" aria-invalid="false" />
                <div id="${id}-url-feedback" class="image-import-url-feedback" aria-live="polite"></div>
            </div>
            <div class="file-drop-zone image-import-url-preview${hasUrlImage ? ' has-image' : ''}" id="${id}-url-preview">
                ${hasUrlImage ? renderImageImportUrlPreviewContent(imageUrl) : renderImageImportUrlPreviewContent('')}
            </div>
            <div id="${id}-url-draft" hidden>
                <button type="button" class="select-file-btn" id="${id}-url-apply">用链接替换原件</button>
            </div>
            <div class="image-import-url-note">URL 模式仅支持 OpenAI 兼容参考图，不支持缩放和保存节点。</div>
        </div>

        <button type="button" class="image-import-view-full" data-node-read-action>查看全图</button>
        <div class="image-resolution-badge" id="${id}-res" style="display:none"></div>
    `;
}

function renderImageReferenceOverview(id, label = '参考图') {
    return `
        <section class="image-reference-overview image-parameter-references" aria-label="${label}" hidden>
            <div class="node-section-label">${label}</div>
            <div class="image-reference-sources" id="${id}-reference-sources"></div>
        </section>`;
}

function renderImageGenerateBody(id, restoreData, models, providers) {
    const rd = restoreData || {};
    const opts = renderApiConfigOptions(models, providers, rd.apiConfigId, 'image');
    const selectedModel = getSelectedModelForTask(models, rd.apiConfigId, 'image');
    const selectedProviderId = getResolvedProviderIdForModel(selectedModel, providers, rd.providerId || '');
    const providerOptions = renderProviderOptions(selectedModel, providers, rd.providerId, selectedProviderId);
    const selectedProvider = getResolvedProviderForModel(selectedModel, providers, selectedProviderId);
    const protocol = getEffectiveProtocol(selectedModel, selectedProvider);
    const isNewApiAsyncImage = !!selectedModel && protocol === 'newapi-image-async';
    const modelId = imageVariantId(selectedModel, protocol);
    const imageParameters = selectedModel ? getImageParameterValues(protocol, modelId, selectedModel) : {};
    function renderParameter(name) {
        const value = rd[name];
        const options = renderImageParameterOptions(name, imageParameters[name], value);
        // Preserve a retired explicit value until the common control binding can offer a reset.
        if (!selectedModel?.providerModelId || !value || value === 'auto' || imageParameters[name]?.includes(value)) return options;
        return options + `<option value="${escapeHtml(value)}" selected>${escapeHtml(value)}（已不可用）</option>`;
    }
    const customResolutionMatch = String(rd.customResolution || '').match(/^(\d{2,5})x(\d{2,5})$/i);
    const sizeControls = normalizeImageSizeControls({
        resolution: rd.resolution,
        aspect: rd.aspect,
        customWidth: rd.customWidth || customResolutionMatch?.[1],
        customHeight: rd.customHeight || customResolutionMatch?.[2]
    }, protocol, modelId);
    const resolutionOptions = renderImageResolutionOptions(selectedModel, providers, sizeControls.resolution, selectedProviderId);
    const aspectControl = getImageAspectSelectState(protocol, sizeControls.resolution, sizeControls.aspect, modelId);
    const showCustomResolution = sizeControls.resolution === 'custom';
    let requestedResolution = '请输入有效的宽度和高度';
    try {
        requestedResolution = resolveImageRequestSize({ protocol, modelId, ...sizeControls }).display;
    } catch { /* The editable custom fields display their own validation message. */ }
    const customWidth = sizeControls.customWidth;
    const customHeight = sizeControls.customHeight;
    const generationCount = Math.max(1, parseInt(rd.generationCount || '1', 10) || 1);

    return `
        ${renderNodeFormField({
            fieldId: `${id}-prompt-field`,
            fieldClass: 'image-node-prompt-field',
            content: `<div class="image-prompt-source hidden" id="${id}-prompt-source" aria-live="polite">
                <details><summary class="image-prompt-source-label"></summary><pre class="image-prompt-source-preview"></pre></details>
            </div><textarea class="image-generate-prompt" id="${id}-prompt" aria-label="提示词" placeholder="描述你想生成的图片..." rows="2"${getTextareaHeightStyle(rd, 'prompt')}>${escapeHtml(rd.prompt || '')}</textarea>
            <div class="image-prompt-actions"><button type="button" class="image-node-assistant" id="${id}-assistant">让助手优化</button></div>`
        })}

        ${renderImageReferenceOverview(id)}
        ${renderNodeModelSettings(id, opts, providerOptions, { placement: 'popover' })}
        <div class="node-parameter-grid">
        ${renderNodeFormField({
            label: '生成次数',
            content: `
                <div class="generation-count-control">
                    <button type="button" class="generation-count-btn" data-target="${id}" data-delta="-1" title="减少生成次数">-</button>
                    <input type="number" id="${id}-generation-count" class="generation-count-input" aria-label="生成次数" value="${generationCount}" min="1" step="1" />
                    <button type="button" class="generation-count-btn" data-target="${id}" data-delta="1" title="增加生成次数">+</button>
                </div>
            `
        })}
        ${renderNodeFormField({
            label: '画幅比例',
            fieldId: `${id}-aspect-field`,
            content: `<select data-image-size-choices="aspect" id="${id}-aspect"${aspectControl.disabled ? ' disabled' : ''} title="${escapeHtml(aspectControl.title)}">
                ${aspectControl.options.map((option) => `<option value="${option.value}"${option.disabled ? ' disabled' : ''}${option.value === aspectControl.value ? ' selected' : ''}>${option.label}</option>`).join('')}
            </select>`
        })}
        ${renderNodeFormField({
            label: '分辨率',
            content: `<select data-image-size-choices="resolution" id="${id}-resolution">
                ${resolutionOptions}
            </select>`
        })}
        ${renderNodeFormField({
            label: '质量',
            fieldClass: imageParameters.quality?.length ? '' : 'hidden',
            fieldId: `${id}-quality-field`,
            content: `<select id="${id}-quality">
                ${renderParameter('quality')}
            </select>`
        })}
        ${renderNodeFormField({
            label: '实际请求分辨率',
            fieldClass: 'node-field--full',
            fieldId: `${id}-requested-resolution-field`,
            content: `
                <output class="image-request-resolution ${showCustomResolution ? 'hidden' : ''}" id="${id}-requested-resolution" aria-live="polite">${escapeHtml(requestedResolution)}</output>
                <div class="image-custom-resolution ${showCustomResolution ? '' : 'hidden'}" id="${id}-custom-resolution-field">
                    <div class="image-custom-resolution-inputs">
                        <input type="number" id="${id}-custom-resolution-width" value="${escapeHtml(customWidth)}" placeholder="宽度" aria-label="自定义宽度" min="1" max="99999" />
                        <span>×</span>
                        <input type="number" id="${id}-custom-resolution-height" value="${escapeHtml(customHeight)}" placeholder="高度" aria-label="自定义高度" min="1" max="99999" />
                        <span>px</span>
                    </div>
                    <div class="custom-resolution-hint" id="${id}-custom-resolution-hint" aria-live="polite"></div>
                </div>
            `
        })}
        </div>

        <details class="node-advanced-parameters node-field--full" id="${id}-advanced-parameters"${rd.advancedExpanded === true ? ' open' : ''}>
            <summary>高级设置 <span class="node-advanced-summary" id="${id}-advanced-summary">默认设置</span></summary>
            <div class="image-parameter-settings-sections" id="${id}-protocol-params">
                <section class="image-parameter-settings-section" id="${id}-output-settings" aria-labelledby="${id}-output-settings-title">
                    <h3 id="${id}-output-settings-title">输出设置</h3>
                    <div class="node-parameter-grid image-parameter-output-options">
                        ${renderNodeFormField({
                            label: '背景',
                            fieldClass: imageParameters.background?.length ? '' : 'hidden',
                            fieldId: `${id}-background-field`,
                            content: `<select id="${id}-background">${renderParameter('background')}</select>`
                        })}
                        ${renderNodeFormField({
                            label: '内容审核',
                            fieldClass: imageParameters.moderation?.length ? '' : 'hidden',
                            fieldId: `${id}-moderation-field`,
                            content: `<select id="${id}-moderation">${renderParameter('moderation')}</select>`
                        })}
                    </div>
                    <div class="node-protocol-params" data-image-protocol-fields="output"></div>
                </section>
                <section class="image-parameter-settings-section" id="${id}-generation-rules" aria-labelledby="${id}-generation-rules-title">
                    <h3 id="${id}-generation-rules-title">生成规则</h3>
                    <div class="node-protocol-params" data-image-protocol-fields="rules"></div>
                    ${renderNodeFormToggleField({
                        label: '启用搜索',
                        inputId: `${id}-search`,
                        checked: rd.search === true,
                        hidden: !supportsImageWebSearch(protocol, modelId),
                        fieldId: `${id}-search-field`
                    })}
                </section>
            </div>
        </details>


        <div class="node-field ${isNewApiAsyncImage ? '' : 'hidden'}" id="${id}-image-async-result-field">
            <label>异步任务</label>
            <div class="chat-response-wrapper" id="${id}-image-async-wrapper">
                <div class="video-generation-status video-generation-status-${rd.imageTaskStatus === 'completed' ? 'success' : (rd.imageTaskId ? 'progress' : 'idle')}" id="${id}-image-async-status" aria-live="polite">${escapeHtml(rd.imageTaskStatusText || '异步模式：运行后显示任务状态')}</div>
                <div class="chat-response-area" id="${id}-image-async-response">${rd.imageTaskUrl
                    ? `<div><strong>图片异步任务</strong></div><div>任务 ID：${escapeHtml(rd.imageTaskId || '')}</div><div style="margin-top:6px;"><a href="${escapeHtml(rd.imageTaskUrl)}" target="_blank" rel="noreferrer">打开图片结果</a></div>`
                    : `<div class="chat-response-placeholder">${escapeHtml(rd.imageTaskStatusText || '创建任务后会自动轮询 /v1/videos/{id}')}</div>`}</div>
            </div>
        </div>
        ${renderNodeFormField({
            label: '生成进度',
            fieldClass: 'node-generation-progress-field',
            content: `<div class="image-generation-progress api-generation-progress" id="${id}-generation-progress" aria-live="polite">0/${generationCount}</div>`
        })}
        <div class="node-field ${isNewApiAsyncImage ? '' : 'hidden'}" id="${id}-resume-image-id-field">
            <label>恢复任务 ID</label>
            <input type="text" id="${id}-resume-image-id" value="${escapeHtml(rd.imageTaskId || '')}" placeholder="输入或粘贴任务 ID" />
        </div>
        <div class="node-field node-field-row ${isNewApiAsyncImage ? '' : 'hidden'}" id="${id}-resume-image-field">
            <button type="button" class="save-btn-secondary" id="${id}-resume-image" ${rd.imageTaskId ? '' : 'disabled'} style="width:100%;">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12a9 9 0 1 1-3.16-6.84"/><polyline points="21 3 21 9 15 9"/></svg>
                恢复进度
            </button>
        </div>
        <div class="node-error-msg hidden" id="${id}-error"></div>
        <div class="image-node-run-actions">
            <output class="image-node-run-status" id="${id}-run-status" aria-live="polite">待运行</output>
        </div>
        <section class="image-node-results" id="${id}-image-results" aria-label="生成结果" hidden></section>
    `;
}

function renderVideoGenerateBody(id, restoreData, models, providers) {
    const rd = restoreData || {};
    const opts = renderApiConfigOptions(models, providers, rd.apiConfigId, 'video');
    const selectedModel = getSelectedModelForTask(models, rd.apiConfigId, 'video');
    const selectedProviderId = getResolvedProviderIdForModel(selectedModel, providers, rd.providerId || '');
    const providerOptions = renderProviderOptions(selectedModel, providers, rd.providerId, selectedProviderId);
    const selectedProvider = getResolvedProviderForModel(selectedModel, providers, selectedProviderId);
    const protocol = getEffectiveProtocol(selectedModel, selectedProvider);
    const declaredProtocol = getProtocol(getGenerationInputProtocolId(selectedModel, selectedProvider));
    const protocolCard = describeVideoProtocolCard(declaredProtocol, selectedModel?.modelId);
    const protocolMeta = getVideoProtocolOptionMeta(protocol);
    const doubaoRatioOptions = DOUBAO_VIDEO_RATIO_OPTIONS;
    const doubaoResolutionOptions = DOUBAO_VIDEO_RESOLUTION_OPTIONS;
    const aspectOptions = protocol === 'doubao-video' ? doubaoRatioOptions : VIDEO_ASPECT_OPTIONS;
    const defaultAspect = protocol === 'doubao-video' ? '16:9' : '16:9';
    const aspect = aspectOptions.some((option) => option.value === rd.aspect) ? rd.aspect : defaultAspect;
    const useVideoSizeParam = rd.useVideoSizeParam === true;
    const showSizeParamToggle = protocol === 'veo-unified' || protocol === 'veo-openai';
    const generationCount = Math.max(1, parseInt(rd.generationCount || '1', 10) || 1);
    const enhancePrompt = rd.enhancePrompt === true;
    const enableUpsample = rd.enableUpsample === true;
    const doubaoResolution = doubaoResolutionOptions.some((option) => option.value === rd.doubaoResolution) ? rd.doubaoResolution : '720p';
    const doubaoDuration = Math.max(1, parseInt(rd.doubaoDuration || '5', 10) || 5);
    const doubaoCameraFixed = rd.doubaoCameraFixed === true;
    const doubaoGenerateAudio = rd.doubaoGenerateAudio === true;
    const doubaoWatermark = rd.doubaoWatermark === true;
    const doubaoSeed = rd.doubaoSeed === '' || rd.doubaoSeed === undefined || rd.doubaoSeed === null ? '' : String(rd.doubaoSeed);
    const isDoubaoProtocol = protocol === 'doubao-video';
    const statusText = typeof rd.videoStatusText === 'string' && rd.videoStatusText.trim()
        ? rd.videoStatusText.trim()
        : '运行后显示视频结果';
    const videoUrl = typeof rd.videoUrl === 'string' ? rd.videoUrl.trim() : '';
    const createHttpStatus = rd.videoCreateHttpStatus !== undefined && rd.videoCreateHttpStatus !== null
        ? String(rd.videoCreateHttpStatus).trim()
        : '';
    const createStatus = typeof rd.videoCreateStatus === 'string' ? rd.videoCreateStatus.trim() : '';
    const statusUpdateTime = typeof rd.videoStatusUpdateTime === 'string' ? rd.videoStatusUpdateTime.trim() : '';
    const enhancedPromptText = typeof rd.videoEnhancedPrompt === 'string' ? rd.videoEnhancedPrompt.trim() : '';
    const createSummaryLines = [
        createHttpStatus ? `<div><strong>HTTP 状态：</strong>${escapeHtml(createHttpStatus)}</div>` : '',
        rd.videoId ? `<div><strong>任务 ID：</strong>${escapeHtml(rd.videoId)}</div>` : '',
        createStatus ? `<div><strong>创建状态：</strong>${escapeHtml(createStatus)}</div>` : '',
        statusUpdateTime ? `<div><strong>状态更新时间：</strong>${escapeHtml(statusUpdateTime)}</div>` : '',
        enhancedPromptText ? `<div><strong>增强提示词：</strong>${escapeHtml(enhancedPromptText)}</div>` : ''
    ].filter(Boolean).join('');
    const statusState = videoUrl
        ? 'success'
        : ((rd.videoStatus === 'processing' || rd.videoStatus === 'queued' || rd.videoStatus === 'submitted')
            ? 'progress'
            : 'idle');
    const doubaoDurationHint = escapeHtml(protocol === 'doubao-video'
        ? (String(selectedModel?.modelId || '').toLowerCase().includes('seedance-1-5-pro')
            ? '当前模型时长限制：4-12 秒'
            : '当前模型时长限制：2-12 秒')
        : '');

    return `
        ${renderNodeModelSettings(id, opts, providerOptions, {
            placement: 'disclosure',
            summary: selectedModel?.name || selectedModel?.modelId || '请选择模型',
            extra: `<div class="node-protocol-summary${protocolCard.summary ? '' : ' hidden'}" id="${id}-protocol-summary">${escapeHtml(protocolCard.summary)}</div>`
        })}
        <div class="node-video-parameters" id="${id}-protocol-params">
            <div class="node-error-msg hidden" id="${id}-video-protocol-error" role="status"></div>
            <section class="node-parameter-section node-video-content-section" aria-labelledby="${id}-video-content-heading">
                <div class="node-video-section-actions">
                    <h3 class="node-parameter-heading" id="${id}-video-content-heading">创作内容</h3>
                    <button type="button" class="save-btn-secondary" data-video-run-scope aria-controls="canvas-run-scope" aria-expanded="false" aria-haspopup="dialog">运行视频…</button>
                </div>
                ${renderImageReferenceOverview(id)}
                ${renderNodeFormField({
                    label: '提示词',
                    inputId: `${id}-prompt`,
                    fieldClass: 'node-video-prompt-field',
                    fieldId: `${id}-prompt-field`,
                    content: `<textarea class="video-generate-prompt" id="${id}-prompt" placeholder="描述你想生成的视频..." rows="3"${getTextareaHeightStyle(rd, 'prompt')}>${rd.prompt || ''}</textarea>`
                })}
                <div class="node-protocol-params" data-video-protocol-fields="content"></div>
            </section>
            <section class="node-parameter-section" aria-labelledby="${id}-video-output-heading">
                <h3 class="node-parameter-heading" id="${id}-video-output-heading">输出设置</h3>
                <div class="node-parameter-grid">
                    ${renderNodeFormField({
                        label: '生成次数',
                        inputId: `${id}-generation-count`,
                        content: `
                            <div class="generation-count-control">
                                <button type="button" class="generation-count-btn" data-target="${id}" data-delta="-1" title="减少生成次数">-</button>
                                <input type="number" id="${id}-generation-count" class="generation-count-input" value="${generationCount}" min="1" step="1" />
                                <button type="button" class="generation-count-btn" data-target="${id}" data-delta="1" title="增加生成次数">+</button>
                            </div>
                        `
                    })}
                    ${renderNodeFormField({
                        label: '视频比例',
                        fieldClass: 'node-field--full',
                        fieldId: `${id}-aspect-field`,
                        content: `
                            <div class="video-ratio-param-row">
                                <select id="${id}-aspect">
                                    ${aspectOptions.map((option) => `<option value="${option.value}" ${option.value === aspect ? 'selected' : ''}>${option.label}</option>`).join('')}
                                </select>
                                <label class="video-size-param-toggle ${showSizeParamToggle ? '' : 'hidden'}" id="${id}-use-size-param-toggle" title="打开后请求体使用 size，关闭后使用 aspect_ratio">
                                    <span class="video-size-param-toggle-text">使用size代替aspect_ratio</span>
                                    <span class="toggle-switch">
                                        <input type="checkbox" id="${id}-use-size-param" ${useVideoSizeParam ? 'checked' : ''} />
                                        <span class="toggle-slider"></span>
                                    </span>
                                </label>
                            </div>
                        `
                    })}
                    ${renderNodeFormField({
                        label: '分辨率',
                        fieldClass: isDoubaoProtocol ? '' : 'hidden',
                        fieldId: `${id}-doubao-resolution-field`,
                        content: `
                            <select id="${id}-doubao-resolution">
                                ${doubaoResolutionOptions.map((option) => `<option value="${option.value}" ${option.value === doubaoResolution ? 'selected' : ''}>${option.label}</option>`).join('')}
                            </select>
                        `,
                        note: `<div class="video-generate-note" id="${id}-doubao-resolution-hint">参考图场景不支持 1080p</div>`
                    })}
                    ${renderNodeFormField({
                        label: '视频时长',
                        fieldClass: isDoubaoProtocol ? '' : 'hidden',
                        fieldId: `${id}-doubao-duration-field`,
                        content: `<input type="number" id="${id}-doubao-duration" min="2" max="12" step="1" value="${doubaoDuration}" />`,
                        note: `<div class="video-generate-note" id="${id}-doubao-duration-hint">${doubaoDurationHint}</div>`
                    })}
                    ${renderNodeFormToggleField({
                        label: '生成音频',
                        inputId: `${id}-doubao-generate-audio`,
                        checked: doubaoGenerateAudio,
                        hidden: !isDoubaoProtocol,
                        fieldId: `${id}-doubao-generate-audio-field`
                    })}
                    ${renderNodeFormToggleField({
                        label: '添加水印',
                        inputId: `${id}-doubao-watermark`,
                        checked: doubaoWatermark,
                        hidden: !isDoubaoProtocol,
                        fieldId: `${id}-doubao-watermark-field`
                    })}
                </div>
                <div class="node-protocol-params" data-video-protocol-fields="output"></div>
            </section>

            <details class="node-video-advanced node-parameter-disclosure">
                <summary>更多设置</summary>
                <div class="node-parameter-grid node-video-legacy-advanced">
                    ${renderNodeFormToggleField({
                        label: '增强提示词',
                        inputId: `${id}-enhance-prompt`,
                        checked: enhancePrompt,
                        hidden: !protocolMeta.supportsEnhancePrompt,
                        fieldId: `${id}-enhance-prompt-field`
                    })}
                    ${renderNodeFormToggleField({
                        label: '启用超分',
                        inputId: `${id}-enable-upsample`,
                        checked: enableUpsample,
                        hidden: !protocolMeta.supportsUpsample,
                        fieldId: `${id}-enable-upsample-field`
                    })}
                    ${renderNodeFormToggleField({
                        label: '固定镜头',
                        inputId: `${id}-doubao-camera-fixed`,
                        checked: doubaoCameraFixed,
                        hidden: !isDoubaoProtocol,
                        fieldId: `${id}-doubao-camera-fixed-field`
                    })}
                    ${renderNodeFormField({
                        label: '种子',
                        fieldClass: isDoubaoProtocol ? '' : 'hidden',
                        fieldId: `${id}-doubao-seed-field`,
                        content: `<input type="number" id="${id}-doubao-seed" min="0" step="1" placeholder="留空为随机" value="${escapeHtml(doubaoSeed)}" />`
                    })}
                    ${renderNodeFormNote('豆包格式会按文档把 resolution、ratio、duration、camera_fixed、watermark、seed 等作为顶层字段发送；图片输入会按首帧、尾帧、参考图写入 content 的 role。', {
                        fieldClass: isDoubaoProtocol ? '' : 'hidden',
                        fieldId: `${id}-doubao-note-field`
                    })}
                </div>
                <div class="node-protocol-params" data-video-protocol-fields="advanced"></div>
            </details>
        </div>
        <section class="node-parameter-section node-video-task-section" aria-labelledby="${id}-video-task-heading">
            <div class="node-video-section-actions">
                <h3 class="node-parameter-heading" id="${id}-video-task-heading">任务与结果</h3>
                <div role="group" aria-label="视频参数位置">
                    <button type="button" class="save-btn-secondary" data-video-editor="normal" aria-controls="image-parameter-panel" aria-pressed="false">浮层编辑</button>
                    <button type="button" class="save-btn-secondary" data-video-editor="docked" aria-controls="image-parameter-panel" aria-pressed="false">停靠编辑</button>
                </div>
            </div>
            <div class="node-field node-video-result-field">
                <div class="chat-response-wrapper" id="${id}-wrapper">
                    <div class="video-generation-status video-generation-status-${statusState}" id="${id}-video-status" aria-live="polite">${escapeHtml(statusText)}</div>
                    <div class="chat-response-area" id="${id}-response">${videoUrl
                        ? `${createSummaryLines ? `<div><strong>视频创建响应</strong></div>${createSummaryLines}<div style="margin-top:8px;"></div>` : ''}<div><a href="${escapeHtml(videoUrl)}" target="_blank" rel="noreferrer">打开视频结果</a></div><div style="margin-top:6px;">${escapeHtml(statusText)}</div>`
                        : (createSummaryLines
                            ? `<div><strong>视频创建响应</strong></div>${createSummaryLines}<div style="margin-top:6px;color:var(--text-dim);">${escapeHtml(statusText)}</div>`
                            : `<div class="chat-response-placeholder node-video-result-placeholder">${escapeHtml(statusText)}</div>`)}</div>
                </div>
            </div>
            <div class="node-field node-generation-progress-field">
                <label>生成进度</label>
                <div class="image-generation-progress api-generation-progress" id="${id}-generation-progress" aria-live="polite">0/${generationCount}</div>
            </div>
            <div class="node-field node-field-row node-video-download-field">
                <button type="button" class="save-btn-secondary video-node-action-btn" id="${id}-download-video" ${videoUrl ? '' : 'disabled'} style="width:100%;">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
                    下载视频
                </button>
            </div>
            <details class="node-video-recovery node-parameter-disclosure" id="${id}-video-recovery"${rd.videoId && !videoUrl ? ' open' : ''}>
                <summary>恢复任务</summary>
                <div class="node-field">
                    <label for="${id}-resume-video-id">任务 ID</label>
                    <input type="text" id="${id}-resume-video-id" value="${escapeHtml(rd.videoId || '')}" placeholder="输入或粘贴任务 ID" />
                </div>
                <button type="button" class="save-btn-secondary video-node-action-btn" id="${id}-resume-video" ${rd.videoId ? '' : 'disabled'} style="width:100%;">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12a9 9 0 1 1-3.16-6.84"/><polyline points="21 3 21 9 15 9"/></svg>
                    恢复进度
                </button>
            </details>
            <div class="node-error-msg hidden" id="${id}-error"></div>
        </section>
    `;
}

function getCameraControlValue(restoreData = {}, key, fallback) {
    const value = Number(restoreData?.[key]);
    return Number.isFinite(value) ? value : fallback;
}

function renderCameraControlBody(id, restoreData) {
    const rd = restoreData || {};
    const hasReferenceImage = typeof rd.image === 'string' && rd.image.trim() !== '';
    const previewImage = typeof rd.cameraPreviewImage === 'string' ? rd.cameraPreviewImage : '';
    const placeholder = hasReferenceImage
        ? '点击“编辑视角”生成当前角度预览'
        : '等待参考图输入';

    return `
        <div class="camera-control-compact">
            <button type="button" class="camera-control-open-btn" id="${id}-camera-open">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <path d="M12 20h9"></path>
                    <path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z"></path>
                </svg>
                编辑视角
            </button>
            <div class="camera-control-node-preview ${previewImage ? 'has-image' : ''}" id="${id}-camera-preview">
                ${previewImage
        ? `<img src="${previewImage}" alt="视角预览图" draggable="false" loading="lazy" decoding="async" />`
        : `<div class="camera-control-node-preview-placeholder">${escapeHtml(placeholder)}</div>`}
            </div>
            <div class="camera-control-note" role="note">
                说明：本节点会输出结构化的英文视角提示词，用来更明确地约束机位、构图、镜头感和翻滚角；它仍然是提示词控制，不是底层相机参数直传。
            </div>
        </div>
    `;
}

function renderTextChatBody(id, restoreData, models, providers) {
    const rd = restoreData || {};
    const systemPrompt = String(rd.sysprompt || '');
    const systemSummary = formatSystemPromptPreview(systemPrompt);
    const response = rd.lastResponse || escapeHtml(rd.lastText || rd.text || '').replace(/\n/g, '<br>');
    const opts = renderApiConfigOptions(models, providers, rd.apiConfigId, 'chat');
    const selectedModel = getSelectedModelForTask(models, rd.apiConfigId, 'chat');
    const selectedProviderId = getResolvedProviderIdForModel(selectedModel, providers, rd.providerId || '');
    const providerOptions = renderProviderOptions(selectedModel, providers, rd.providerId, selectedProviderId);

    return `
        <section class="node-parameter-section" aria-labelledby="${id}-question-heading">
            <h3 class="node-parameter-heading" id="${id}-question-heading">提问内容</h3>
            ${renderImageReferenceOverview(id)}
            <div class="node-field node-chat-prompt-field">
                <p class="node-chat-question-source" id="${id}-question-source" hidden>运行时优先使用连接的文本</p>
                <textarea id="${id}-prompt" aria-labelledby="${id}-question-heading" placeholder="例如，帮我把这段文案缩短一半" rows="3"${getTextareaHeightStyle(rd, 'prompt')}>${escapeHtml(rd.prompt || '')}</textarea>
            </div>
        </section>
        ${renderNodeModelSettings(id, opts, providerOptions)}
        <section class="node-parameter-section node-chat-answer-section" aria-labelledby="${id}-answer-heading">
            <h3 class="node-parameter-heading" id="${id}-answer-heading">回答设置</h3>
            <div class="node-parameter-grid node-chat-toggle-grid">
                <div class="node-field node-chat-option" id="${id}-search-field">
                    <div class="node-chat-option-copy"><label for="${id}-search">联网搜索</label>
                        <p class="node-chat-option-help" id="${id}-search-help">查询网页补充回答，需接口支持</p></div>
                    <label class="toggle-switch"><input type="checkbox" role="switch" id="${id}-search" aria-describedby="${id}-search-help" ${rd.search ? 'checked' : ''} /><span class="toggle-slider"></span></label></div>
                <div class="node-field node-chat-option">
                    <div class="node-chat-option-copy"><label for="${id}-fixed">复用上次回复</label>
                        <p class="node-chat-option-help" id="${id}-fixed-help">运行工作流时复用成功回复</p></div>
                    <label class="toggle-switch"><input type="checkbox" role="switch" id="${id}-fixed" aria-describedby="${id}-fixed-help" ${rd.fixed ? 'checked' : ''} /><span class="toggle-slider"></span></label></div>
            </div>
            <details class="node-field node-chat-system-field" id="${id}-system-settings">
                <summary><span>系统提示语</span><span class="node-chat-system-summary" id="${id}-system-summary">${escapeHtml(systemSummary)}</span></summary>
                <textarea id="${id}-sysprompt" aria-label="系统提示语（可选）" placeholder="设定 AI 的角色或背景..." rows="4"${getTextareaHeightStyle(rd, 'sysprompt')}>${escapeHtml(systemPrompt)}</textarea></details>
            <details class="node-chat-option-guide" id="${id}-option-help"><summary>选项说明</summary>
                <p>联网搜索：开启后会按当前接口发送搜索参数，实际搜索需要模型和供应商支持。切换模型后保留选择。</p>
                <p>复用上次回复：运行工作流时复用成功回复并跳过上游；单独运行此节点可更新。首次仍会生成。</p>
            </details>
        </section>
        <section class="node-parameter-section node-chat-result-section" aria-labelledby="${id}-response-label">
            <div class="node-field node-field-expand node-chat-response-field ${response ? '' : 'is-empty'}">
                <div class="node-chat-response-heading"><h3 class="node-parameter-heading" id="${id}-response-label">对话回复</h3>
                    <div class="node-chat-response-actions">
                        <button type="button" class="chat-copy-btn" id="${id}-copy-btn" data-node-read-action title="复制回复内容" aria-label="复制回复内容" ${response ? '' : 'disabled'}>
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
                        </button>
                        <button type="button" class="chat-preview-btn" id="${id}-preview-btn" data-node-read-action ${response ? '' : 'disabled'}>放大查看</button>
                    </div>
                </div>
                <div class="chat-response-wrapper" id="${id}-wrapper">
                    <div class="chat-response-area" id="${id}-response" role="region" tabindex="0" aria-labelledby="${id}-response-label"${getChatResponseHeightStyle(rd)}>${response || '<div class="chat-response-placeholder">运行后显示回复</div>'}</div>
                </div>
            </div>
            <div class="node-field node-generation-progress-field">
                <label>生成进度</label>
                <div class="image-generation-progress api-generation-progress" id="${id}-generation-progress" aria-live="polite">0/1</div>
            </div>
        </section>
    `;
}

function normalizeRestoreImageList(value) {
    if (Array.isArray(value)) {
        return value.flatMap((item) => normalizeRestoreImageList(item));
    }
    if (value && typeof value === 'object') {
        return normalizeRestoreImageList(
            value.imageList ??
            value.images ??
            value.image ??
            value.imageData ??
            []
        );
    }
    return typeof value === 'string' && value.trim() ? [value] : [];
}

function renderRestoredSavePreview(previewIndex, count) {
    return `
        <div class="save-preview-placeholder">运行后显示图片</div>
        ${count > 1 ? `
            <button type="button" class="image-save-preview-nav image-save-preview-prev" data-direction="-1" title="上一张" aria-label="上一张">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><polyline points="15 18 9 12 15 6"/></svg>
            </button>
            <button type="button" class="image-save-preview-nav image-save-preview-next" data-direction="1" title="下一张" aria-label="下一张">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><polyline points="9 18 15 12 9 6"/></svg>
            </button>
            <div class="image-save-preview-counter">${Math.min(previewIndex + 1, count)}/${count}</div>
        ` : ''}
    `;
}

function renderImagePreviewBody(id, restoreData) {
    const rd = restoreData || {};
    const imageList = normalizeRestoreImageList(rd.imageList ?? rd.images ?? rd.imageData);
    const totalCount = Math.max(imageList.length, Math.max(0, parseInt(rd.imageCount || '0', 10) || 0));
    return `
        <div class="image-node-result-media" id="${id}-preview">
            <div class="preview-container image-preview-viewport">
                <div class="preview-placeholder">
                    <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>
                    运行后预览图片
                </div>
            </div>
        </div>
        <div class="image-preview-tools" role="group" aria-label="图片预览工具" id="${id}-controls" style="display:${totalCount ? 'flex' : 'none'}">
            <div class="image-resolution-badge" id="${id}-res" style="display:none"></div>
            <div class="image-preview-tool-actions">
                <button type="button" class="preview-ctrl-btn" id="${id}-zoom-in" title="放大预览" aria-label="放大预览"><svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><line x1="11" y1="8" x2="11" y2="14"/><line x1="8" y1="11" x2="14" y2="11"/></svg></button>
                <button type="button" class="preview-ctrl-btn" id="${id}-zoom-out" title="缩小预览" aria-label="缩小预览"><svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><line x1="8" y1="11" x2="14" y2="11"/></svg></button>
                <button type="button" class="preview-ctrl-btn" id="${id}-zoom-reset" title="重置缩放" aria-label="重置缩放"><svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/></svg></button>
                <button type="button" class="preview-ctrl-btn" id="${id}-fullscreen" title="全屏预览" aria-label="全屏预览"><svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg></button>
            </div>
        </div>
    `;
}

function renderImageCompareBody(id) {
    return `
        <div class="image-compare-container" id="${id}-compare" style="--compare-x: 50%;">
            <div class="preview-placeholder">
                <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>
                运行后对比图片
            </div>
        </div>
        <div class="preview-controls image-compare-controls">
            <div class="image-resolution-badge" id="${id}-res" style="display:none"></div>
            <button class="preview-ctrl-btn image-compare-advanced-btn" id="${id}-advanced-compare" title="高级对比">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/><path d="M12 5v14"/></svg>
                <span>高级对比</span>
            </button>
        </div>
    `;
}

function renderImageResizeBody(id, restoreData) {
    const rd = restoreData || {};
    const mode = rd.resizeMode || 'scale';
    const scalePercent = Math.max(1, Math.min(100, Number(rd.scalePercent) || 100));
    const targetWidth = rd.targetWidth || '';
    const targetHeight = rd.targetHeight || '';
    const keepAspect = rd.keepAspect !== false;
    const quality = rd.quality || 92;
    const previewImage = rd.imageData || '';
    const hasPreview = !!previewImage;
    return `
        <div class="image-resize-panel">
            <section class="node-parameter-section image-resize-size-settings" aria-label="尺寸">
                <div class="image-resize-mode-shell">
                    <div class="image-resize-mode-group">
                        <button type="button" class="image-resize-mode-btn ${mode === 'scale' ? 'active' : ''}" data-target="${id}" data-mode="scale">等比缩放</button>
                        <button type="button" class="image-resize-mode-btn ${mode === 'dimensions' ? 'active' : ''}" data-target="${id}" data-mode="dimensions">按尺寸</button>
                    </div>
                </div>
                <input type="hidden" id="${id}-resize-mode" value="${mode}" />

                <div class="image-resize-scale-section ${mode === 'scale' ? '' : 'hidden'}" id="${id}-scale-section">
                    <div class="node-field image-resize-slider-field">
                        <div class="image-resize-slider-header">
                            <label>缩放比例</label>
                            <span class="image-resize-inline-value" id="${id}-scale-value">${scalePercent}%</span>
                        </div>
                        <div class="image-resize-range-row">
                            <input type="range" id="${id}-scale-percent" min="1" max="100" step="1" value="${scalePercent}" />
                        </div>
                    </div>
                </div>

                <div class="image-resize-dimensions-section ${mode === 'dimensions' ? '' : 'hidden'}" id="${id}-dimensions-section">
                    <div class="image-resize-dimensions-grid">
                        <div class="node-field">
                            <label>宽度</label>
                            <input type="number" id="${id}-target-width" min="1" step="1" placeholder="自动" value="${targetWidth}" />
                        </div>
                        <div class="node-field">
                            <label>高度</label>
                            <input type="number" id="${id}-target-height" min="1" step="1" placeholder="自动" value="${targetHeight}" />
                        </div>
                    </div>
                    <div class="node-field node-field-row">
                        <label>保持比例</label>
                        <label class="toggle-switch"><input type="checkbox" id="${id}-keep-aspect" ${keepAspect ? 'checked' : ''} /><span class="toggle-slider"></span></label>
                    </div>
                </div>
            </section>

            <div class="node-field image-resize-quality-field image-resize-slider-field" id="${id}-quality-field">
                <div class="image-resize-slider-header">
                    <label for="${id}-quality">输出质量</label>
                    <span class="image-resize-inline-value" id="${id}-quality-value">${quality}%</span>
                </div>
                <div class="image-resize-range-row">
                    <input type="range" id="${id}-quality" min="1" max="100" step="1" value="${quality}" />
                </div>
            </div>

            <div class="image-resize-preview-frame">
                <div class="preview-container image-resize-preview" id="${id}-resize-preview">
                    ${hasPreview
                        ? `<div class="preview-placeholder">正在恢复缩放预览...</div>`
                        : `<div class="preview-placeholder"><svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>等待上游图片</div>`}
                </div>
            </div>

            <div class="image-resize-meta image-resize-meta-primary" id="${id}-resize-size-label">${hasPreview && rd.originalWidth && rd.originalHeight && rd.outputWidth && rd.outputHeight ? `${rd.originalWidth} × ${rd.originalHeight} → ${rd.outputWidth} × ${rd.outputHeight}` : ''}</div>
            <div class="image-resize-meta image-resize-meta-secondary" id="${id}-resize-bytes-label">${hasPreview && rd.estimatedBytes ? `预计大小 ${(rd.estimatedBytes / 1024).toFixed(1)} KB` : ''}</div>
        </div>
    `;
}

function renderColorResetBody(id, restoreData) {
    const rd = restoreData || {};
    const mode = ['original', 'auto', 'custom'].includes(rd.whiteBalanceMode) ? rd.whiteBalanceMode : 'original';
    const values = {
        temperature: Math.max(-100, Math.min(100, Number(rd.temperature) || 0)),
        tint: Math.max(-100, Math.min(100, Number(rd.tint) || 0)),
        vibrance: Math.max(-100, Math.min(100, Number(rd.vibrance) || 0)),
        saturation: Math.max(-100, Math.min(100, Number(rd.saturation) || 0))
    };
    const slider = (key, label) => `
        <div class="node-field color-reset-slider-field">
            <div class="color-reset-slider-header"><label>${label}</label><input type="number" id="${id}-${key}-value" min="-100" max="100" step="1" value="${values[key]}" /></div>
            <div class="color-reset-range-shell color-reset-range-${key}">
                <input type="range" id="${id}-${key}" min="-100" max="100" step="1" value="${values[key]}" />
                <span class="color-reset-range-center" aria-hidden="true"></span>
            </div>
        </div>`;
    return `
        <div class="color-reset-panel">
            <div class="color-reset-toolbar">
                <span class="color-reset-dirty-dot" id="${id}-color-reset-dirty" title="节点已有调整" aria-label="节点已有调整"></span>
                <button type="button" class="preview-ctrl-btn color-reset-reset-all" id="${id}-reset-all">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 3v6h6"/></svg>
                    全部重置
                </button>
            </div>
            <div class="preview-container color-reset-preview" id="${id}-color-preview">
                <div class="preview-placeholder">等待上游图片</div>
                <div class="color-reset-picker-overlay" id="${id}-picker-overlay">点击图片中的白色或灰色区域</div>
            </div>
            <section class="node-parameter-section color-reset-section color-reset-white-balance" aria-labelledby="${id}-white-balance-heading">
                <div class="color-reset-section-heading">
                    <h3 class="node-parameter-heading color-reset-section-title" id="${id}-white-balance-heading"><span>白平衡校正</span><span class="color-reset-section-dirty" id="${id}-white-balance-dirty">已调整</span></h3>
                    <button type="button" class="preview-ctrl-btn color-reset-reset-btn" id="${id}-reset-white-balance" title="重置白平衡" aria-label="重置白平衡">
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 3v6h6"/></svg>
                    </button>
                </div>
                <div class="node-field">
                <label>模式</label>
                <div class="color-reset-white-balance-controls">
                    <select class="ui-select" id="${id}-white-balance">
                        <option value="original" ${mode === 'original' ? 'selected' : ''}>原始设置</option>
                        <option value="auto" ${mode === 'auto' ? 'selected' : ''}>自动</option>
                        <option value="custom" ${mode === 'custom' ? 'selected' : ''} ${mode === 'custom' ? '' : 'hidden'}>自定义</option>
                    </select>
                    <button type="button" class="preview-ctrl-btn color-reset-picker" id="${id}-white-balance-picker" title="从预览中选取中性色" aria-pressed="false">
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m19 3 2 2-11 11-4 1 1-4Z"/><path d="m14 6 4 4"/></svg>
                    </button>
                </div>
                <div class="color-reset-white-balance-status" id="${id}-white-balance-status" data-status="${escapeHtml(rd.whiteBalanceStatus || 'idle')}" aria-live="polite">${escapeHtml(rd.whiteBalanceMessage || (mode === 'custom' ? '已应用自定义白平衡' : '原始设置'))}</div>
                </div>
                ${slider('temperature', '色温')}
                ${slider('tint', '色调')}
            </section>
            <section class="node-parameter-section color-reset-section color-reset-color-controls" aria-labelledby="${id}-color-heading">
                <div class="color-reset-section-heading">
                    <h3 class="node-parameter-heading color-reset-section-title" id="${id}-color-heading"><span>色彩调整</span><span class="color-reset-section-dirty" id="${id}-color-dirty">已调整</span></h3>
                    <button type="button" class="preview-ctrl-btn color-reset-reset-btn" id="${id}-reset-color" title="重置色彩调整" aria-label="重置色彩调整">
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 3v6h6"/></svg>
                    </button>
                </div>
                ${slider('vibrance', '自然饱和度')}
                ${slider('saturation', '饱和度')}
            </section>
            <div class="image-resolution-badge" id="${id}-res" style="display:none"></div>
        </div>`;
}

function renderTextBody(id, restoreData) {
    const rd = restoreData || {};
    const texts = Array.isArray(rd.texts) && rd.texts.length > 0 ? rd.texts : [];
    const previewIndex = Math.max(0, Math.min(texts.length - 1, parseInt(rd.textPreviewIndex || '0', 10) || 0));
    const textValue = texts.length > 0 ? texts[previewIndex] : (rd.text || rd.lastText || '');
    return `
        <div class="node-field node-field-expand">
            <div class="text-multi-nav ${texts.length > 1 ? '' : 'hidden'}" id="${id}-text-nav">
                <button type="button" class="text-multi-nav-btn" data-direction="-1" title="上一条">‹</button>
                <span class="text-multi-counter" id="${id}-text-counter">${texts.length > 1 ? `${previewIndex + 1}/${texts.length}` : ''}</span>
                <button type="button" class="text-multi-nav-btn" data-direction="1" title="下一条">›</button>
            </div>
            <textarea id="${id}-text" class="text-node-editor" aria-label="文本内容" placeholder="双击输入文本"${getTextareaHeightStyle(rd, 'text')}>${escapeHtml(textValue)}</textarea>
        </div>
    `;
}

function renderImageMergeBody(id) {
    return `
        <div class="image-merge-panel">
            <div class="preview-container image-merge-preview" id="${id}-merge-preview">
                <div class="preview-placeholder">运行后查看合并图片</div>
            </div>
            <span class="image-merge-stale" role="status">结果未更新</span>
        </div>
    `;
}

function renderTextMergeBody(id) {
    return `
        <div class="text-merge-panel">
            <div class="text-merge-summary" id="${id}-merge-summary">连接文本后，下游会按输入端口顺序收到多条文本。</div>
        </div>
    `;
}

function renderTextSplitBody(id, restoreData) {
    const rd = restoreData || {};
    const delimiter = getTextSplitDelimiterValue(rd);
    const outputCount = getTextSplitOutputCountSettingValue(rd);
    const removeEmptyLines = getTextSplitRemoveEmptyLinesValue(rd);
    const previewEnabled = getTextSplitPreviewEnabledValue(rd);
    const mergeOutputEnabled = getTextSplitMergeOutputEnabledValue(rd);
    return `
        <section class="node-parameter-section" aria-labelledby="${id}-split-rule-heading">
            <h3 class="node-parameter-heading" id="${id}-split-rule-heading">拆分规则</h3>
            <div class="node-field">
                <label for="${id}-delimiter-preset">分隔方式</label>
                <select id="${id}-delimiter-preset"><option value="line">按行</option><option value="paragraph">按空行</option><option value="custom">自定义</option></select>
            </div>
            <div class="node-field text-split-delimiter-field" hidden>
                <label for="${id}-delimiter">分隔字符串</label>
                <textarea id="${id}-delimiter" class="text-split-delimiter" placeholder="输入用于分割文本的字符串" rows="2"${getTextareaHeightStyle(rd, 'delimiter')}>
${escapeHtml(delimiter)}</textarea>
            </div>
            <div class="node-field node-field-row">
                <label for="${id}-remove-empty-lines">删除空行</label>
                <label class="toggle-switch">
                    <input type="checkbox" id="${id}-remove-empty-lines" ${removeEmptyLines ? 'checked' : ''} />
                    <span class="toggle-slider"></span>
                </label>
            </div>
        </section>
        <section class="node-parameter-section" aria-labelledby="${id}-split-output-heading">
            <h3 class="node-parameter-heading" id="${id}-split-output-heading">输出方式</h3>
            <div class="node-field node-field-row">
                <label for="${id}-merge-output-enabled">多合一输出</label>
                <span class="text-split-merged-hint" ${mergeOutputEnabled ? '' : 'hidden'}>全部片段从一个端口输出</span>
                <label class="toggle-switch">
                    <input type="checkbox" id="${id}-merge-output-enabled" ${mergeOutputEnabled ? 'checked' : ''} />
                    <span class="toggle-slider"></span>
                </label>
            </div>
            <div class="node-field" ${mergeOutputEnabled ? 'hidden' : ''}>
                <label for="${id}-output-count">输出数量</label>
                <div class="text-split-output-count-control">
                    <button type="button" class="text-split-output-count-btn" data-target="${id}" data-delta="-1" title="减少输出数量" ${mergeOutputEnabled ? 'disabled' : ''}>-</button>
                    <input type="text" id="${id}-output-count" class="text-split-output-count-input" inputmode="numeric" pattern="[0-9]*" value="${outputCount}" ${mergeOutputEnabled ? 'disabled' : ''} />
                    <button type="button" class="text-split-output-count-btn" data-target="${id}" data-delta="1" title="增加输出数量" ${mergeOutputEnabled ? 'disabled' : ''}>+</button>
                </div>
                <div class="text-split-output-hint">0 表示自动，每个片段对应一个输出端口</div>
            </div>
        </section>
        <section class="node-parameter-section text-split-preview-section" aria-labelledby="${id}-split-preview-heading">
            <h3 class="node-parameter-heading" id="${id}-split-preview-heading">片段预览</h3>
            <div class="node-field node-field-row">
                <label for="${id}-preview-enabled">开启节点内预览</label>
                <label class="toggle-switch">
                    <input type="checkbox" id="${id}-preview-enabled" ${previewEnabled ? 'checked' : ''} />
                    <span class="toggle-slider"></span>
                </label>
            </div>
            <div class="text-split-summary" id="${id}-split-summary"></div>
            <div class="node-field node-field-expand text-split-preview-field ${previewEnabled ? '' : 'hidden'}">
                <div class="text-split-preview" id="${id}-split-preview"></div>
            </div>
        </section>
    `;
}

function renderImageSaveBody(id, restoreData, hasGlobalSaveDirHandle) {
    const rd = restoreData || {};
    const showWarning = !hasGlobalSaveDirHandle;
    const imageList = normalizeRestoreImageList(rd.imageList ?? rd.images ?? rd.imageData);
    const totalCount = Math.max(imageList.length, Math.max(0, parseInt(rd.imageCount || '0', 10) || 0));
    const previewIndex = Math.max(0, parseInt(rd.imagePreviewIndex || '0', 10) || 0);
    const hasMultipleImages = totalCount > 1;
    const videoData = rd.video && typeof rd.video === 'object' ? rd.video : null;
    const hasVideo = imageList.length === 0 && !!videoData?.url;
    const defaultFilename = hasVideo ? 'generated_video' : 'generated_image';
    const previewActionLabel = hasVideo ? '查看视频' : '查看图片';

    return `
        <div class="save-no-path-warning ${showWarning ? '' : 'hidden'}" id="${id}-path-warning">
            ⚠️ 未设置全局保存目录，保存节点无法自动落盘
        </div>
        <div class="save-preview-container ${hasMultipleImages ? 'has-multiple-images' : ''}" id="${id}-save-preview" data-save-mode="${hasVideo ? 'video' : 'image'}">
            ${totalCount > 0
                ? renderRestoredSavePreview(previewIndex, totalCount)
                : (hasVideo
                    ? `<video class="save-preview-video" src="${escapeHtml(videoData.url || '')}" controls preload="metadata" playsinline></video>`
                    : '<div class="save-preview-placeholder">运行后显示图片或视频</div>')}
        </div>
        <div class="image-resolution-badge" id="${id}-res" style="display:none"></div>
        <div class="node-field"><label>文件名前缀/文件名</label>
            <input type="text" id="${id}-filename" value="${escapeHtml(rd.filename ?? defaultFilename)}" placeholder="不填则默认生成" /></div>
        <div class="save-btn-group">
            <button class="save-btn-secondary" id="${id}-view-full" ${totalCount > 0 || hasVideo ? '' : 'disabled'}>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
                ${previewActionLabel}
            </button>
            <button class="save-btn" id="${id}-manual-save" ${totalCount > 0 || hasVideo ? '' : 'disabled'}>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
                保存
            </button>
        </div>
    `;
}

function normalizeCustomParamRows(restoreData = {}) {
    const rd = restoreData || {};
    const rows = Array.isArray(rd.params)
        ? rd.params
        : (Array.isArray(rd.customParams) ? rd.customParams : []);
    return rows
        .map((row) => ({
            key: typeof row?.key === 'string' ? row.key : '',
            value: row?.value === undefined || row?.value === null ? '' : String(row.value)
        }))
        .filter((row) => row.key || row.value);
}

function renderCustomParamRow(id, row, index) {
    return `
        <div class="custom-param-row" data-param-row>
            <input type="text" class="custom-param-key" id="${id}-param-key-${index}" value="${escapeHtml(row.key)}" aria-label="参数名" />
            <input type="text" class="custom-param-value" id="${id}-param-value-${index}" value="${escapeHtml(row.value)}" aria-label="参数值" />
            <button type="button" class="custom-param-remove" title="删除这一行" aria-label="删除这一行">−</button>
        </div>
    `;
}

function renderCustomParamsBody(id, restoreData = {}) {
    const rows = normalizeCustomParamRows(restoreData);
    const renderedRows = (rows.length > 0 ? rows : [{ key: '', value: '' }])
        .map((row, index) => renderCustomParamRow(id, row, index))
        .join('');

    return `
        <section class="node-parameter-section node-field custom-param-field" aria-labelledby="${id}-params-heading">
            <h3 class="node-parameter-heading" id="${id}-params-heading">请求参数</h3>
            <div class="custom-param-columns" aria-hidden="true"><span>参数名</span><span>参数值</span></div>
            <div class="custom-param-list" id="${id}-params-list">
                ${renderedRows}
            </div>
            <button type="button" class="custom-param-add" id="${id}-add-param">添加参数</button>
        </section>
    `;
}

function renderArkInferenceBody(id, rd, { models, providers }) {
    const model = getSelectedModelForTask(models, rd.apiConfigId, 'inference');
    const providerId = getResolvedProviderIdForModel(model, providers, rd.providerId);
    const providerOptions = renderProviderOptions(model, providers, rd.providerId, providerId);
    return `
        ${renderNodeModelSettings(id, renderApiConfigOptions(models, providers, rd.apiConfigId, 'inference'), providerOptions)}
        <div class="node-field node-form-field">
            <label for="${id}-prompt">文本输入</label>
            <textarea id="${id}-prompt" rows="3">${escapeHtml(rd.prompt || '')}</textarea>
        </div>
        <div class="node-field node-form-field">
            <label for="${id}-ark-params">请求参数（JSON）</label>
            <textarea id="${id}-ark-params" rows="3" placeholder="{}" spellcheck="false">${escapeHtml(rd.arkParams || '')}</textarea>
        </div>
        <div class="node-field node-form-field">
            <label for="${id}-ark-result">JSON 结果</label>
            <textarea id="${id}-ark-result" rows="4" readonly spellcheck="false">${escapeHtml(rd.lastText || '')}</textarea>
        </div>`;
}

function renderNodeBody(type, id, restoreData, state) {
    if (type === 'VisualStyle') return renderVisualStyleBody(id, restoreData, state);
    if (type === 'ImageImport') return renderImageImportBody(id, restoreData);
    if (type === 'ImageResize') return renderImageResizeBody(id, restoreData);
    if (type === 'ColorReset') return renderColorResetBody(id, restoreData);
    if (type === 'ImageGenerate') return renderImageGenerateBody(id, restoreData, state.models, state.providers);
    if (type === 'ECommerceImageSet') return `${renderCommerceImageSetBody()}${renderImageReferenceOverview(id, '商品参考图')}`;
    if (type === 'ProductRetouch') return renderProductRetouchBody();
    if (type === 'VideoGenerate') return renderVideoGenerateBody(id, restoreData, state.models, state.providers);
    if (type === 'CameraControl') return renderCameraControlBody(id, restoreData);
    if (type === 'TextChat') return renderTextChatBody(id, restoreData, state.models, state.providers);
    if (type === 'ArkInference') return renderArkInferenceBody(id, restoreData || {}, state);
    if (type === 'ImagePreview') return renderImagePreviewBody(id, restoreData);
    if (type === 'ImageMerge') return renderImageMergeBody(id);
    if (type === 'ImageCompare') return renderImageCompareBody(id);
    if (type === 'Text') return renderTextBody(id, restoreData);
    if (type === 'TextMerge') return renderTextMergeBody(id);
    if (type === 'TextSplit') return renderTextSplitBody(id, restoreData);
    if (type === 'CustomParams') return renderCustomParamsBody(id, restoreData);
    if (type === 'ImageSave') return renderImageSaveBody(id, restoreData, state.globalSaveDirHandle);
    return '';
}

export function createNodeMarkup({ type, id, config, restoreData, state }) {
    let effectiveConfig = config;
    const inputs = getDynamicNodePorts(type, 'inputs', restoreData);
    const outputs = getDynamicNodePorts(type, 'outputs', restoreData);
    if (inputs || outputs) {
        effectiveConfig = { ...config, inputs: inputs || config.inputs, outputs: outputs || config.outputs };
    } else if (type === 'ImageGenerate' || type === 'VideoGenerate' || type === 'TextChat') {
        effectiveConfig = applyReferenceImagePorts(config, restoreData);
    } else if (type === 'CustomParams') {
        effectiveConfig = { ...config, inputs: getCustomParamsInputPorts(restoreData) };
    }
    const isClone = restoreData?.isClone === true && typeof restoreData?.cloneSourceId === 'string' && restoreData.cloneSourceId;
    const customTitle = typeof restoreData?.customTitle === 'string' && restoreData.customTitle.trim()
        ? restoreData.customTitle.trim()
        : '';
    const bodyClasses = ['node-body'];
    if (type === 'ImageGenerate' || type === 'TextChat') {
        bodyClasses.push('node-body-has-generation-progress');
    }
    const bodyClassName = bodyClasses.join(' ');
    return [
        renderNodeHeader(id, effectiveConfig, { customTitle, isClone }),
        renderPortSections(id, effectiveConfig),
        `<div class="${bodyClassName}">`,
        renderNodeBody(type, id, restoreData, state),
        '</div>',
        renderNodeRunCancelButton(id)
    ].join('');
}
