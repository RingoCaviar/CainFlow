import { getVideoResultSource } from '../media/video/video-result-persistence.js';
import { createVideoResultPlayer } from '../media/video/video-result-player.js';
import { originalPicker } from '../workflow/web-original-files.js';
import { focusImagePromptSource, readImagePromptSource } from '../../nodes/image-prompt-source.js';
import { setNodeMovableControlRoots } from '../../nodes/node-controls.js';
import { createNodeParameterLayout } from './node-parameter-layout.js';
import { bindParameterEntrance } from './node-parameter-motion.js';
import { hasVisualStyleReference } from '../../nodes/visual-style-view.js';
import { cleanupElementResources } from '../../core/common-utils.js';
import { readImageGenerationSettings } from '../../nodes/image-generation-settings.js';
import { REFERENCE_IMAGES_PORT } from '../../nodes/reference-image-ports.js';
import { createImageInputDetail } from './image-input-detail.js';
import { hasDedicatedInputPort } from '../../nodes/universal-input-policy.js';
import { isImageFirstCardNode } from '../../nodes/image-first-presentation.js';
import { getCanonicalImageList, getPrimaryTextInput } from '../execution/execution-data-utils.js';
import { resolveImagePreviewInputState } from '../media/image-display-input-state.js';
import { projectImageOutput } from '../../nodes/image-output-projection.js';
import { normalizeCameraState } from '../camera/camera-prompt-utils.js';
import { getSurfaceCoordinator } from './surface-coordinator.js';
import { projectImageCardRunStatus, renderImageNodeRunState } from '../../nodes/image-node-run-state.js';
import { getNodeModelConfigurationIssue } from '../execution/model-configuration-readiness.js';
import { appendReferenceDescriptions } from '../execution/reference-image-description.js';
import { getResolvedProviderForModel } from '../execution/provider-request-utils.js';
import { createCommerceImageSetView } from '../../nodes/commerce-image-set-view.js';
import { createProductRetouchView } from '../../nodes/product-retouch-view.js';
import { createImageGenerationBatchView } from './image-generation-batch.js';

const nodeLabels = { VisualStyle: '画面风格', ImageGenerate: '图片生成', VideoGenerate: '视频生成', TextChat: '智能对话', ECommerceImageSet: '电商套图', ProductRetouch: '产品精修', ImageImport: '导入', ImagePreview: '图片预览', ImageResize: '缩放图片', ColorReset: '复位颜色', ImageCompare: '图片对比', ImageMerge: '多图合一', ImageSave: '保存节点', CameraControl: '视角控制' };
const cameraFields = [['pitch', '俯仰角 Pitch'], ['yaw', '偏航角 Yaw'], ['distance', '距离 Distance'], ['fov', '视野角 FOV'], ['roll', '翻滚角 Roll']];
// Only ordinary empty states get onboarding copy. The media renderer owns
// loading, recovery and errors, including replacements of an existing element.
const emptyPreviewMessages = new Set(['无输入图片', '无输入视频', '运行后预览图片', '运行后显示图片',
    '运行后显示图片或视频', '运行后对比图片', '运行后查看合并图片', '等待上游图片', '等待图片输入',
    '等待 B 输入', '等待 A / B 输入', '拖拽图片到此处', '输入 URL 后自动显示预览']);

/** A single editor presentation; the workflow and its original controls remain authoritative. */
export function createImageFirstCanvas({ state, selectionApi, documentRef, windowRef, storage,
    getCachedOutputValue = () => undefined,
    openKeyboardConnection, runCurrentNode, waitForNodeRun, cancelCommerceImageSet, removeCommerceScene, fitNode, savePresentation, onSettingsChanged = () => {}, bindPorts = () => {}, updateInputConnection, swapInputConnections, moveMergeInputConnection,
    panelManager = null, openModelSettings = () => {}, openResultPreview = () => {}, focusReferenceSource = () => {},
    openShotError = () => {}, openNodeFailureLog = () => false, openReferencePreview = null, bindReferencePrompt = null,
    uploadRetouchReference, referenceImageCatalog, pickCommerceStyleReference, onNativeClipboardWrite, readReferenceAsset, readCommerceAsset }) {
    const views = new Map();
    const geometryClasses = new Set(['selected', 'is-interacting', 'connection-insert-candidate', 'connection-shake-armed',
        'is-virtualized', 'render-refresh', 'is-editing-image']);
    const presentationClasses = value => (value || '').split(/\s+/).filter(name => name && !geometryClasses.has(name)).sort().join(' ');
    const surfaces = getSurfaceCoordinator(documentRef);
    const panel = documentRef.createElement('section');
    panel.id = 'image-parameter-panel';
    panel.className = 'image-parameter-panel';
    panel.setAttribute('aria-label', '节点参数浮层');
    panel.tabIndex = -1;
    panel.hidden = true;
    const toolIcon = name => `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${name === 'close' ? '<path d="m6 6 12 12M6 18 18 6"/>' : name === 'restore' ? '<path d="M8 3v5H3m18 8h-5v5M8 8 3 3m13 13 5 5"/>' : '<path d="M14 3h7v7M10 21H3v-7M21 3l-7 7M3 21l7-7"/>'}</svg>`;
    panel.innerHTML = `<header class="image-parameter-header"><h2 class="image-parameter-title"></h2><span class="image-parameter-drag-handle" tabindex="0" role="button" aria-label="拖动节点参数浮层" hidden><svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><circle cx="9" cy="5" r="1.5"/><circle cx="15" cy="5" r="1.5"/><circle cx="9" cy="12" r="1.5"/><circle cx="15" cy="12" r="1.5"/><circle cx="9" cy="19" r="1.5"/><circle cx="15" cy="19" r="1.5"/></svg></span><div class="image-parameter-tools"><button type="button" data-parameter-action="expand" aria-label="放大节点参数浮层" aria-pressed="false">${toolIcon('expand')}</button><button type="button" data-parameter-action="close" aria-label="关闭节点参数浮层">${toolIcon('close')}</button></div></header>
        <div class="image-parameter-scroll"></div><footer class="image-parameter-footer"><span class="image-parameter-feedback" role="status"></span><span class="image-parameter-count-slot" hidden></span><button type="button" class="save-btn" data-parameter-action="generate">生成</button></footer>
        <span class="image-parameter-resize" data-parameter-resize="width" tabindex="0" role="separator" aria-orientation="vertical" aria-label="调整节点参数浮层宽度"></span>
        <span class="image-parameter-resize-height" data-parameter-resize="height" tabindex="0" role="separator" aria-orientation="horizontal" aria-label="调整节点参数浮层高度" hidden></span>
        <span class="image-parameter-resize-corner" data-parameter-resize="both" tabindex="0" role="button" aria-label="调整节点参数浮层大小" hidden></span>`;
    const store = documentRef.createElement('div');
    store.hidden = true;
    store.className = 'image-parameter-store';
    documentRef.body.append(store, panel);
    const header = panel.querySelector('.image-parameter-header');
    const scroll = panel.querySelector('.image-parameter-scroll');
    const targetContext = documentRef.createElement('div');
    targetContext.className = 'image-parameter-context';
    scroll.before(targetContext);
    const feedback = panel.querySelector('.image-parameter-feedback');
    const footer = panel.querySelector('.image-parameter-footer');
    const countSlot = panel.querySelector('.image-parameter-count-slot');
    const generate = panel.querySelector('[data-parameter-action="generate"]');
    const connectInput = documentRef.createElement('button');
    connectInput.type = 'button';
    connectInput.className = 'save-btn-secondary';
    connectInput.dataset.parameterAction = 'connect-input';
    connectInput.setAttribute('aria-haspopup', 'menu');
    connectInput.hidden = true;
    generate.before(connectInput);
    connectInput.addEventListener('click', () => {
        if (!current || connectInput.hidden || connectInput.disabled) return;
        openKeyboardConnection?.(connectInput, { nodeId: current.id, portName: connectInput.dataset.port,
            dataType: 'image', isOutput: false });
    });
    const configuration = documentRef.createElement('div');
    configuration.className = 'image-parameter-configuration';
    configuration.hidden = true;
    configuration.innerHTML = '<span role="status"></span><button type="button" data-parameter-action="configure-model">配置生图模型</button>';
    const configurationMessage = configuration.querySelector('span');
    const configureModel = configuration.querySelector('button');
    scroll.append(configuration);
    documentRef.addEventListener('cainflow:configure-provider-model', event => {
        openModelSettings({ ...event.detail, onClose: () => { if (current) refreshNode(current.id); } });
    });
    configureModel.addEventListener('click', () => {
        if (!current) return;
        const issue = getNodeModelConfigurationIssue({ state, node: current, documentRef });
        if (issue?.selectModel) {
            setGroup(current, 'model', { focus: true });
            const picker = views.get(current).settingsPopup?.querySelector('.provider-picker');
            if (picker) {
                picker.open = true;
                picker.querySelector('[data-choice]:not(:disabled)')?.focus();
            }
            return;
        }
        openModelSettings({ ...issue?.target, onClose: () => { if (current) refreshNode(current.id); } });
    });
    const emptyPreviewContents = new WeakMap();

    let current = null, closed = null, returnFocusElement = null, deferredRetouchDock = null;
    const closeButton = panel.querySelector('[data-parameter-action="close"]');
    const entrance = bindParameterEntrance(panel, windowRef, state);
    const layout = createNodeParameterLayout({ state, documentRef, windowRef, storage, panel, views, editor: { get current() { return current; } },
        nodeLabels, toolIcon, setText, surfaces, cancelDeferredRetouchDock, entrance });
    const { position, schedulePosition, positionSettingsPopup, updateMode, isDocked } = layout;
    function setReturnFocus(node, candidate = documentRef.activeElement) {
        if (node.type === 'ImageImport') returnFocusElement = node.el;
        else if (candidate?.isConnected && !panel.contains(candidate) && !candidate.closest?.('.image-parameter-store')
            && (node.el.contains(candidate))
            && candidate.matches?.('button,input,textarea,select,a[href],[tabindex]')) returnFocusElement = candidate;
        else { node.el.setAttribute('tabindex', '-1'); returnFocusElement = node.el; }
    }

    function park() {
        layout.editorChanged();
        if (header.parentNode !== panel) panel.prepend(header);
        if (current?.parameterRoot) {
            const currentView = views.get(current);
            currentView?.settingsPopup?.hidePopover?.();
            if (currentView?.footerTools) current.parameterRoot.append(currentView.footerTools);
            if (currentView?.batch) current.parameterRoot.append(currentView.batch.element);
            const countField = currentView?.countField;
            if (countField) { current.parameterRoot.append(countField); countField.hidden = true; }
            panel.append(footer);
            store.append(current.parameterRoot);
        }
        current?.el?.classList.remove('is-editing-image');
        current = null;
    }
    function close({ remember = true } = {}) {
        entrance.settle();
        cancelDeferredRetouchDock();
        if (remember) closed = current;
        layout.closeLayout();
        park();
        panel.hidden = true;
        updateMode();
        panel.setAttribute('aria-hidden', 'true'); panel.inert = true;
    }
    function remove(node) {
        const view = views.get(node);
        if (!view) return;
        if (deferredRetouchDock?.node === node) cancelDeferredRetouchDock();
        if (current === node) close({ remember: false });
        view.observer.disconnect();
        view.resizeObserver?.disconnect();
        cleanupElementResources(view.form);
        view.form.remove();
        views.delete(node);
        setNodeMovableControlRoots(node);
        delete node.parameterRoot;
        delete node.onImageFirstSelect;
    }
    function sweep() {
        for (const [node, view] of views) {
            const active = state.nodes.get(node.id) === node;
            if (!active) {
                if (current === node) close({ remember: false });
                view.fragment.append(view.form);
            } else if (view.form.parentNode === view.fragment) store.append(view.form);
        }
    }
    function setGroup(node, group, { focus = false } = {}) {
        entrance.settle();
        const view = views.get(node);
        if (!view) return;
        if (view.settingsPopup && group === 'advanced' && node.type === 'ImageGenerate') group = 'more';
        if (view.settingsPopup && !view.groupButtons.has(group)) return;
        if (view.settingsPopup?.matches(':popover-open')) surfaces?.closePopovers?.(panel);
        // A submenu entry selects a page; closing the popup must not turn the
        // next activation of that same page into an empty menu.
        view.group = view.settingsPopup ? group : view.group === group ? null : group;
        for (const section of view.sections) {
            section.hidden = section.dataset.parameterGroup !== view.group && !(view.settingsPopup && view.group === 'more' && section.dataset.parameterGroup === 'advanced');
            if (section.tagName === 'DETAILS') section.open = !section.hidden;
        }
        if (view.inputToggle || view.resetToolbar) refreshNode(node.id);
        view.form.querySelectorAll('[data-parameter-group-toggle]').forEach(button => {
            button.setAttribute('aria-expanded', String(button.dataset.parameterGroupToggle === view.group));
        });
        for (const [name, button] of view.groupButtons || []) button.setAttribute('aria-expanded', String(name === view.group));
        if (view.settingsPopup && current === node) {
            view.settingsPopup.setAttribute('aria-label', view.groupButtons.get(group).dataset.parameterGroupLabel);
            view.settingsPopup.showPopover();
            surfaces?.openPopover?.(view.settingsPopup.id, { element: view.settingsPopup, trigger: view.groupButtons.get(group), relatedTriggers: [...view.groupButtons.values()], owner: panel, close: () => view.settingsPopup.hidePopover() });
            const placement = positionSettingsPopup();
            view.settingsPopup.scrollTop = 0;
            // Keyboard focus must stay visible during the menu entrance.
            entrance.play(view.settingsPopup, placement, { keepFocusVisible: focus });
            if (focus) {
                const control = [...view.settingsPopup.querySelectorAll('button, input, select, textarea, summary, [tabindex]')]
                    .find(element => !element.disabled && element.tabIndex >= 0 && element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }));
                control?.focus();
            }
        }
        schedulePosition();
    }
    function setText(element, text) {
        if (element.textContent !== text) element.textContent = text;
    }
    function createSettingsPopup(node, form, sections, entries) {
        const groupButtons = new Map();
        const settingsPopup = documentRef.createElement('div');
        settingsPopup.className = 'image-parameter-settings-popup';
        settingsPopup.id = `${node.id}-parameter-settings`;
        // The coordinator owns outside-click and Escape dismissal.
        settingsPopup.setAttribute('popover', 'manual');
        for (const [name, label] of entries) {
            const button = documentRef.createElement('button');
            button.type = 'button';
            button.textContent = label;
            button.dataset.nodeReadAction = 'true';
            button.dataset.parameterGroupToggle = name;
            button.dataset.parameterGroupLabel = label;
            button.setAttribute('aria-expanded', 'false');
            button.setAttribute('aria-controls', settingsPopup.id);
            button.addEventListener('click', event => {
                if (views.get(node)?.group === name && settingsPopup.matches(':popover-open')) surfaces?.closePopovers?.(panel);
                else setGroup(node, name, { focus: event.detail === 0 });
            });
            groupButtons.set(name, button);
        }
        settingsPopup.append(...sections);
        settingsPopup.addEventListener('beforetoggle', event => {
            if (event.newState === 'closed') entrance.settle();
        });
        settingsPopup.addEventListener('toggle', () => {
            const visible = settingsPopup.matches(':popover-open');
            for (const [name, button] of groupButtons) button.setAttribute('aria-expanded', String(visible && views.get(node)?.group === name));
            if (!visible) surfaces?.forgetPopover?.(settingsPopup.id);
        });
        form.append(settingsPopup);
        return { settingsPopup, groupButtons };
    }
    function openEmptyAction(node, view, action) {
        if (state.nodes.get(node.id) !== node || views.get(node) !== view || !node.el.isConnected
            || node.enabled === false || node.isClone || state.runningNodeIds?.has(node.id)) return;
        if (action === 'file') {
            view.selectFile?.click();
            return;
        }
        select(node);
        if (action === 'model') {
            if (!configuration.hidden) configureModel.click();
        } else if (action === 'prompt') {
            const source = readImagePromptSource(state, node.id, getCachedOutputValue);
            focusImagePromptSource(view.form.querySelector('.image-node-prompt-field'), source);
        } else if (action === 'url') {
            documentRef.getElementById(`${node.id}-url-input`)?.focus();
        }
    }
    function updateEmptyContent(element, node, view, name, message, action = '', actionText = '') {
        let content = emptyPreviewContents.get(element);
        if (content?.title.parentElement !== element) {
            const title = documentRef.createElement('span');
            title.className = 'image-first-empty-title';
            const detail = documentRef.createElement('span');
            detail.className = 'image-first-empty-detail';
            element.append(title, detail);
            content = { title, detail, action };
            emptyPreviewContents.set(element, content);
        }
        setText(content.title, name);
        setText(content.detail, message);
        if (content.detail.hidden === Boolean(message)) content.detail.hidden = !message;
        content.action = node.enabled === false || node.isClone ? '' : action;
        if (content.action && !content.button) {
            const button = documentRef.createElement('button');
            button.type = 'button';
            button.className = 'image-first-empty-action';
            button.addEventListener('mousedown', event => {
                if (!state.batchConnectionMode?.sourceNodeId) event.stopPropagation();
            });
            button.addEventListener('click', event => {
                event.stopPropagation();
                if (button.isConnected && !button.hidden && content.action) openEmptyAction(node, view, content.action);
            });
            element.append(button);
            content.button = button;
        }
        if (content.button) {
            if (content.button.hidden === Boolean(content.action)) content.button.hidden = !content.action;
            setText(content.button, actionText);
        }
    }
    function refreshMediaEmptyContent(node, view, name, previewMessage = '') {
        const placeholders = node.el.querySelectorAll('.preview-placeholder, .save-preview-placeholder, .drop-text');
        if (!placeholders.length) return;
        for (const element of placeholders) {
            const canonicalText = element.querySelector(':scope > .preview-placeholder-text');
            let source = canonicalText?.textContent.trim() || '';
            if (!canonicalText) {
                for (const child of element.childNodes) if (child.nodeType === 3) source += child.textContent;
                source = source.trim();
            }
            const ordinary = emptyPreviewMessages.has(source);
            element.classList.toggle('image-first-empty-name', ordinary);
            if (!ordinary) {
                const content = emptyPreviewContents.get(element);
                content?.title.remove();
                content?.detail.remove();
                content?.button?.remove();
                emptyPreviewContents.delete(element);
                continue;
            }
            // Legacy markup uses a bare text node. Give the media renderer its
            // canonical span so it can update it without touching our controls.
            if (!canonicalText) {
                const text = documentRef.createElement('span');
                text.className = 'preview-placeholder-text';
                text.textContent = source;
                for (const child of Array.from(element.childNodes)) if (child.nodeType === 3) child.remove();
                element.append(text);
            }
            let message = source, action = '', label = '';
            if (node.type === 'ImageImport') {
                const byUrl = source === '输入 URL 后自动显示预览';
                const retained = !byUrl && (node.imageImportAssetKey || node.data?.imageImportAssetKey || node.data?.mediaAssetKeys?.length);
                if (retained) {
                    message = node.data?.mediaIntegrity?.state === 'missing'
                        ? '已保存的图片暂不可用，请从媒体管理恢复' : '等待已保存图片的预览';
                } else {
                    const canChooseOriginal = Boolean(originalPicker(documentRef.defaultView));
                    message = byUrl ? '输入链接后预览图片' : canChooseOriginal ? '将文件拖到这里' : '将图片拖到这里';
                    action = byUrl ? 'url' : 'file';
                    label = byUrl ? '输入图片链接' : canChooseOriginal ? '选择本地原件' : '选择图片、视频或音频';
                }
            } else if (previewMessage) message = previewMessage;
            updateEmptyContent(element, node, view, name, message, action, label);
        }
    }
    function refreshGenerationEmptyContent(node, view, name, settings) {
        const empty = view.result.hidden;
        if (view.placeholder.hidden === empty) view.placeholder.hidden = !empty;
        if (!empty) return;
        const busy = node.isFailed || node.executionFailure || ['waiting', 'running', 'error'].includes(node.runStatus)
            || state.runningNodeIds?.has(node.id);
        if (busy || node.enabled === false || node.isClone) {
            updateEmptyContent(view.placeholder, node, view, name, '');
            return;
        }
        const issue = getNodeModelConfigurationIssue({ state, node, documentRef });
        if (issue) {
            updateEmptyContent(view.placeholder, node, view, name, issue.message, 'model', issue.selectModel ? '选择模型' : '配置生图模型');
        } else if (readImagePromptSource(state, node.id, getCachedOutputValue).active) {
            updateEmptyContent(view.placeholder, node, view, name, '使用上游已有提示词');
        } else if (!String(settings.prompt || '').trim()) {
            updateEmptyContent(view.placeholder, node, view, name, '', 'prompt', '填写提示词');
        } else {
            updateEmptyContent(view.placeholder, node, view, name, '打开节点参数以生成图片');
        }
    }
    function refreshNode(nodeId) {
        const node = state.nodes.get(nodeId), view = views.get(node);
        if (!view) return;
        if (view.runIndicator) {
            const status = projectImageCardRunStatus(node, state.runningNodeIds?.has(nodeId));
            const { runIndicator } = view;
            if (runIndicator.hidden !== !status) runIndicator.hidden = !status;
            if (status) {
                if (runIndicator.dataset.status !== status.status) runIndicator.dataset.status = status.status;
                if (runIndicator.dataset.label !== status.label) {
                    runIndicator.dataset.label = status.label;
                    setText(runIndicator.querySelector('.node-execution-ribbon__label') || runIndicator, status.label);
                }
            }
        }
        let mergeSourceCount = 0, mergeHasEnabledSource = false, mergeFeedback = '';
        node.refreshVisualStyle?.();
        view.commerce?.refresh();
        view.retouch?.refresh();
        if (view.referenceDetails) {
            view.referenceDetails.hidden = !state.connections.some(edge => edge.to.nodeId === nodeId && edge.to.port === REFERENCE_IMAGES_PORT);
        }
        const name = node.el.dataset.nodeTitle || node.customTitle || nodeLabels[node.type];
        if (view.chatEmptyTitle) setText(view.chatEmptyTitle, name);
        if (view.cardName) {
            const kind = node.type === 'ImageGenerate' ? '生图' : node.type === 'VideoGenerate' ? '视频' : '预览';
            const hasDistinctName = name !== nodeLabels[node.type] && name !== kind && !name.startsWith(kind + ' · ');
            setText(view.cardName, hasDistinctName ? `${kind} · ${name}` : name);
        }
        if (node.type !== 'ImagePreview' && node.type !== 'ImageResize') refreshMediaEmptyContent(node, view, name);
        if (node.type === 'ImageGenerate' || view.player) {
            const field = suffix => documentRef.getElementById(`${node.id}-${suffix}`)?.value;
            const settings = view.player ? {
                apiConfigId: field('apiconfig'), providerId: field('provider'),
                aspect: field('param-size')?.replace('x', '×') || field('param-aspect_ratio') || (field('param-ratio') ?? field('aspect')),
                resolution: field('param-resolution'),
                duration: field('param-duration') || field('param-seconds')
            } : readImageGenerationSettings(node, documentRef);
            if (view.player) {
                // Never preload provider links from restored workflows.
                const clip = node.data?.video;
                const url = clip?.url?.startsWith('blob:') ? clip.url
                    : clip?.assetKey && windowRef.__cainflowRuntime?.target !== 'web' ? getVideoResultSource(clip) : '';
                if (url !== (view.player.getAttribute('src') || '')) {
                    if (url) view.player.src = url;
                    else { view.player.removeAttribute('src'); view.player.load(); }
                }
                view.result.hidden = !url;
                view.placeholder.hidden = !!url;
                if (!url) updateEmptyContent(view.placeholder, node, view, name, '');
            } else refreshGenerationEmptyContent(node, view, name, settings);
            const model = state.models.find(item => item.id === settings.apiConfigId);
            const provider = model ? getResolvedProviderForModel(model, state.providers, settings.providerId)
                : state.providers.find(site => site.id === settings.providerId);
            const automaticLabel = value => !value || value === 'auto' ? '自动' : value;
            const resolutionLabel = settings.resolution === 'custom'
                ? `${settings.customWidth || '自动'} × ${settings.customHeight || '自动'}`
                : automaticLabel(settings.resolution);
            const aspectLabel = automaticLabel(settings.aspect);
            const durationLabel = String(settings.duration) === '-1' ? '自动时长'
                : /^\d+$/.test(settings.duration) ? settings.duration + 's' : settings.duration;
            const sizeSummary = view.player ? [aspectLabel === 'adaptive' ? '自适应' : settings.aspect && aspectLabel, settings.resolution, durationLabel].filter(Boolean).join(' · ') || '输出设置'
                : aspectLabel === '自动' && resolutionLabel === '自动' ? '尺寸 · 自动' : `${aspectLabel} · ${resolutionLabel}`;
            if (view.settingsEntry) {
                setText(view.settingsEntry.querySelector('.image-parameter-entry-label'), sizeSummary);
                view.settingsEntry.title = view.player
                    ? (sizeSummary === '输出设置' ? '视频输出设置' : `视频输出设置：${sizeSummary}`)
                    : `比例与分辨率：${sizeSummary}`;
                view.settingsEntry.setAttribute('aria-label', view.settingsEntry.title);
            }
            for (const [group, button] of view.groupButtons || []) {
                if (group === 'size') continue;
                if (group === 'more') {
                    button.title = view.player ? '更多设置与任务详情' : '更多设置：质量、背景、内容审核与高级参数';
                    continue;
                }
                const text = group === 'model' ? [model?.name || model?.modelId || '选择模型', provider?.name].filter(Boolean).join(' · ')
                    : group === 'size' ? sizeSummary
                        : '更多设置';
                setText(button.querySelector('.image-parameter-entry-label') || button, text);
                button.setAttribute('aria-label', group === 'model' ? `模型与供应商：${text}` : text);
                if (button.title !== text) button.title = text;
            }
            if (!view.player) renderImageNodeRunState(node);
        } else if (node.type === 'ImageImport') {
            const label = `${node.el.dataset.nodeTitle || node.customTitle || nodeLabels[node.type]} · 节点参数`;
            if (node.el.getAttribute('aria-label') !== label) node.el.setAttribute('aria-label', label);
            const mode = node.editingImportUrl ? 'url'
                : documentRef.getElementById(`${node.id}-import-mode`)?.value || node.importMode || 'upload';
            if (view.urlFields.hidden !== (mode !== 'url')) view.urlFields.hidden = mode !== 'url';
            view.urlFields.classList.toggle('hidden', mode !== 'url');
            const original = node.importMode === 'original';
            const canChooseOriginal = Boolean(node.chooseOriginalFile && originalPicker(documentRef.defaultView));
            if (view.originalFileActions) view.originalFileActions.hidden = !original || mode === 'url';
            if (view.uploadCopy) view.uploadCopy.hidden = mode === 'url' || !(original || canChooseOriginal);
            if (view.selectFile) {
                view.selectFile.classList.toggle('image-import-action', canChooseOriginal);
                setText(view.selectFile.querySelector('.image-import-action-label'), canChooseOriginal ? '选择本地原件' : '选择图片、视频或音频');
                const hint = view.selectFile.querySelector('.image-import-action-hint');
                if (hint.hidden === canChooseOriginal) {
                    hint.hidden = !canChooseOriginal;
                    if (canChooseOriginal) view.selectFile.setAttribute('aria-describedby', hint.id);
                    else view.selectFile.removeAttribute('aria-describedby');
                }
            }
            setText(view.model, mode === 'url' ? 'URL 来源' : '本地素材');
        } else if (node.type === 'ImagePreview' || node.type === 'ImageResize') {
            let hasSource = false, hasEnabledSource = false;
            for (const edge of state.connections) {
                if (edge.to.nodeId !== node.id || edge.to.port !== 'image') continue;
                const source = state.nodes.get(edge.from.nodeId);
                if (source) {
                    hasSource = true;
                    hasEnabledSource = source.enabled !== false;
                    if (hasEnabledSource) break;
                }
            }
            const waitingMessage = node.type === 'ImageResize' ? '已连接，等待图片' : '等待上游图片';
            refreshMediaEmptyContent(node, view, name, hasEnabledSource ? waitingMessage
                : hasSource ? '启用上游节点以更新预览' : '从上游图片节点拖线连接');
        } else if (node.type === 'ImageMerge' && current === node) {
            const { count } = projectImageOutput(node, getCanonicalImageList(node));
            const { mergeState, mergeMessage } = node.el.querySelector('.image-merge-preview')?.dataset || {};
            const imageConnections = state.connections.filter(edge => edge.to.nodeId === node.id && /^image_\d+$/.test(edge.to.port));
            mergeSourceCount = imageConnections.length;
            mergeHasEnabledSource = imageConnections.some(edge => {
                const source = state.nodes.get(edge.from.nodeId);
                return source && source.enabled !== false;
            });
            if (mergeMessage && mergeMessage !== '等待图片输入') mergeFeedback = mergeMessage;
            else if (count && mergeState === 'current') mergeFeedback = `输出 ${count} 张`;
            else if (mergeSourceCount) mergeFeedback = mergeHasEnabledSource ? '等待来源输出' : '没有可用的图片来源';
        } else if (node.type === 'ColorReset') {
            const message = node.el.querySelector('.preview-container')?.dataset.processingMessage;
            setText(view.model, `${nodeLabels[node.type]}${message ? ` · ${message}` : ''}`);
            setText(view.references, `输入 ${state.connections.filter(edge => edge.to.nodeId === node.id).length}`);
        } else if (node.type === 'ImageCompare') {
            const message = node.el.querySelector('.image-compare-container')?.dataset.compareMessage;
            setText(view.model, `${nodeLabels[node.type]}${message ? ` · ${message}` : ''}`);
            const edges = state.connections.filter(edge => edge.to.nodeId === node.id);
            setText(view.references, `A ${edges.some(edge => edge.to.port === 'imageA') ? '已连接' : '可选'} · B ${edges.some(edge => edge.to.port === 'imageB') ? '已连接' : '必需'}`);
        } else if (node.type === 'ImageSave') {
            const { count } = projectImageOutput(node, getCanonicalImageList(node));
            const videos = Array.isArray(node.data?.videos) && node.data.videos.length ? node.data.videos : node.data?.video ? [node.data.video] : [];
            const message = node.el.querySelector('.save-preview-container')?.dataset.saveMessage;
            setText(view.model, `图片 ${count} 张 · 视频 ${videos.length} 个${message ? ` · ${message}` : ''}`);
            setText(view.references, `输入 ${state.connections.filter(edge => edge.to.nodeId === node.id).length}`);
        } else if (node.type === 'CameraControl') {
            const settings = normalizeCameraState(Object.fromEntries(cameraFields.map(([key]) => [key, node.data?.[key] ?? node[key]])));
            const message = node.el.querySelector('.camera-control-node-preview')?.dataset.cameraMessage;
            setText(view.model, `俯仰 ${settings.pitch}° · 偏航 ${settings.yaw}°${message ? ` · ${message}` : ''}`);
            setText(view.cameraPrompt, node.data?.cameraPrompt || node.data?.text || '');
        }
        if (view.balanceStatus) view.balanceStatus.hidden = view.balanceStatus.textContent.trim() === '原始设置';
        view.inputs?.refresh();
        if (current === node) {
            panel.dataset.importMode = node.type === 'ImageImport'
                ? (!view.urlFields.hidden ? 'url' : node.importMode === 'original' ? 'original' : 'upload') : '';
            layout.setWidthHandleHidden(node.type === 'ImageImport' && panel.dataset.importMode !== 'url');
            const running = state.runningNodeIds?.has(node.id) || ['waiting', 'running'].includes(node.runStatus) || node.el.classList.contains('running');
            const isChat = node.type === 'TextChat';
            const requiredInput = { ImageCompare: 'imageB', ImageResize: 'image', ColorReset: 'image', ImagePreview: 'image' }[node.type];
            const incoming = requiredInput ? state.connections.filter(edge => edge.to.nodeId === node.id) : [];
            const sources = incoming.filter(edge => edge.to.port === requiredInput)
                .map(edge => state.nodes.get(edge.from.nodeId)).filter(Boolean);
            const missingInput = !!requiredInput && !sources.length;
            const disabledSource = sources.length > 0 && sources.every(source => source.enabled === false);
            const compactInput = missingInput && (
                (node.type === 'ImagePreview' && resolveImagePreviewInputState(node, []) === 'empty')
                || (node.type === 'ImageCompare' && !incoming.some(edge => edge.to.port === 'imageA' || edge.to.port === 'imageB'))
            );
            panel.dataset.compactInput = String(compactInput);
            if (view.inputToggle) {
                view.inputToggle.setAttribute('aria-expanded', String(view.group === 'input'));
                setText(view.inputToggle, view.group === 'input' ? '返回缩放设置' : sources.length ? `输入 · ${sources.length}` : '输入');
            }
            if (view.resetToolbar) view.resetToolbar.hidden = view.group !== 'settings';
            connectInput.hidden = !missingInput;
            if (missingInput) {
                Object.assign(connectInput.dataset, { nodeId: node.id, port: requiredInput, type: 'image', direction: 'input' });
                connectInput.disabled = running || node.enabled === false || node.isClone || state.historyTransitionInProgress || state.canvasPlanApplying;
                setText(connectInput, node.type === 'ImageCompare' ? '连接 B 图' : '连接图片');
            }
            const generationCount = node.type === 'ImageGenerate' ? readImageGenerationSettings(node, documentRef).generationCount : Number(view.countField?.querySelector('input')?.value) || 1;
            generate.hidden = missingInput || ['ImageImport', 'ImageSave'].includes(node.type) || (isDocked() && !view.player)
                || (node.type === 'ImageMerge' && !mergeSourceCount)
                || (node.type === 'VisualStyle' && !hasVisualStyleReference(state, node.id));
            setText(generate, node.type === 'ImagePreview' ? (running ? '更新中' : '更新预览')
                : node.type === 'ImageCompare' ? (running ? '更新中' : '更新对比')
                : node.type === 'ImageMerge' ? (running ? '合并中' : '更新合并')
                : node.type === 'ImageSave' ? (running ? '更新中' : '更新媒体')
                : node.type === 'VisualStyle' ? (running ? '提取中…' : '提取风格')
                : node.type === 'CameraControl' ? '编辑视角'
                : isChat ? (running ? '生成回复中…' : '生成回复')
                : node.type === 'ImageResize' ? (running ? '处理中' : '处理图片')
                    : node.type === 'ColorReset' ? (running ? '调色中' : '应用调色') : (generationCount > 1 ? `生成 ×${generationCount}` : '生成'));
            const issue = node.type === 'ImageGenerate' || view.player || (isChat && !node.isClone)
                ? getNodeModelConfigurationIssue({ state, node, documentRef }) : null;
            let needsQuestion = false;
            let chatHint = '';
            if (isChat) {
                const { question, questionSource, answerState, search, reuse, systemPrompt } = view.chat;
                const modelButton = view.groupButtons.get('model');
                const model = state.models.find(item => item.id === documentRef.getElementById(`${node.id}-apiconfig`)?.value);
                const providerId = documentRef.getElementById(`${node.id}-provider`)?.value;
                const provider = model ? getResolvedProviderForModel(model, state.providers, providerId)
                    : state.providers.find(site => site.id === providerId);
                const modelName = model?.name || model?.modelId;
                setText(modelButton, [modelName || '模型与供应商', provider?.name].filter(Boolean).join(' · '));
                const modelTitle = ['模型与供应商', modelName, provider?.name].filter(Boolean).join(' · ');
                if (modelButton.title !== modelTitle) {
                    modelButton.title = modelTitle;
                    modelButton.setAttribute('aria-label', modelTitle);
                }
                const questionLinks = state.connections.filter(({ from, to }) => {
                    if (to.nodeId !== node.id || to.port !== 'prompt') return false;
                    const source = state.nodes.get(from.nodeId);
                    return source && source.enabled !== false;
                });
                const hasLinkedQuestion = questionLinks.some(({ from }) =>
                    getPrimaryTextInput(getCachedOutputValue(state.nodes.get(from.nodeId), from.port)).trim());
                questionSource.hidden = questionLinks.length === 0;
                setText(questionSource, hasLinkedQuestion ? '运行时优先使用连接的文本' : '连接的节点还没有文本');
                if (questionLinks.length) question.setAttribute('aria-describedby', questionSource.id);
                else question.removeAttribute('aria-describedby');
                needsQuestion = !hasLinkedQuestion && !question.value.trim() && !appendReferenceDescriptions('', state, node.id).trim();
                setText(answerState, [
                    search.checked && '已开启联网',
                    reuse.checked && '已开启复用',
                    systemPrompt.value.trim() && '已设置系统提示语'
                ].filter(Boolean).join(' · '));
                if (!running && !issue) {
                    if (node.isClone) chatHint = '请到原节点生成回复';
                    else if (node.enabled === false) chatHint = '启用此节点后可生成回复';
                    else if (needsQuestion) chatHint = '先输入你想问的问题';
                }
            }
            if (view.batch) {
                const { allFailed } = view.batch.refresh({ running, blocked: !!issue || running || node.enabled === false || node.isClone === true });
                view.form.classList.toggle('has-failed-image-batch', allFailed);
            }
            configuration.hidden = !issue;
            setText(configurationMessage, issue?.message || '');
            setText(configureModel, issue?.selectModel ? '选择模型' : isChat ? '配置对话模型' : view.player ? '配置视频模型' : '配置生图模型');
            generate.disabled = missingInput || disabledSource || !!issue || running || node.enabled === false
                || (isChat && (node.isClone === true || needsQuestion))
                || (node.type === 'VisualStyle' && (state.isRunning || state.runningNodeIds?.size > 0 || node.isClone))
                || (node.type === 'ImageMerge' && !mergeHasEnabledSource)
                || (node.type === 'CameraControl' && (node.isClone || view.cameraOpen?.disabled));
            const inputHint = disabledSource ? '启用上游节点后可更新。'
                : missingInput && node.type === 'ImagePreview' && node.previewInputState === 'stale' ? '保留上次预览，连接图片后可更新。'
                : compactInput ? (node.type === 'ImageCompare' ? 'B 图必需，A 图可选' : '预览来源的完整批次')
                : missingInput ? (node.type === 'ImageCompare' ? '' : '先连接上游图片。') : '';
            setText(feedback, inputHint || chatHint || (node.type === 'ImageImport' ? '可从卡片导入，也可切换到 URL 输入图片链接。'
                : node.type === 'ImagePreview' ? (node.previewInputState === 'stale' ? '未更新 · 当前无输入' : node.previewInputState === 'empty' ? '当前无输入' : '预览当前连接的图片')
                    : node.type === 'ImageCompare' ? (missingInput ? '' : node.el.querySelector('.image-compare-container')?.dataset.compareMessage || 'B 为必需输入；A 可选，移动指针调整分界。')
                    : node.type === 'ImageMerge' ? mergeFeedback
                    : node.type === 'ImageSave' ? node.el.querySelector('.save-preview-container')?.dataset.saveMessage || '修改文件名后，使用卡片上的保存按钮保存媒体。'
                    : node.type === 'CameraControl' ? '在独立编辑器调整相机；参数即时保存，输出为相机提示词。'
                    : node.type === 'ImageResize' || node.type === 'ColorReset' ? '修改即时预览；点击按钮执行当前节点。'
                    : documentRef.getElementById(`${node.id}-run-status`)?.textContent || '修改不会自动生成'));
            const passiveFeedback = ['修改不会自动生成', '待运行', '已完成', '当前无输入', '预览当前连接的图片',
                'B 为必需输入；A 可选，移动指针调整分界。',
                '修改文件名后，使用卡片上的保存按钮保存媒体。', '在独立编辑器调整相机；参数即时保存，输出为相机提示词。',
                '修改即时预览；点击按钮执行当前节点。'];
            const hasFeedback = !view.player && node.type !== 'VisualStyle' && node.type !== 'ImageGenerate' && node.type !== 'ProductRetouch'
                && !!feedback.textContent && !passiveFeedback.includes(feedback.textContent);
            feedback.hidden = !hasFeedback;
            panel.dataset.hasFeedback = String(hasFeedback);
            footer.hidden = node.type === 'ImageImport' || (generate.hidden && !hasFeedback && ['ImageSave', 'ImageMerge', 'VisualStyle'].includes(node.type));
            schedulePosition();
        }
    }
    function focusImportParameters(node) {
        const firstControl = node.parameterRoot.querySelector('.image-import-mode-btn:enabled');
        (firstControl?.checkVisibility() ? firstControl : panel).focus({ preventScroll: true });
    }

    function open(node, group, { preview = false } = {}) {
        if (!views.has(node) || state.nodes.get(node.id) !== node) return;
        // Explicit opening already renders the new selection.
        cancelSelectionFrame();
        const wasHidden = panel.hidden;
        const opening = current !== node || wasHidden;
        if (opening) entrance.settle();
        cancelDeferredRetouchDock();
        sweep();
        if (current !== node) { layout.cancelGesture(); setReturnFocus(node); park(); }
        // A press can still turn into a drag. Leave other drawers intact until release.
        if (!preview) panelManager?.beforeOpen?.('parameters');
        current = node; closed = null;
        updateMode();
        if (node.parameterRoot.parentNode !== scroll) scroll.insertBefore(node.parameterRoot, configuration);
        if (footer.parentNode !== panel) panel.append(footer);
        const view = views.get(node);
        countSlot.hidden = !view.countField;
        if (view.countField) {
            if (view.countField.parentNode !== countSlot) countSlot.append(view.countField);
            view.countField.hidden = false;
        }
        if (view.footerTools) {
            footer.insertBefore(view.footerTools, view.footerTools.classList.contains('parameter-leading-action') ? connectInput : generate);
        }
        footer.insertBefore(countSlot, generate);
        panel.dataset.nodeType = node.type;
        panel.classList.toggle('generation-parameters', !!view.countField);
        const hasImagePeers = node.type === 'ImageGenerate' && [...state.nodes.values()]
            .some(other => other !== node && other.type === node.type);
        node.el.classList.toggle('is-editing-image', hasImagePeers);
        panel.classList.toggle('has-image-peers', hasImagePeers);
        if (node.type === 'ImageMerge' || node.type === 'TextChat') feedback.setAttribute('role', 'status');
        else feedback.removeAttribute('role');
        panel.hidden = false;
        panel.setAttribute('aria-hidden', 'false'); panel.inert = false;
        panel.dataset.nodeId = node.id;
        panel.setAttribute('aria-label', `${node.el.dataset.nodeTitle || node.customTitle || nodeLabels[node.type]} · ${isDocked() ? '节点参数' : '节点参数浮层'}`);
        if (group) { const view = views.get(node); if (view.group !== group || view.settingsPopup && !view.settingsPopup.matches(':popover-open')) setGroup(node, group); }
        refreshNode(node.id);
        position();
        surfaces?.bringToFront?.(panel);
        if (wasHidden && !view.settingsPopup?.matches(':popover-open')) entrance.play();
    }
    function selectOnly(node) {
        if (!state.selectedNodes.has(node.id) || state.selectedNodes.size !== 1) selectionApi.setSelection([node.id]);
    }
    function select(node, group) {
        selectOnly(node);
        open(node, group);
    }
    function openNodeSettings(nodeId, action) {
        const node = state.nodes.get(nodeId);
        if (!views.has(node)) return false;
        select(node);
        let target;
        if (node.type === 'ECommerceImageSet') {
            if (action === 'plan' || action === 'fill') {
                target = footer.querySelector(`[data-commerce-action="${action}"]`);
            } else if (action === 'confirm') {
                target = footer.querySelector('[data-commerce-action="fill"]:enabled:not([hidden])');
            } else if (action === 'configure') {
                const models = node.parameterRoot.querySelector('details.node-model-settings');
                if (models) {
                    models.closest('.commerce-image-set-configuration').open = true;
                    models.open = true;
                }
                target = models?.querySelector('summary');
            }
        }
        if (target && !target.disabled && target.checkVisibility()) target.focus();
        else panel.focus({ preventScroll: true });
        return true;
    }
    function cancelDeferredRetouchDock() {
        if (!deferredRetouchDock) return;
        windowRef.clearTimeout(deferredRetouchDock.timer);
        deferredRetouchDock = null;
    }
    function openDeferredRetouchDock(node) {
        if (deferredRetouchDock?.node !== node) return;
        cancelDeferredRetouchDock();
        if (state.dragging || state.marquee || state.nodes.get(node.id) !== node || !node.el.isConnected
            || state.selectedNodes.size !== 1 || !state.selectedNodes.has(node.id) || surfaces?.topModal?.()) return;
        open(node);
    }
    function deferRetouchDock(node) {
        cancelDeferredRetouchDock();
        // Let the next pointer click hit the same image before the new dock covers it.
        const timer = windowRef.setTimeout(() => openDeferredRetouchDock(node), 650);
        deferredRetouchDock = { node, timer };
        selectOnly(node);
    }
    let selectionFrame = null;
    let selectionAllowsOpen = true;
    function cancelSelectionFrame() {
        if (selectionFrame !== null) windowRef.cancelAnimationFrame(selectionFrame);
        selectionFrame = null;
    }
    function openOnPress(node, dragging) {
        // Coalesce with selection and skip a drag that already moved before paint.
        cancelSelectionFrame();
        const frame = windowRef.requestAnimationFrame(() => {
            selectionFrame = null;
            if (state.dragging !== dragging || dragging.hasMoved || state.nodes.get(node.id) !== node
                || !node.el.isConnected || current === node) return;
            selectOnly(node);
            open(node, undefined, { preview: true });
            dragging.onDragStart = () => {
                if (current === node) close({ remember: false });
            };
        });
        selectionFrame = frame;
        // Moving the card to the front can suppress the browser's click. A fast
        // release still commits the tap even when it precedes the first frame.
        const onTap = dragging.onTap;
        dragging.onTap = () => {
            onTap?.();
            if (selectionFrame === frame) select(node);
            else if (current === node) panelManager?.beforeOpen?.('parameters');
        };
    }
    function selectionChanged() {
        // Capture the selection's intent before coalescing: a marquee may
        // already have ended by the time this frame runs.
        selectionAllowsOpen = !state.marquee;
        if (selectionFrame !== null) return;
        selectionFrame = windowRef.requestAnimationFrame(() => {
            selectionFrame = null;
            // Pointer down establishes the drag after updating selection.
            // Completed movement cancels this pending automatic opening below.
            if (state.dragging) { selectionChanged(); return; }
            // Right-click may select a node to target its menu. Opening the
            // parameter panel in that frame would dismiss the menu.
            const contextMenu = documentRef.getElementById('context-menu');
            const contextMenuOpen = contextMenu && !contextMenu.classList.contains('hidden');
            refreshSelection({ allowOpen: selectionAllowsOpen && !state.marquee && !contextMenuOpen });
        });
    }
    documentRef.addEventListener('cainflow:node-drag-ended', () => {
        cancelDeferredRetouchDock();
        cancelSelectionFrame();
        refreshSelection({ allowOpen: false });
    });
    function refreshSelection({ allowOpen = true } = {}) {
        sweep();
        const ids = Array.from(state.selectedNodes);
        const node = ids.length === 1 ? state.nodes.get(ids[0]) : null;
        if (deferredRetouchDock) {
            if (allowOpen && deferredRetouchDock.node === node) return;
            cancelDeferredRetouchDock();
        }
        if (!node || !views.has(node)) { close({ remember: false }); closed = null; return; }
        if (!allowOpen) {
            if (current !== node) close({ remember: false });
            return;
        }
        if (current === node && !panel.hidden) {
            refreshNode(node.id);
            return;
        }
        if (closed !== node) open(node);
    }
    function installUniversalInput(node) {
        const inputSection = node.el.querySelector('.node-inputs-section');
        if (inputSection) {
            let universal = inputSection.querySelector('.universal-input');
            for (const port of inputSection.querySelectorAll('.node-port[data-direction="input"]')) {
                if (port === universal || hasDedicatedInputPort(node, port.dataset.port)) continue;
                port.hidden = true;
                port.classList.add('image-first-canonical-input');
            }
            if (!universal) {
                universal = documentRef.createElement('div');
                universal.className = 'node-port input universal-input';
                universal.dataset.nodeId = node.id; universal.dataset.port = 'auto';
                universal.dataset.type = 'any'; universal.dataset.direction = 'input';
                universal.innerHTML = '<div class="port-dot type-any"></div><span class="port-label">输入</span>';
                if (node.type === 'ImageGenerate') {
                    universal.title = '输入文字作为提示词，接入图片作为参考图。多张参考图依次添加，保留已连的图片。';
                    universal.setAttribute('aria-description', universal.title);
                }
                inputSection.prepend(universal);
            }
            bindPorts(inputSection);
        }
    }
    function registerView(node, view, observed) {
        const { form } = view;
        if (node.type !== 'ImageImport') {
            const indicator = documentRef.createElement('button');
            indicator.type = 'button';
            indicator.className = 'node-card-run-status';
            indicator.hidden = true;
            indicator.dataset.nodeReadAction = '';
            indicator.title = '查看本轮运行详情';
            indicator.setAttribute('aria-controls', panel.id);
            indicator.addEventListener('mousedown', event => {
                if (!state.batchConnectionMode?.sourceNodeId) event.stopPropagation();
            });
            indicator.addEventListener('click', event => {
                event.stopPropagation();
                if (state.nodes.get(node.id) !== node || indicator.hidden) return;
                select(node);
                if (view.batch?.focusDetails()) return;
                const target = panel.querySelector('[data-image-run-action="details"]:enabled:not([hidden]), [data-retouch-action="error"]:enabled:not([hidden]), [data-commerce-action="error-detail"]:enabled:not([hidden])')
                    || (indicator.dataset.status === 'partial' ? footer.querySelector('[data-commerce-action="fill"]:enabled:not([hidden])') : null);
                if (target?.checkVisibility()) {
                    target.focus();
                } else panel.focus({ preventScroll: true });
            });
            view.runIndicator = indicator;
            node.el.append(indicator);
        }
        if (windowRef.ResizeObserver) {
            view.resizeObserver = new windowRef.ResizeObserver(() => {
                if (current === node) schedulePosition();
            });
            view.resizeObserver.observe(node.el);
            view.resizeObserver.observe(form);
            if (view.settingsPopup) view.resizeObserver.observe(view.settingsPopup);
            if (view.batch) view.resizeObserver.observe(view.batch.element);
        }
        form.dataset.nodeType = node.type;
        node.parameterRoot = form;
        setNodeMovableControlRoots(node, view.countField, view.footerTools, view.batch?.element);
        node.el.classList.add('image-first-card');
        node.el.dataset.imageFirst = 'true';
        if (node.type === 'ImageGenerate' || node.type === 'VideoGenerate' || node.type === 'ImagePreview') {
            const cardName = documentRef.createElement('span');
            cardName.className = 'image-first-card-name';
            cardName.id = `${node.id}-card-name`;
            node.el.append(cardName);
            node.el.setAttribute('role', 'group');
            node.el.setAttribute('aria-labelledby', cardName.id);
            view.cardName = cardName;
        }
        if (node.type === 'ImageImport') {
            node.el.tabIndex = 0;
            node.el.setAttribute('role', 'group');
            node.el.setAttribute('aria-controls', panel.id);
            node.el.setAttribute('aria-keyshortcuts', 'Enter Space');
            node.el.addEventListener('keydown', event => {
                if (event.target !== node.el || event.isComposing || !['Enter', ' '].includes(event.key)
                    || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
                event.preventDefault();
                event.stopPropagation();
                select(node);
                focusImportParameters(node);
            });
        }
        // Track native textarea resizing locally. A :has() selector on [style]
        // makes even unrelated canvas position changes costly on large workflows.
        const prompt = form.querySelector('.image-generate-prompt');
        const syncPromptHeight = () => prompt.closest('.image-node-prompt-field').classList.toggle('has-fixed-height', !!prompt.style.height);
        const observer = new MutationObserver(records => {
            if (state.nodes.get(node.id) !== node) return;
            let presentationChanged = false, geometryChanged = false;
            for (const record of records) {
                if (record.target === prompt) {
                    syncPromptHeight();
                    geometryChanged = true;
                } else if (record.target === node.el && record.type === 'attributes') {
                    if (record.oldValue === node.el.getAttribute(record.attributeName)) continue;
                    if (record.attributeName === 'class' && presentationClasses(record.oldValue) === presentationClasses(node.el.className)) {
                        geometryChanged = true;
                        continue;
                    }
                    // Canvas geometry does not change the graph or settings.
                    // Only the current editor needs to follow its anchor.
                    if (record.attributeName === 'style') geometryChanged = true;
                    else presentationChanged = true;
                } else presentationChanged = true;
            }
            if (presentationChanged) refreshNode(node.id);
            else if (geometryChanged && current === node) schedulePosition();
        });
        for (const element of observed.filter(Boolean)) observer.observe(element, {
            attributes: true, childList: true, subtree: true,
            ...(node.type === 'ImageCompare' ? { attributeFilter: ['src', 'data-compare-state', 'data-compare-message'] } : {})
        });
        if (view.balanceStatus) observer.observe(view.balanceStatus, { childList: true, characterData: true, subtree: true });
        if (prompt) {
            syncPromptHeight();
            observer.observe(prompt, { attributeFilter: ['style'] });
        }
        observer.observe(node.el, { attributes: true, attributeOldValue: true, attributeFilter: ['style','class','data-node-title'] });
        view.observer = observer;
        views.set(node, view); store.append(form);
        node.onImageFirstSelect = group => {
            // The click following a press must not rebuild or reposition the same editor.
            if (!group && current === node && !panel.hidden) {
                selectOnly(node);
                surfaces?.bringToFront?.(panel);
            } else select(node, group);
        };
        form.addEventListener('mousedown', event => event.stopPropagation());
        const updateFromForm = event => {
            // The commerce editor handles these fields together with its draft and results.
            if (view.commerce && event.target.matches('[data-commerce-art-direction], [data-commerce-shot-field]')) return;
            refreshNode(node.id);
            onSettingsChanged(node.id);
        };
        form.addEventListener('input', updateFromForm);
        form.addEventListener('change', updateFromForm);
        form.addEventListener('toggle', event => {
            if (current !== node) return;
            layout.formToggled(event.target);
        }, true);
        form.addEventListener('pointerup', () => { if (current === node) schedulePosition(); });
        let resizePress = false;
        node.el.addEventListener('mousedown', event => {
            resizePress = !!event.target.closest('.node-resize-handle');
        }, true);
        const retouchPreview = node.type === 'ProductRetouch' ? node.el.querySelector('.product-retouch-card-preview') : null;
        const isRetouchPreviewPointer = event => retouchPreview?.contains(event.target) && event.detail > 0 && event.button === 0
            && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey;
        node.el.addEventListener('mousedown', event => {
            // Node bindings start a gesture only for draggable card surfaces, not controls.
            const dragging = state.dragging;
            if (event.button !== 0 || event.detail !== 1 || event.shiftKey || event.altKey
                || event.ctrlKey || event.metaKey || dragging?.nodes.length !== 1 || dragging.nodes[0] !== node.id
                || event.target.closest('.color-reset-preview.is-picking,.image-compare-divider')) return;
            if (current === node && !panel.hidden) {
                // Only a tap on an already open video toggles playback. A drag never does.
                if (event.target === view.player) dragging.onTap = view.togglePlay;
                return;
            }
            if (isRetouchPreviewPointer(event) && event.clientX >= layout.dockLeft(node.type)) return;
            openOnPress(node, dragging);
        });
        if (retouchPreview) node.el.addEventListener('dblclick', event => {
            if (isRetouchPreviewPointer(event)) openDeferredRetouchDock(node);
        }, true);
        node.el.addEventListener('click', event => {
            if (event.target.closest('.node-resize-handle') || (resizePress && event.detail > 0)) return;
            if (event.target.closest('.color-reset-preview.is-picking,.image-compare-divider')) return;
            if (node.type === 'TextChat' && (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey
                || event.target.closest('.chat-response-area a[href]'))) return;
            // Keep the displayed original even when the node has a different cached output.
            if (event.detail === 2 && !state.justDragged && !node.imageFirstMediaDragged) {
                const surface = event.target.closest('.original-file-preview, .camera-control-node-preview, .commerce-image-set-card');
                const image = surface?.querySelector('img:not([hidden])');
                if (image?.naturalWidth && image.currentSrc) {
                    event.stopPropagation();
                    void openResultPreview([image.currentSrc], 0, () => {
                        if (node.el.isConnected) node.el.focus({ preventScroll: true });
                    }, node);
                    return;
                }
            }
            if (isRetouchPreviewPointer(event)) {
                if (deferredRetouchDock?.node === node && event.detail > 1) return;
                if (event.detail === 1 && (current !== node || panel.hidden)) {
                    const boundary = layout.dockLeft(node.type);
                    if (event.clientX >= boundary) { deferRetouchDock(node); return; }
                }
            }
            if (event.target === view.player && event.detail === 0) select(node);
            else if (!event.target.closest('button,input,textarea,select,video,.node-port,.node-select')) {
                if (event.detail === 0) select(node);
                else node.onImageFirstSelect();
            }
        });
        if (!Array.isArray(node.el._cleanupFns)) node.el._cleanupFns = [];
        node.el._cleanupFns.push(() => remove(node));
        refreshNode(node.id);
        fitNode(node.id, { allowShrink: true, preserveCurrentWidth: true, reason: 'element-resize', save: false });
        selectionChanged();
    }
    function installMedia(node) {
        const body = node.el.querySelector('.node-body');
        if (!body) return;
        const form = documentRef.createElement('div');
        form.className = 'node-body image-first-parameter-content'; form.dataset.nodeId = node.id;
        const sections = [], observed = [];
        let summary = null, model = null, inputs = null, references = null, urlFields = null, cameraOpen = null, cameraPrompt = null, selectFile = null, uploadCopy = null, originalFileActions = null;
        let promptDisclosure = null;
        if (node.type !== 'ImageMerge' && node.type !== 'ImagePreview') {
            summary = documentRef.createElement('div'); summary.className = 'image-first-summary';
            model = documentRef.createElement('span'); summary.append(model);
        }
        node.el.classList.add('image-first-media');
        if (node.type === 'ImageImport') {
            const mode = body.querySelector('.image-import-mode-shell');
            const modeInput = body.querySelector(`[id="${node.id}-import-mode"]`);
            if (mode) form.append(mode);
            if (modeInput) form.append(modeInput);
            selectFile = body.querySelector(`[id="${node.id}-select-btn"]`);
            const resolution = body.querySelector(`[id="${node.id}-res"]`);
            const source = documentRef.createElement('div');
            source.className = 'image-import-source-settings';
            if (selectFile) source.append(selectFile);
            originalFileActions = body.querySelector('.original-file-actions');
            if (originalFileActions) source.append(originalFileActions);
            body.querySelector('[data-file-import-preview]')?.addEventListener('click', () => select(node));
            uploadCopy = body.querySelector('[data-image-import-copy]');
            if (uploadCopy) source.append(uploadCopy);
            const urlSection = body.querySelector(`[id="${node.id}-url-section"]`);
            urlFields = documentRef.createElement('div'); urlFields.className = 'image-import-url-fields';
            urlFields.dataset.imageImportMode = 'url';
            for (const element of Array.from(urlSection?.children || [])) {
                if (!element.classList.contains('file-drop-zone')) urlFields.append(element);
            }
            source.append(urlFields);
            if (resolution) source.append(resolution);
            form.append(source);
            observed.push(body.querySelector(`[id="${node.id}-upload-section"]`), urlSection);
        } else {
            if (node.type === 'ImagePreview') {
                const tools = body.querySelector('.image-preview-tools');
                if (tools) form.append(tools);
            }
            if (node.type === 'CameraControl') {
                cameraOpen = body.querySelector(`[id="${node.id}-camera-open"]`);
                body.querySelector('.camera-control-note')?.remove();
                cameraPrompt = documentRef.createElement('output'); cameraPrompt.className = 'image-camera-prompt-summary';
                cameraPrompt.setAttribute('aria-label', '相机提示词（只读）'); cameraPrompt.tabIndex = 0;
                promptDisclosure = documentRef.createElement('details'); promptDisclosure.className = 'image-camera-prompt-details';
                const promptSummary = documentRef.createElement('summary'); promptSummary.textContent = '相机提示词（只读）';
                promptDisclosure.append(promptSummary, cameraPrompt);
            }
            installUniversalInput(node);
            inputs = createImageInputDetail({ state, node, documentRef, updateInputConnection, swapInputConnections, moveMergeInputConnection,
                openReferencePreview, onChange: () => refreshNode(node.id) });
            inputs.element.dataset.parameterGroup = 'input'; sections.push(inputs.element); form.append(inputs.element);
            if (summary && node.type !== 'CameraControl') {
                references = documentRef.createElement('button'); references.type = 'button';
                references.addEventListener('click', () => select(node, 'input')); summary.append(references);
            }
            const suffix = { ImageCompare: 'compare', ImageMerge: 'merge-preview', ImageSave: 'save-preview', CameraControl: 'camera-preview' }[node.type] || 'preview';
            observed.push(body.querySelector(`[id="${node.id}-${suffix}"]`));
        }
        if (summary) {
            if (['ImageImport', 'ImageSave', 'CameraControl'].includes(node.type)) form.append(summary);
            else body.append(summary);
        }
        if (promptDisclosure) form.append(promptDisclosure);
        if (node.type === 'ImageSave') {
            const tools = body.querySelector('.image-save-preview-tools');
            if (tools) form.append(tools);
            const settings = documentRef.createElement('section');
            settings.className = 'node-parameter-section image-save-settings';
            const heading = documentRef.createElement('h3');
            heading.className = 'node-parameter-heading'; heading.id = `${node.id}-save-settings-heading`; heading.textContent = '保存设置';
            settings.setAttribute('aria-labelledby', heading.id);
            settings.append(heading);
            const warning = body.querySelector(`[id="${node.id}-path-warning"]`);
            const filename = body.querySelector(`[id="${node.id}-filename"]`)?.closest('.node-field');
            if (filename) settings.append(filename);
            if (warning) settings.append(warning);
            form.append(settings);
            const actions = body.querySelector('.save-btn-group');
            if (actions) form.append(actions);
        }
        if (inputs?.swapButton) form.append(inputs.swapButton);
        registerView(node, { form, fragment: documentRef.createDocumentFragment(), sections, model, references, inputs, footerTools: inputs?.swapButton, urlFields, cameraOpen, cameraPrompt, selectFile, uploadCopy, originalFileActions,
            group: node.type !== 'ImageImport' ? 'input' : null }, observed);
    }
    function installProcessing(node) {
        const body = node.el.querySelector('.node-body');
        const controls = body?.querySelector(node.type === 'ImageResize' ? '.image-resize-panel' : '.color-reset-panel');
        if (!body || !controls) return;
        const form = documentRef.createElement('div');
        form.className = 'node-body image-first-parameter-content'; form.dataset.nodeId = node.id;
        // Move the original controls as one unit. The preview, its dedicated
        // gesture target and output metadata retain their original DOM identity.
        const surfaces = node.type === 'ImageResize'
            ? Array.from(controls.querySelectorAll(':scope > .image-resize-preview-frame, :scope > .image-resize-meta'))
            : Array.from(controls.querySelectorAll(':scope > .color-reset-preview, :scope > .image-resolution-badge'));
        body.append(...surfaces);
        const balanceStatus = controls.querySelector('.color-reset-white-balance-status');
        const resetToolbar = controls.querySelector('.color-reset-toolbar');
        if (resetToolbar) resetToolbar.classList.add('parameter-leading-action');
        controls.dataset.parameterGroup = 'settings';
        form.append(controls);
        installUniversalInput(node);
        const inputs = createImageInputDetail({ state, node, documentRef, updateInputConnection, onChange: () => refreshNode(node.id) });
        inputs.element.dataset.parameterGroup = 'input'; inputs.element.hidden = true;
        form.append(inputs.element);
        const bar = documentRef.createElement('div'); bar.className = 'image-parameter-setting-bar';
        let inputToggle;
        const groups = node.type === 'ImageResize' ? [['input', '输入']] : [['settings', '颜色设置'], ['input', '输入']];
        for (const [name, label] of groups) {
            const button = documentRef.createElement('button'); button.type = 'button'; button.textContent = label;
            button.dataset.nodeReadAction = 'true'; button.dataset.parameterGroupToggle = name; button.setAttribute('aria-expanded', String(name === 'settings'));
            if (node.type === 'ImageResize') {
                inputToggle = button;
                button.className = 'parameter-leading-action save-btn-secondary';
                button.addEventListener('click', () => setGroup(node, views.get(node).group === 'input' ? 'settings' : 'input'));
            } else {
                button.addEventListener('click', () => setGroup(node, name));
                bar.append(button);
            }
        }
        if (inputToggle) form.append(inputToggle);
        else form.prepend(bar);
        if (resetToolbar) form.append(resetToolbar);
        let model, references;
        if (node.type === 'ColorReset') {
            const summary = documentRef.createElement('div'); summary.className = 'image-first-summary';
            model = documentRef.createElement('span'); references = documentRef.createElement('button');
            references.type = 'button'; references.addEventListener('click', () => select(node, 'input'));
            summary.append(model, references); body.append(summary);
        }
        node.el.classList.add('image-first-media', 'image-first-processing');
        registerView(node, { form, fragment: documentRef.createDocumentFragment(), sections: [controls, inputs.element],
            model, references, inputs, inputToggle, resetToolbar, balanceStatus, footerTools: inputToggle || resetToolbar, group: 'settings' }, surfaces);
    }
    function installCommerce(node) {
        const form = documentRef.createElement('div');
        form.className = 'node-body image-first-parameter-content';
        form.dataset.nodeId = node.id;
        installUniversalInput(node);
        const inputs = createImageInputDetail({ state, node, documentRef, updateInputConnection, onChange: () => refreshNode(node.id) });
        const references = documentRef.createElement('section');
        references.className = 'commerce-image-set-references';
        const referenceTitle = documentRef.createElement('h3');
        referenceTitle.className = 'node-parameter-heading';
        referenceTitle.textContent = '商品参考图';
        references.append(referenceTitle);
        const overview = node.el.querySelector('.image-reference-overview');
        if (overview) {
            overview.querySelector('.node-section-label')?.remove();
            references.append(overview);
        }
        const referenceDetails = documentRef.createElement('details');
        referenceDetails.className = 'commerce-image-set-reference-details';
        const referenceSummary = documentRef.createElement('summary');
        referenceSummary.textContent = '连接明细';
        referenceDetails.append(referenceSummary, inputs.element);
        references.append(referenceDetails);
        const commerce = createCommerceImageSetView({
            onDisclosureChange: savePresentation,
            node, state, documentRef, openResultPreview: (images, index, onClose) => openResultPreview(images, index, onClose, node),
            openShotError, bindReferencePrompt, readReferenceAsset, readCommerceAsset, referenceImageCatalog, pickCommerceStyleReference,
            openModelSettings, focusReferenceSource, productReferences: references,
            connectReference: () => node.el.querySelector('.universal-input')?.click(),
            showReferenceDetails: () => {
                referenceDetails.closest('.commerce-image-set-configuration').open = true;
                referenceDetails.open = true;
                referenceSummary.focus({ preventScroll: true });
                referenceSummary.scrollIntoView({ block: 'nearest' });
            },
            run: (commerceAction, commerceShotId, { commerceCandidateKey, commerceCandidateCount, commerceDetailDirection } = {}) =>
                runCurrentNode(node.id, { commerceAction, commerceShotId, commerceCandidateKey, commerceCandidateCount, commerceDetailDirection }),
            cancel: commerceShotId => cancelCommerceImageSet(node.id, commerceShotId),
            removeScene: shotId => removeCommerceScene(node.id, shotId),
            onChange: change => onSettingsChanged(node.id, change)
        });
        (node.el._cleanupFns ||= []).push(commerce.destroy);
        form.append(commerce.element, commerce.actions);
        registerView(node, { form, fragment: documentRef.createDocumentFragment(), sections: [], inputs, commerce, referenceDetails,
            footerTools: commerce.actions }, []);
    }
    function installVisualStyle(node) {
        const form = documentRef.createElement('div');
        form.className = 'node-body image-first-parameter-content';
        form.dataset.nodeId = node.id;
        form.append(node.el.querySelector('.visual-style-settings'));
        node.el.classList.add('image-first-media');
        registerView(node, { form, fragment: documentRef.createDocumentFragment(), sections: [] }, []);
    }
    function installTextChat(node) {
        const body = node.el.querySelector('.node-body');
        const result = body.querySelector('.node-chat-result-section');
        const form = documentRef.createElement('div');
        form.className = 'node-body image-first-parameter-content';
        form.dataset.nodeId = node.id;
        // Keep the original inputs, listeners and IDs when parking the form.
        form.append(...Array.from(body.children).filter(element => element !== result));
        const runFeedback = documentRef.createElement('div');
        runFeedback.className = 'image-parameter-run-feedback';
        runFeedback.append(node.el.querySelector('.node-failure-summary'));
        form.append(runFeedback);
        const answer = form.querySelector('.node-chat-answer-section');
        const model = form.querySelector('.node-model-settings');
        model.classList.replace('node-model-settings--leading', 'node-model-settings--popover');
        model.dataset.parameterGroup = 'model';
        answer.dataset.parameterGroup = 'answer';
        const answerState = documentRef.createElement('span');
        answerState.className = 'node-chat-answer-state';
        answer.querySelector('.node-parameter-heading').after(answerState);
        const sections = [model, answer];
        const { settingsPopup, groupButtons } = createSettingsPopup(node, form, sections, [
            ['model', '模型与供应商'], ['answer', '回答设置']
        ]);
        const footerTools = documentRef.createElement('div');
        footerTools.className = 'image-parameter-footer-tools node-chat-footer-tools';
        footerTools.append(...groupButtons.values());
        form.append(footerTools);
        const parametersButton = documentRef.createElement('button');
        parametersButton.type = 'button';
        parametersButton.className = 'node-chat-parameter-button';
        parametersButton.dataset.nodeReadAction = '';
        parametersButton.title = '打开节点参数';
        parametersButton.setAttribute('aria-label', '打开智能对话参数');
        parametersButton.setAttribute('aria-controls', panel.id);
        const chatEmptyTitle = documentRef.createElement('span');
        chatEmptyTitle.className = 'image-first-empty-title';
        const parametersLabel = documentRef.createElement('span');
        parametersLabel.className = 'node-chat-parameter-label';
        parametersLabel.textContent = '参数';
        parametersButton.append(chatEmptyTitle, parametersLabel);
        result.querySelector('.node-chat-response-actions').prepend(parametersButton);
        parametersButton.addEventListener('click', () => {
            select(node);
            returnFocusElement = parametersButton;
            const prompt = documentRef.getElementById(`${node.id}-prompt`);
            (prompt.disabled ? panel : prompt).focus({ preventScroll: true });
        });
        const chat = {
            question: form.querySelector('textarea[id$="-prompt"]'),
            questionSource: form.querySelector('.node-chat-question-source'),
            answerState,
            search: form.querySelector('input[id$="-search"]'),
            reuse: form.querySelector('input[id$="-fixed"]'),
            systemPrompt: form.querySelector('textarea[id$="-sysprompt"]')
        };
        registerView(node, { form, fragment: documentRef.createDocumentFragment(), sections, settingsPopup,
            groupButtons, footerTools, chatEmptyTitle, chat }, []);
    }
    function installProductRetouch(node) {
        const form = documentRef.createElement('div');
        form.className = 'node-body image-first-parameter-content';
        form.dataset.nodeId = node.id;
        installUniversalInput(node);
        const inputs = createImageInputDetail({ state, node, documentRef, updateInputConnection, openReferencePreview,
            onChange: () => refreshNode(node.id) });
        const retouch = createProductRetouchView({ node, state, documentRef, inputDetails: inputs.element,
            run: runCurrentNode, waitForNodeRun, uploadReference: uploadRetouchReference, readAsset: readCommerceAsset,
            openReferencePreview, openModelSettings, openNodeFailureLog, onNativeClipboardWrite });
        form.append(retouch.element, retouch.actions);
        registerView(node, { form, fragment: documentRef.createDocumentFragment(), sections: [], inputs, retouch,
            footerTools: retouch.actions }, []);
    }
    documentRef.addEventListener('cainflow:commerce-image-set-updated', event => {
        const nodeId = event.detail?.nodeId || event.target?.id;
        if (nodeId) refreshNode(nodeId);
    });
    function install(nodeId) {
        sweep();
        const node = state.nodes.get(nodeId);
        if (node?.type === 'TextChat' && !views.has(node)) { installTextChat(node); return; }
        if (!isImageFirstCardNode(node) || views.has(node)) return;
        if (node.type === 'ECommerceImageSet') { installCommerce(node); return; }
        if (node.type === 'ProductRetouch') { installProductRetouch(node); return; }
        if (node.type === 'VisualStyle') { installVisualStyle(node); return; }
        if (node.type === 'ImageImport' || node.type === 'ImagePreview' || node.type === 'ImageCompare' || node.type === 'ImageMerge' || node.type === 'ImageSave' || node.type === 'CameraControl') { installMedia(node); return; }
        if (node.type === 'ImageResize' || node.type === 'ColorReset') { installProcessing(node); return; }
        const video = node.type === 'VideoGenerate';
        if (!video && node.type !== 'ImageGenerate') return;
        const body = node.el.querySelector('.node-body');
        const result = video ? documentRef.createElement('div') : body?.querySelector(`#${nodeId}-image-results`);
        // Keep the protocol root and its live prompt bindings intact when moving controls.
        const form = video ? body?.querySelector('.node-video-parameters') : documentRef.createElement('div');
        if (!body || !result || !form) return;
        form.classList.add('node-body', 'image-first-parameter-content');
        form.dataset.nodeId = node.id;
        for (const element of Array.from(body.children)) {
            if (element === form || element === result || element.id === `${nodeId}-error` || element.classList.contains('image-node-run-actions')) continue;
            form.append(element);
        }
        if (!video) installUniversalInput(node);
        const sections = [];
        function group(element, name) {
            if (!element) return;
            element.dataset.parameterGroup = name; element.hidden = true; sections.push(element);
        }
        const referenceOverview = form.querySelector('.image-reference-overview');
        if (referenceOverview) {
            referenceOverview.querySelector('.node-section-label')?.remove();
            if (!video) form.querySelector('.image-node-prompt-field')?.after(referenceOverview);
        }
        group(form.querySelector(':scope > .node-model-settings'), 'model');
        const countField = form.querySelector(`[id="${nodeId}-generation-count"]`)?.closest('.node-field');
        if (countField) {
            form.append(countField); countField.hidden = true;
            countField.classList.add('image-parameter-count-control');
            // Parking this field hides presentation, not the generation capability.
            countField.dataset.parameterGroup = 'count';
            const label = countField.querySelector('label');
            if (label) label.textContent = '次数';
        }
        group(form.querySelector(video ? '.node-video-output' : ':scope > .node-parameter-grid'), 'size');
        const advanced = form.querySelector(video ? '.node-video-advanced' : '.node-advanced-parameters');
        const quality = form.querySelector(`[id="${nodeId}-quality-field"]`);
        if (quality) advanced.querySelector('.image-parameter-output-options').prepend(quality);
        group(advanced, 'advanced');
        const { settingsPopup, groupButtons } = createSettingsPopup(node, form, sections, [
            ['model', '模型与供应商'], ['size', video ? '视频输出设置' : '宽高比与分辨率'], ['more', '更多设置']
        ]);
        const promptField = form.querySelector('.image-node-prompt-field');
        const promptActions = promptField?.querySelector('.image-prompt-actions');
        promptActions?.remove();
        const moreEntry = groupButtons.get('more');
        moreEntry.className = 'image-parameter-more-entry';
        moreEntry.setAttribute('aria-label', '更多设置');
        moreEntry.textContent = '更多';
        const modelEntry = groupButtons.get('model');
        modelEntry.classList.add('image-parameter-model-entry');
        modelEntry.dataset.compactLabel = '模型';
        const modelLabel = documentRef.createElement('span');
        modelLabel.className = 'image-parameter-entry-label';
        modelLabel.textContent = modelEntry.textContent;
        modelEntry.replaceChildren(modelLabel);
        const settingsEntry = groupButtons.get('size');
        settingsEntry.className = 'image-parameter-settings-entry';
        settingsEntry.dataset.compactLabel = video ? '输出' : '尺寸';
        const settingsLabel = documentRef.createElement('span');
        settingsLabel.className = 'image-parameter-entry-label';
        settingsLabel.textContent = '尺寸';
        settingsEntry.replaceChildren(settingsLabel);
        const footerTools = documentRef.createElement('div');
        footerTools.className = 'image-parameter-footer-tools';
        footerTools.append(settingsEntry, modelEntry, moreEntry);
        form.append(footerTools);
        const placeholder = documentRef.createElement('div'); placeholder.className = 'image-first-placeholder';
        if (video) {
            result.className = 'node-video-result-field';
            const { player, togglePlay } = createVideoResultPlayer(result, surfaces);
            body.append(placeholder, result);
            const task = form.querySelector('.node-video-task-section');
            settingsPopup.append(task);
            group(task, 'more');
            const status = task.querySelector('.video-generation-status');
            const response = task.querySelector('.chat-response-area');
            form.append(status, task.querySelector('.node-video-download-field'), task.querySelector('.node-error-msg'));
            const recovery = task.querySelector('.node-video-recovery');
            const syncRecovery = () => {
                if (recovery.open && !settingsPopup.matches(':popover-open') && recovery.parentElement !== form) form.append(recovery);
                else if (!recovery.open && recovery.parentElement !== task) task.append(recovery);
            };
            syncRecovery();
            recovery.addEventListener('toggle', syncRecovery);
            settingsPopup.addEventListener('toggle', syncRecovery);
            const view = { form, fragment: documentRef.createDocumentFragment(), sections, placeholder, result, countField,
                groupButtons, settingsPopup, settingsEntry, footerTools, player, togglePlay, videoEditor: 'normal', group: null };
            const modes = task.querySelectorAll('[data-video-editor]');
            for (const button of modes) {
                button.setAttribute('aria-pressed', String(button.dataset.videoEditor === view.videoEditor));
                button.addEventListener('click', () => {
                    settingsPopup.hidePopover();
                    view.videoEditor = button.dataset.videoEditor;
                    for (const option of modes) option.setAttribute('aria-pressed', String(option === button));
                    select(node);
                    moreEntry.focus();
                });
            }
            registerView(node, view, [response, status]);
            return;
        }
        const runState = body.querySelector('.image-node-run-actions');
        const runFeedback = documentRef.createElement('div'); runFeedback.className = 'image-parameter-run-feedback';
        runFeedback.setAttribute('aria-label', '本轮生成状态');
        if (runState) runFeedback.append(runState);
        const failureSummary = node.el.querySelector('.node-failure-summary');
        if (failureSummary) runFeedback.append(failureSummary);
        const failureDetails = documentRef.createElement('button'); failureDetails.type = 'button';
        failureDetails.dataset.imageRunAction = 'details'; failureDetails.textContent = '查看详情'; failureDetails.hidden = true;
        failureDetails.addEventListener('click', event => { event.stopPropagation(); failureSummary?.click(); });
        runFeedback.append(failureDetails);
        const batch = createImageGenerationBatchView({
            node, documentRef,
            readBatchAsset: documentRef.defaultView?.__cainflowRuntime?.target === 'web' ? readReferenceAsset : null,
            retryImage: (imageRetryIndex, imageRetryBatchId) => runCurrentNode(node.id, { imageRetryIndex, imageRetryBatchId }),
            openPreview: (images, index, onClose, positions) => openResultPreview(images, index, onClose, node, positions),
            openError: openShotError,
            openRunError: () => openNodeFailureLog(node.id)
        });
        const cancel = node.el.querySelector('.node-run-cancel-btn');
        if (cancel) node.el.append(cancel);
        const fullError = body.querySelector(`[id="${nodeId}-error"]`);
        if (fullError) { fullError.tabIndex = 0; fullError.setAttribute('aria-label', '完整运行错误'); form.append(fullError); }
        body.append(placeholder, result);
        form.append(runFeedback, batch.element);
        registerView(node, { form, fragment: documentRef.createDocumentFragment(), sections, placeholder, result, countField, groupButtons, settingsPopup, settingsEntry, footerTools, batch, group: null }, [result]);
    }
    updateMode();
    for (const type of ['input', 'change']) countSlot.addEventListener(type, () => {
        if (current) { refreshNode(current.id); onSettingsChanged(current.id); }
    });
    surfaces?.registerModeless?.(panel, { close: () => close(), isOpen: () => !panel.hidden, opener: () => returnFocusElement });
    panelManager?.registerAuxiliary?.('parameters', { close: () => close({ remember: false }) });
    closeButton.addEventListener('click', () => {
        if (surfaces?.closeModeless) surfaces.closeModeless(panel); else close();
    });
    generate.addEventListener('click', () => {
        if (!current) return;
        if (generate.disabled) return;
        if (current.type === 'VisualStyle') { void current.extractVisualStyle?.(); return; }
        if (current.type === 'CameraControl') { views.get(current)?.cameraOpen?.click(); return; }
        runCurrentNode(current.id);
    });
    panel.addEventListener('mousedown', event => event.stopPropagation());
    return { install, selectionChanged, close, refreshNode, openNodeSettings,
        refreshSource: sourceId => {
            const targets = new Set(state.connections.filter(edge => edge.from.nodeId === sourceId).map(edge => edge.to.nodeId));
            targets.add(sourceId); targets.forEach(refreshNode);
        },
        refresh: () => { sweep(); for (const node of views.keys()) if (state.nodes.get(node.id) === node) refreshNode(node.id); } };
}
