import { mountProviderPicker } from '../../nodes/provider-picker.js';
import { requestAccess } from '../execution/provider-access.js';
import { mediaNeedsApproval } from './model-cutover.js';
import { imageVariantId, seedreamModels, seedreamReplacements } from '../execution/seedream.js';
import { imageSizeControlsForVariant, readImageGenerationSettings } from '../../nodes/image-generation-settings.js';
import { validateUniversalImageInputs } from '../../nodes/universal-input-policy.js';
import { getProtocolVariantDraftKey } from '../../nodes/protocol-variant-drafts.js';
/**
 * Handles model rendering, fetched model workflows, request previews, and node model dropdown refresh.
 */
import {
    getEffectiveProtocol,
    getImageResolutionOptionsForModel,
    getModelProviderIds,
    getModelsForTask,
    normalizeAutoCompleteBase,
    normalizeModelProtocol,
    normalizeModelTaskType,
    normalizeProviderEndpointUrl,
    resolveProviderUrl,
    validateModelImageSize
} from '../execution/provider-request-utils.js';
import { getImageAspectSelectState, normalizeImageSizeControls, resolveImageRequestSize } from '../execution/image-generation-size.js';
import { getOpenAiImageCapabilities } from '../execution/openai-image-capabilities.js';
import { supportsImageWebSearch, syncImageParameterControls } from '../../nodes/image-parameter-controls.js';
import {
    getModelProtocolConfig,
    getModelProtocolHelpText,
    getProtocolSelectOptions,
    isKnownModelProtocol
} from '../execution/model-protocol-registry.js';
import {
    addFetchedModelToCollection,
    createFetchedModelConfig,
    findFetchedModelConfig,
    getArkCatalogProtocol,
    getArkModelProtocol,
    getModelCompatibilityFormatLabel,
    inferModelCompatibilityFormat
} from '../execution/model-compatibility-format.js';
import { bindSettingsCardOrder, reorderItemsById, toggleOrderedId } from './settings-card-order.js';
import { bindCardToggleGestureGuard } from './card-toggle-gesture.js';
import { getModelConfigurationIssue } from '../execution/model-configuration-readiness.js';
import { isArkProviderEndpoint, resolveArkProviderUrl } from '../execution/ark-provider-url.js';

const MAX_MODEL_CATALOG_PAGES = 20;

export function planSeedreamMigration(state, model, documentRef) {
    const modelId = seedreamReplacements.get(model.modelId);
    const target = { ...model, modelId, protocol: 'seedream', taskType: 'image' };
    const nextState = { ...state, models: state.models.map(item => item.id === model.id ? target : item) };
    const nodes = [];
    for (const node of state.nodes.values()) {
        if (node.type !== 'ImageGenerate') continue;
        const settings = readImageGenerationSettings(node, documentRef);
        if (settings.apiConfigId !== model.id) continue;
        const error = validateUniversalImageInputs({ state: nextState, node: { ...node, apiConfigId: model.id } });
        if (error) throw new Error(`${node.id}：${error}`);
        if (state.connections.some(edge => edge.to.nodeId === node.id && edge.to.port === 'mask')) {
            throw new Error(`${node.id}：请先移除替代版本不支持的蒙版连线。`);
        }
        const size = /^(\d+)x(\d+)$/.exec(settings.resolution);
        const controls = size ? { resolution: 'custom', customWidth: size[1], customHeight: size[2] }
            : { resolution: settings.resolution === 'auto' ? '' : settings.resolution,
                customWidth: settings.customWidth, customHeight: settings.customHeight };
        try { resolveImageRequestSize({ protocol: 'seedream', modelId, ...controls }); }
        catch (cause) { throw new Error(`${node.id}：${cause.message}`); }
        nodes.push({ node, controls, parameters: settings.protocolParams });
    }
    return { target, nodes };
}

export function createModelSettings({ ctx, store, dialogs, providerSettings, getDeps }) {
    const {
        state,
        modelsList,
        documentRef,
        windowRef,
        showToast,
        saveState,
        connectionProjection,
        fitNodeToContent,
        fetchImpl
    } = ctx;

    const {
        modelFetchDialogState,
        constants
    } = store;

    function createAbortErrorMessage(error, timeoutMessage) {
        if (error?.name === 'AbortError') return timeoutMessage;
        return error?.message || String(error);
    }

    async function fetchWithTimeout(url, options = {}, timeoutSeconds = 30, timeoutMessage = '请求超时') {
        const Controller = windowRef.AbortController || globalThis.AbortController;
        if (!Controller) {
            return Promise.race([
                fetchImpl(url, options),
                new Promise((_, reject) => {
                    windowRef.setTimeout(() => reject(new Error(timeoutMessage)), timeoutSeconds * 1000);
                })
            ]);
        }

        const controller = new Controller();
        const timeoutId = windowRef.setTimeout(() => controller.abort(), timeoutSeconds * 1000);
        try {
            return await fetchImpl(url, {
                ...options,
                signal: controller.signal
            });
        } catch (error) {
            throw new Error(createAbortErrorMessage(error, timeoutMessage));
        } finally {
            windowRef.clearTimeout(timeoutId);
        }
    }

    async function readResponseTextWithTimeout(response, timeoutSeconds = 30, timeoutMessage = '读取响应超时') {
        let timeoutId = null;
        try {
            return await Promise.race([
                response.text(),
                new Promise((_, reject) => {
                    timeoutId = windowRef.setTimeout(() => reject(new Error(timeoutMessage)), timeoutSeconds * 1000);
                })
            ]);
        } finally {
            if (timeoutId !== null) windowRef.clearTimeout(timeoutId);
        }
    }

    function getProviderModelListUrl(provider, protocol) {
        if (protocol === 'new-api-pricing') return shouldFetchVectorEnginePricing(provider, 'openai')
            ? getNewApiPricingUrl(provider, 'openai') : '';
        if (isArkProviderEndpoint(provider?.endpoint)) {
            return resolveArkProviderUrl({ ...provider, autoComplete: true }, '/models');
        }
        const endpoint = normalizeProviderEndpointUrl(provider?.endpoint);
        if (!endpoint) return '';
        let url;
        try {
            url = new URL(endpoint);
        } catch {
            return '';
        }
        if (!['http:', 'https:'].includes(url.protocol)) return '';
        const path = url.pathname.replace(/\/+$/, '');
        const googlePath = /\/v\d+(?:beta\d*)?\/models\/[^/]+$|\/v\d+beta\d*(?:\/models)?$/i;
        const openAiCompatPath = /\/v\d+beta\d*\/openai(?:\/models|\/chat\/completions|\/responses)?$/i;
        url.hash = '';
        url.searchParams.delete('key');
        if (protocol === 'google') {
            const basePath = path.replace(openAiCompatPath, '').replace(/\/models$/i, '');
            const base = normalizeAutoCompleteBase(`${url.origin}${basePath}`, 'google');
            url.pathname = `${new URL(base).pathname.replace(/\/$/, '')}/v1beta/models`;
            if (provider?.modelAccess === undefined && provider?.apikey) url.searchParams.set('key', provider.apikey);
            return url.href;
        }
        if (protocol === 'ttapi' || protocol === 'ttapi-openai') return '';
        const basePath = path.replace(googlePath, '');
        if (/\/models$/i.test(basePath)) url.pathname = basePath;
        else if (openAiCompatPath.test(basePath)) {
            url.pathname = `${basePath.replace(/\/(?:chat\/completions|responses)$/i, '')}/models`;
        }
        else url.pathname = `${new URL(normalizeAutoCompleteBase(`${url.origin}${basePath}`, 'openai')).pathname}/models`;
        return url.href;
    }

    function shouldFetchVectorEnginePricing(provider, protocol) {
        const fingerprint = `${provider?.endpoint || ''} ${provider?.name || ''}`.toLowerCase();
        return providerSettings.isVectorEngineEndpoint(provider?.endpoint) || fingerprint.includes('vectorengine');
    }

    function getOpenAiProviderBaseUrl(provider, protocol) {
        const endpoint = String(provider?.endpoint || '').trim().replace(/\/+$/, '');
        if (!endpoint) return '';
        let base = normalizeAutoCompleteBase(endpoint.replace(/\/models\/?$/i, ''), protocol);
        base = base.replace(/\/v\d+(?:beta)?$/i, '');
        return base.replace(/\/+$/, '');
    }

    function getNewApiPricingUrl(provider, protocol) {
        const base = getOpenAiProviderBaseUrl(provider, protocol);
        return base ? `${base}/api/pricing` : '';
    }

    function normalizeFetchedModelId(rawId) {
        return String(rawId || '').replace(/^models\//, '').trim();
    }

    function inferFetchedModelTaskType(modelId, sourceModel = {}, provider) {
        if (isArkProviderEndpoint(provider?.endpoint)) {
            const protocol = getArkCatalogProtocol(sourceModel);
            if (protocol) return getModelProtocolConfig(protocol)?.defaultTaskTypes[0] || 'chat';
        }
        const tags = Array.isArray(sourceModel.tags) ? sourceModel.tags.join(' ') : '';
        const fingerprint = `${modelId} ${sourceModel.displayName || ''} ${sourceModel.name || ''} ${sourceModel.supplier || ''} ${tags}`.toLowerCase();
        if (
            fingerprint.includes('veo') ||
            fingerprint.includes('seedance') ||
            fingerprint.includes('sora') ||
            fingerprint.includes('kling') ||
            /(?:^|[^a-z0-9])minimax[-_\s]?h3(?:$|[^a-z0-9])/.test(fingerprint) ||
            fingerprint.includes('hailuo') ||
            fingerprint.includes('runway') ||
            fingerprint.includes('wanx') ||
            fingerprint.includes('wan-') ||
            fingerprint.includes('video') ||
            fingerprint.includes('视频')
        ) {
            return 'video';
        }
        if (
            fingerprint.includes('image') ||
            fingerprint.includes('banana') ||
            fingerprint.includes('dall-e') ||
            fingerprint.includes('seedream') ||
            fingerprint.includes('gpt-image') ||
            fingerprint.includes('imagen') ||
            fingerprint.includes('绘画') ||
            fingerprint.includes('生图') ||
            fingerprint.includes('图像生成')
        ) {
            return 'image';
        }
        return 'chat';
    }

    function getFetchedModelTaskTypeLabel(taskType) {
        if (taskType === 'image') return '生图';
        if (taskType === 'video') return '视频';
        if (taskType === 'inference') return '方舟推理';
        return '对话';
    }

    function inferFetchedModelProtocol(provider, fetchedModel = {}) {
        return inferModelCompatibilityFormat(fetchedModel, provider);
    }

    function normalizeFetchedModelName(modelId, sourceModel = {}) {
        return String(sourceModel.displayName || sourceModel.name || sourceModel.id || modelId || '')
            .replace(/^models\//, '')
            .trim() || modelId;
    }

    function parseNewApiPricingModels(payload) {
        const modelInfo = payload?.data?.model_info || payload?.model_info || null;
        if (!modelInfo || typeof modelInfo !== 'object' || Array.isArray(modelInfo)) return [];
        return Object.entries(modelInfo).map(([modelId, info]) => {
            const item = info && typeof info === 'object' && !Array.isArray(info)
                ? { ...info }
                : {};
            return {
                id: modelId,
                name: item.name || modelId,
                ...item,
                source: item.source || 'new-api-pricing'
            };
        });
    }

    function parseFetchedModels(payload, protocol, provider) {
        const ark = isArkProviderEndpoint(provider?.endpoint);
        const collections = protocol === 'google'
            ? [payload?.models, payload?.data]
            : [payload?.data, payload?.models];
        const rawModels = [...collections, payload?.data?.models, payload].find(Array.isArray) || [];

        const seen = new Set();
        return rawModels
            .map((entry) => {
                const item = typeof entry === 'string' ? { id: entry } : entry;
                const rawId = protocol === 'google' ? (item?.name || item?.id) : (item?.id || item?.name);
                const modelId = ark ? String(rawId || '').trim() : normalizeFetchedModelId(rawId);
                if (!modelId || seen.has(modelId)) return null;
                seen.add(modelId);
                return {
                    id: modelId,
                    name: normalizeFetchedModelName(modelId, item),
                    taskType: inferFetchedModelTaskType(modelId, item, provider),
                    raw: item
                };
            })
            .filter(Boolean)
            .sort((a, b) => a.id.localeCompare(b.id));
    }

    function mergeFetchedModels(...modelLists) {
        const seen = new Set();
        return modelLists
            .flat()
            .filter((model) => {
                const modelId = String(model?.id || '').trim();
                if (!modelId || seen.has(modelId)) return false;
                seen.add(modelId);
                return true;
            })
            .sort((a, b) => a.id.localeCompare(b.id));
    }

    async function fetchProviderModelPayload(url, protocol, provider, timeoutMessage) {
        const response = provider.modelAccess !== undefined
            ? await requestAccess(provider, url, 'models', {}, fetchImpl)
            : await fetchWithTimeout('/api/provider_models', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                url,
                protocol,
                apikey: provider?.apikey || '',
                proxy: state.proxy || null
            })
        }, constants.MODEL_FETCH_CLIENT_TIMEOUT_SECONDS, timeoutMessage);
        const responseText = await readResponseTextWithTimeout(
            response,
            constants.MODEL_FETCH_CLIENT_TIMEOUT_SECONDS,
            `读取模型列表响应超时（${constants.MODEL_FETCH_CLIENT_TIMEOUT_SECONDS} 秒）。供应商已经响应，但本地代理返回体没有正常结束，请重启 CainFlow 后重试`
        );
        if (!response.ok) {
            if (response.status === 401 || response.status === 403) throw new Error('请检查 API 密钥和模型列表访问权限');
            if (response.status === 404) throw new Error('请检查 API 地址，或确认供应商是否提供模型列表');
            throw new Error(`请求失败 (${response.status})`);
        }
        try {
            return JSON.parse(responseText);
        } catch {
            throw new Error('供应商没有返回有效的 JSON 模型列表');
        }
    }

    async function fetchVectorEnginePricingModels(provider, protocol) {
        if (!shouldFetchVectorEnginePricing(provider, protocol)) return [];
        const pricingUrl = getNewApiPricingUrl(provider, 'openai');
        if (!pricingUrl) return [];
        const payload = await fetchProviderModelPayload(
            pricingUrl,
            'new-api-pricing',
            { ...provider, apikey: '' },
            `获取 VectorEngine 完整模型价格表超时（${constants.MODEL_FETCH_CLIENT_TIMEOUT_SECONDS} 秒）。请检查供应商地址、代理设置或 /api/pricing 接口是否可用`
        );
        return parseFetchedModels(parseNewApiPricingModels(payload), 'openai');
    }

    async function fetchProviderModelPages(url, protocol, provider, isCurrent) {
        const pages = [];
        const seenTokens = new Set();
        const target = new URL(url);
        try {
            for (let page = 0; page < MAX_MODEL_CATALOG_PAGES && isCurrent(); page++) {
                const payload = await fetchProviderModelPayload(
                    target.href,
                    protocol,
                    provider,
                    `获取模型列表超时（${constants.MODEL_FETCH_CLIENT_TIMEOUT_SECONDS} 秒）。请检查供应商地址、密钥或代理设置`
                );
                pages.push(parseFetchedModels(payload, protocol, provider));
                const token = protocol === 'google' ? payload?.nextPageToken : '';
                if (typeof token !== 'string' || !token) return { models: mergeFetchedModels(...pages) };
                if (seenTokens.has(token)) break;
                seenTokens.add(token);
                target.searchParams.set('pageToken', token);
            }
            return { models: mergeFetchedModels(...pages), incomplete: true };
        } catch (error) {
            return { models: mergeFetchedModels(...pages), incomplete: pages.length > 0, error };
        }
    }

    function findMatchingModelConfig(modelId, protocol, taskType) {
        return findFetchedModelConfig(
            state.models,
            { modelId, protocol, taskType },
            normalizeModelTaskType
        );
    }

    function modelAlreadyExists(providerId, modelId, protocol, taskType = '') {
        return state.models.some((model) => {
            if (model.modelId !== modelId) return false;
            if (!getModelProviderIds(model).includes(providerId)) return false;
            if (model.providerModelId) return true;
            if ((isKnownModelProtocol(model.protocol) ? model.protocol : '') !== protocol) return false;
            return !taskType || normalizeModelTaskType(model.taskType, model) === normalizeModelTaskType(taskType, model);
        });
    }

    function stageFetchedModel(collection, provider, fetchedModel) {
        const taskType = normalizeModelTaskType(fetchedModel.taskType, fetchedModel);
        const config = createFetchedModelConfig({
            generatedId: 'mod_' + crypto.randomUUID(), providerId: provider.id, provider, fetchedModel, taskType
        });
        const existing = findFetchedModelConfig(collection, config, normalizeModelTaskType);
        if (!existing) return addFetchedModelToCollection({ models: collection, config });
        const ids = getModelProviderIds(existing);
        if (ids.includes(provider.id)) return null;
        existing.providerIds = [...ids, provider.id];
        existing.providerId = existing.providerIds[0];
        return existing;
    }

    function addFetchedModel(provider, fetchedModel) {
        if (!provider || !fetchedModel) return;
        const model = stageFetchedModel(state.models, provider, fetchedModel);
        if (!model) return showToast('该模型已在模型列表中', 'info');
        store.modelCollapseState.set(model.id, !!model.protocol);
        renderModels();
        updateAllNodeModelDropdowns();
        saveState();
        if (model.protocol) {
            dialogs.renderProviderModelsDialog({ preserveListScroll: true });
            showToast(`已添加模型：${fetchedModel.id}`, 'success');
        } else {
            dialogs.closeProviderModelsDialog();
            showToast(`无法自动识别“${fetchedModel.id}”的兼容格式，请手动选择。`, 'warning', 8000);
            windowRef.setTimeout(() => {
                modelsList.querySelector(`[data-model-id="${model.id}"]`)?.scrollIntoView?.({ block: 'center' });
            }, 0);
        }
    }

    async function fetchProviderModels(providerId) {
        const provider = state.providers.find((candidate) => candidate.id === providerId);
        if (!provider) return;

        const requestId = store.activeModelFetchRequestId + 1;
        store.activeModelFetchRequestId = requestId;
        const ark = isArkProviderEndpoint(provider.endpoint);
        const protocol = ark ? 'openai' : providerSettings.getModelFetchProtocol(provider);
        const url = getProviderModelListUrl(provider, protocol);
        const isCurrent = () => requestId === store.activeModelFetchRequestId && modelFetchDialogState.providerId === providerId;
        modelFetchDialogState.query = '';
        modelFetchDialogState.selected?.clear();
        modelFetchDialogState.task = '';
        modelFetchDialogState.providerId = providerId;
        modelFetchDialogState.models = [];
        modelFetchDialogState.error = '';
        modelFetchDialogState.warning = '';
        modelFetchDialogState.status = '正在准备模型列表请求...';
        modelFetchDialogState.loading = true;
        dialogs.renderProviderModelsDialog();
        showToast(`正在获取 ${providerSettings.getSafeProviderName(provider)} 的模型列表...`, 'info', 4000);

        try {
            if (protocol === 'ttapi' || protocol === 'ttapi-openai') throw new Error('TTAPI 请求格式暂不支持自动获取模型列表，请在模型卡片里手动填写模型 ID');
            if (!url) throw new Error('请先填写供应商 API 地址');
            const googleOnly = protocol === 'google' && new URL(url).hostname === 'generativelanguage.googleapis.com';
            if (googleOnly && provider.modelAccess === undefined && !provider.apikey) throw new Error('请先填写供应商 API 密钥');

            modelFetchDialogState.status = '正在请求供应商模型列表...';
            dialogs.renderProviderModelsDialog();
            const catalogs = [];
            if (!googleOnly && (provider.modelAccess === undefined || protocol !== 'google' ||
                provider.modelAccess.targets.some(t => t.operation === 'models' && t.protocolId === 'openai'))) {
                catalogs.push(fetchProviderModelPages(getProviderModelListUrl(provider, 'openai'), 'openai', provider, isCurrent));
            }
            if (protocol === 'google' && (provider.modelAccess !== undefined || provider.apikey)) {
                catalogs.push(fetchProviderModelPages(url, 'google', provider, isCurrent));
            }
            if (!ark && shouldFetchVectorEnginePricing(provider, protocol)) {
                catalogs.push(fetchVectorEnginePricingModels(provider, protocol)
                    .then(models => ({ models }), error => ({ models: [], error })));
            }
            const results = await Promise.all(catalogs);
            if (!isCurrent()) return;
            const models = mergeFetchedModels(...results.map(result => result.models));
            const failure = results.find(result => result.error);
            if (!models.length && failure) throw failure.error;
            modelFetchDialogState.models = models;
            modelFetchDialogState.error = models.length ? '' : '供应商未返回模型，可手动添加模型 ID。';
            if (models.length && results.some(result => result.incomplete)) {
                modelFetchDialogState.warning = '部分分页未能读取，已保留获取到的模型。';
            } else if (models.length && !googleOnly && !results[0].models.length) {
                modelFetchDialogState.warning = 'OpenAI 兼容接口未返回模型，当前显示其他接口的结果。';
            }
            modelFetchDialogState.status = '';
            modelFetchDialogState.loading = false;
            dialogs.renderProviderModelsDialog();
            showToast(`已获取 ${models.length} 个模型`, models.length ? 'success' : 'info');
        } catch (error) {
            if (!isCurrent()) return;
            const message = error?.message || String(error);
            modelFetchDialogState.error = `获取失败：${message}。可重新获取，或手动添加模型 ID。`;
            modelFetchDialogState.models = [];
            modelFetchDialogState.status = '';
            modelFetchDialogState.loading = false;
            dialogs.renderProviderModelsDialog();
            showToast(modelFetchDialogState.error, 'error');
        } finally {
            if (isCurrent() && modelFetchDialogState.loading) {
                modelFetchDialogState.status = '';
                modelFetchDialogState.loading = false;
                dialogs.renderProviderModelsDialog();
            }
        }
    }

    function collapseAllModelConfigCards() {
        state.models.forEach((model) => {
            store.modelCollapseState.set(model.id, true);
        });
    }

    function syncCollapseState(items, collapseState, defaultCollapsed = true) {
        const itemIds = new Set(items.map((item) => item.id));
        Array.from(collapseState.keys()).forEach((id) => {
            if (!itemIds.has(id)) collapseState.delete(id);
        });
        items.forEach((item) => {
            if (!collapseState.has(item.id)) {
                collapseState.set(item.id, defaultCollapsed);
            }
        });
    }

    function getModelRequestPreview(model) {
        const provider = providerSettings.getResolvedModelProvider(model);
        if (!provider) return '请先绑定供应商';
        if (normalizeModelTaskType(model.taskType, model) === 'chat') {
            const binding = model.modelApi?.bindings?.[provider.id];
            const catalog = model.modelApi?.catalog;
            const deployment = catalog?.deployments?.find(d => d.id === binding?.deploymentId);
            const endpoint = catalog?.endpoints?.find(e => e.id === (binding?.endpointId || deployment?.defaultEndpointId));
            return endpoint?.url ? dialogs.escapeHtml(endpoint.url) : '请先在本机凭据与部署迁移中绑定端点';
        }
        if (!isKnownModelProtocol(model?.protocol) && !getArkModelProtocol(provider, model.taskType)) return '请先手动选择兼容格式';

        const base = (provider.endpoint || '').replace(/\/+$/, '');
        if (!base) return '请先填写供应商 API 地址';
        if (provider.autoComplete === false) return `${base} (直接使用，不补全)`;

        return resolveProviderUrl(
            {
                ...provider,
                apikey: '***'
            },
            {
                ...model,
                modelId: model.modelId || '{模型ID}'
            },
            normalizeModelTaskType(model.taskType, model)
        );
    }

    function getModelProtocolHelp(model) {
        const provider = providerSettings.getResolvedModelProvider(model);
        if (!isKnownModelProtocol(model?.protocol) && !getArkModelProtocol(provider, model.taskType)) return '请选择兼容格式。';
        const protocol = getEffectiveProtocol(model, provider);
        return getModelProtocolHelpText(protocol, '当前兼容格式说明暂未配置。');
    }

    function toggleModelProviderSelection(modelId, providerId) {
        const mod = state.models.find((candidate) => candidate.id === modelId);
        if (!mod) return;
        const selectableProviders = providerSettings.getVisibleSettingsProviders();
        const validProviderIds = new Set(selectableProviders.map((provider) => provider.id));
        if (!validProviderIds.has(providerId)) return;
        store.openModelProviderPanelId = modelId;
        const currentProviderIds = getModelProviderIds(mod).filter((id) => validProviderIds.has(id));
        mod.providerIds = toggleOrderedId(currentProviderIds, providerId);
        providerSettings.syncModelProviderBindings(mod);
        saveState();
        renderModels();
        updateAllNodeModelDropdowns();
    }

    function renderModels() {
        const hasProvider = state.providers.length > 0;
        documentRef.getElementById('btn-add-model')?.classList.toggle('hidden', !hasProvider);
        modelsList.innerHTML = '';
        if (state.models.length === 0) {
            const hint = documentRef.createElement('p');
            hint.className = 'api-config-empty';
            hint.textContent = hasProvider
                ? '保存供应商后，点击「获取模型列表」选择模型，或手动添加模型 ID。'
                : '添加供应商后，即可获取或手动添加模型。';
            modelsList.append(hint);
            return;
        }

        syncCollapseState(state.models, store.modelCollapseState);

        state.models.forEach((mod) => {
            providerSettings.syncModelProviderBindings(mod);
            const isCollapsed = store.modelCollapseState.get(mod.id) !== false;
            const controlId = `model-${encodeURIComponent(mod.id)}`;
            const toggleLabel = `${isCollapsed ? '展开' : '收起'}模型配置：${String(mod.name || '').trim() || '未命名模型'}`;
            const el = documentRef.createElement('div');
            el.className = `api-config-card model-config-card${isCollapsed ? ' is-collapsed' : ''}`;
            el.dataset.modelId = mod.id;
            const taskType = normalizeModelTaskType(mod.taskType, mod);
            const configurationIssue = getModelConfigurationIssue({ model: mod, providers: state.providers, taskType });
            const provider = providerSettings.getResolvedModelProvider(mod);
            const protocol = getArkModelProtocol(provider, taskType, mod.protocol) || (isKnownModelProtocol(mod.protocol) ? mod.protocol : '');
            const bound = providerSettings.getModelBoundProviders(mod);
            const pending = bound.filter(p => getModelConfigurationIssue({ model: mod, providers: state.providers, taskType, providerId: p.id }) ||
                mediaNeedsApproval(p, mod));
            const issue = !mod.modelId?.trim() ? '请填写模型代码（Model ID）' :
                !bound.length ? '请选择要使用的供应商。' : !protocol ? '请选择兼容格式。' :
                pending.length ? '请确认模型可以使用下方供应商的接口。' : configurationIssue?.message;
            const replacement = seedreamReplacements.get(mod.modelId);
            const seedreamControl = protocol === 'seedream' && !Object.hasOwn(seedreamModels, mod.modelId) && !replacement
                ? `<div class="card-field"><label for="${controlId}-seedream-version">Seedream 参数预设（可选）</label>
                    <select class="ui-select" id="${controlId}-seedream-version" data-id="${mod.id}" data-field="seedreamModelId">
                    <option value="">通用参数</option>${Object.entries(seedreamModels).map(([value, profile]) =>
                        `<option value="${value}" ${value === mod.seedreamModelId ? 'selected' : ''}>Seedream ${profile.label} · ${value}</option>`).join('')}</select></div>`
                : replacement ? `<div class="card-field"><span>${dialogs.escapeHtml(mod.modelId)} → ${replacement}。目标支持最多 ${seedreamModels[replacement].maxReferences} 张参考图、${seedreamModels[replacement].sizes.join(' / ')}；${seedreamModels[replacement].label === '4.0' ? '支持组图和流式，输出 JPEG' : '支持拆层和 PNG/JPEG，单图同步返回'}。原连线保留，运行前重新校验。</span>
                    <button type="button" data-seedream-migrate="${dialogs.escapeHtml(mod.id)}">使用替代模型</button></div>` : '';
            const protocolOptions = [
                `<option value="" ${protocol ? '' : 'selected'} disabled>请选择兼容格式（必填）</option>`,
                ...getProtocolSelectOptions(taskType)
                .map((option) => `
                    <option value="${option.value}" ${protocol === option.value ? 'selected' : ''}>${dialogs.escapeHtml(option.label)}</option>
                `)
            ]
                .join('');
            const isProviderPanelOpen = store.openModelProviderPanelId === mod.id;
            const visibleProviders = providerSettings.getVisibleSettingsProviders();
            const providerDropdown = visibleProviders.length > 0
                ? `
                    <div class="provider-multiselect" data-id="${mod.id}">
                        <button type="button" class="provider-multiselect-trigger" id="${controlId}-providers" data-id="${mod.id}" aria-labelledby="${controlId}-providers-label ${controlId}-providers-summary" aria-expanded="${isProviderPanelOpen ? 'true' : 'false'}">
                            <span class="provider-multiselect-summary" id="${controlId}-providers-summary">${dialogs.escapeHtml(providerSettings.getModelProviderSummary(mod))}</span>
                            <span class="provider-multiselect-caret" aria-hidden="true"></span>
                        </button>
                    </div>
                `
                : '<div style="font-size:11px;color:var(--text-dim);padding-top:8px;">请先添加供应商</div>';
            el.innerHTML = `
                <div class="card-header">
                    <span class="card-drag-handle" draggable="true" role="img" aria-label="拖动以调整模型顺序" title="拖动排序">⠿</span>
                    <label class="card-name-editor">
                        <input type="text" class="card-name" value="${dialogs.escapeHtml(mod.name || '')}" placeholder="自定义名称，显示在节点中" aria-label="模型名称" data-id="${mod.id}" data-field="name" />
                        <svg class="card-name-edit-icon" aria-hidden="true" focusable="false"><use href="#icon-pencil" /></svg>
                    </label>
                    <span class="setup-summary">${dialogs.escapeHtml(getFetchedModelTaskTypeLabel(taskType))} · ${dialogs.escapeHtml(providerSettings.getModelProviderSummary(mod))}${issue ? ' · 待完善' : ''}</span>
                    <div class="card-header-actions">
                        <button type="button" class="card-btn-disclosure" id="${controlId}-toggle" data-id="${mod.id}" aria-expanded="${!isCollapsed}" aria-controls="${controlId}-details" aria-label="${dialogs.escapeHtml(toggleLabel)}" title="${isCollapsed ? '展开' : '收起'}模型配置">
                            <svg class="card-disclosure-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="m6 9 6 6 6-6" /></svg>
                        </button>
                        ${mod.id !== 'default' ? `<button type="button" class="card-btn-delete" data-id="${mod.id}" data-target="model" title="删除此模型" aria-label="删除此模型"><svg class="card-delete-icon" aria-hidden="true" focusable="false"><use href="#icon-trash" /></svg></button>` : ''}
                    </div>
                </div>
                <div class="card-collapsible" id="${controlId}-details" style="display:${isCollapsed ? 'none' : 'flex'};">
                    <p class="model-configuration-status" role="status">${dialogs.escapeHtml(issue || '本地配置完整，实际调用时才会连接模型。')}</p>
                    <div class="card-row">
                        <div class="card-field"><label for="${controlId}-code">模型代码 (Model ID)</label><input id="${controlId}-code" type="text" value="${dialogs.escapeHtml(mod.modelId)}" placeholder="如: gemini-2.5-flash" data-id="${mod.id}" data-field="modelId" /></div>
                        <div class="card-field"><label id="${controlId}-providers-label" ${visibleProviders.length > 0 ? `for="${controlId}-providers"` : ''}>绑定供应商</label>
                            <div style="display:flex;flex-direction:column;gap:2px;padding-top:4px;">${providerDropdown}</div>
                        </div>
                    </div>
                    <div class="card-row">
                        <div class="card-field">
                            <label for="${controlId}-task">模型用途</label>
                            <select id="${controlId}-task" class="ui-select" data-id="${mod.id}" data-field="taskType">
                                <option value="chat" ${taskType === 'chat' ? 'selected' : ''}>对话</option>
                                <option value="image" ${taskType === 'image' ? 'selected' : ''}>生图</option>
                                <option value="video" ${taskType === 'video' ? 'selected' : ''}>视频</option>
                                <option value="inference" ${taskType === 'inference' ? 'selected' : ''}>方舟推理</option>
                            </select>
                        </div>
                        <div class="card-field">
                            <label for="${controlId}-protocol">兼容格式</label>
                            <select id="${controlId}-protocol" class="ui-select${protocol ? '' : ' invalid model-protocol-required'}" aria-invalid="${protocol ? 'false' : 'true'}" data-id="${mod.id}" data-field="protocol">${protocolOptions}</select>
                        </div>
                    </div>
                    ${mod.modelId?.trim() && protocol ? pending.map(p =>
                        `<button type="button" class="btn btn-accent btn-sm model-allow" data-for-provider="${dialogs.escapeHtml(p.id)}">确认使用 ${dialogs.escapeHtml(p.name)}</button>`).join('') : ''}
                    ${seedreamControl}
                    <details class="model-protocol-details"><summary>请求示例与格式说明（高级）</summary><div class="card-row">
                        <div class="card-field">
                            <label>请求示例</label>
                            <div style="font-size:11px;color:var(--text-dim);line-height:1.45;padding-top:8px;word-break:break-all;">${getModelRequestPreview(mod)}</div>
                        </div>
                        <div class="card-field">
                            <label>格式说明</label>
                            <div style="font-size:11px;color:var(--text-dim);line-height:1.45;padding-top:8px;">${getModelProtocolHelp(mod)}</div>
                        </div>
                    </div></details>
                </div>
            `;
            modelsList.appendChild(el);
        });

        for (const button of modelsList.querySelectorAll('[data-seedream-migrate]')) {
            button.addEventListener('click', () => {
                const model = state.models.find(item => item.id === button.dataset.seedreamMigrate);
                const replacement = seedreamReplacements.get(model?.modelId);
                if (!replacement) return;
                let migration;
                try { migration = planSeedreamMigration(state, model, documentRef); }
                catch (error) { showToast(error.message, 'warning'); return; }
                for (const { node, controls, parameters } of migration.nodes) {
                    const oldKey = getProtocolVariantDraftKey(model.protocol, model.modelId);
                    node.data.protocolVariantDrafts = { ...node.data.protocolVariantDrafts, [oldKey]: parameters };
                    node.data.protocolVariantKey = oldKey;
                    const targetKey = getProtocolVariantDraftKey('seedream', replacement);
                    node.data.imageSizeDrafts = { ...node.data.imageSizeDrafts, [targetKey]: controls };
                    Object.assign(node.data, controls);
                }
                Object.assign(model, migration.target);
                renderModels();
                updateAllNodeModelDropdowns();
                saveState();
            });
        }

        modelsList.querySelectorAll('input:not([data-field="providerIds"]), select').forEach((input) => {
            input.addEventListener('change', (event) => {
                const id = event.target.dataset.id;
                const field = event.target.dataset.field;
                const mod = state.models.find((candidate) => candidate.id === id);
                if (!mod) return;
                const provider = providerSettings.getResolvedModelProvider(mod);
                mod[field] = field === 'taskType'
                    ? normalizeModelTaskType(event.target.value, mod)
                    : field === 'protocol'
                        ? normalizeModelProtocol(event.target.value, mod, provider)
                        : event.target.value;
                if (field === 'taskType' && !getModelProtocolConfig(mod.protocol)?.defaultTaskTypes.includes(mod.taskType)) {
                    mod.protocol = getArkModelProtocol(provider, mod.taskType);
                }
                if (field === 'modelId' && mod.name === '新模型配置' && mod.modelId.trim()) mod.name = mod.modelId.trim();
                if (field === 'name') {
                    const toggle = event.target.closest('.model-config-card')?.querySelector('.card-btn-disclosure');
                    const action = store.modelCollapseState.get(id) !== false ? '展开' : '收起';
                    toggle?.setAttribute('aria-label', `${action}模型配置：${String(mod.name || '').trim() || '未命名模型'}`);
                }
                saveState();
                if (field !== 'name') renderModels();
                updateAllNodeModelDropdowns();
            });
        });

        modelsList.querySelectorAll('.provider-multiselect-trigger').forEach((button) => {
            button.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                const { id } = event.currentTarget.dataset;
                store.openModelProviderPanelId = store.openModelProviderPanelId === id ? '' : id;
                renderModels();
            });
        });

        modelsList.querySelectorAll('.model-allow').forEach(button => {
            const id = button.closest('.model-config-card').dataset.modelId;
            button.onclick = () => getDeps().setup.authorize(button.dataset.forProvider, state.models, [id]);
        });
        getDeps()?.removal?.toolbar('model');
        modelsList.querySelectorAll('.card-btn-delete').forEach(btn => {
            btn.onclick = () => getDeps().removal.remove('model', new Set([btn.dataset.id]));
        });

        modelsList.querySelectorAll('.card-btn-disclosure').forEach((button) => {
            button.addEventListener('click', (event) => {
                event.stopPropagation();
                const { id } = event.currentTarget.dataset;
                const toggleId = event.currentTarget.id;
                store.modelCollapseState.set(id, !(store.modelCollapseState.get(id) !== false));
                renderModels();
                documentRef.getElementById(toggleId)?.focus({ preventScroll: true });
            });
        });

        modelsList.querySelectorAll('.model-config-card').forEach((card) => {
            const toggleGestureGuard = bindCardToggleGestureGuard({ card, documentRef, windowRef });
            card.addEventListener('click', (event) => {
                if (toggleGestureGuard.consumeToggleSuppression()) return;
                const isCollapsedCard = card.classList.contains('is-collapsed');
                const clickedHeader = event.target.closest('.card-header');
                if (!isCollapsedCard && !clickedHeader) return;
                if (event.target.closest('.card-btn-delete, button, select, textarea, label, a, .card-drag-handle')) return;
                if (event.target.closest('input, select, textarea, button, label, a')) return;

                const id = card.dataset.modelId || card.querySelector('.card-name')?.dataset.id;
                if (!id) return;
                event.preventDefault();
                store.modelCollapseState.set(id, !(store.modelCollapseState.get(id) !== false));
                renderModels();
            });
        });

        bindSettingsCardOrder({
            list: modelsList,
            cardSelector: '.model-config-card',
            idAttribute: 'modelId',
            documentRef,
            windowRef,
            onCommit(orderedIds) {
                state.models = reorderItemsById(state.models, orderedIds);
                renderModels();
                updateAllNodeModelDropdowns();
                saveState();
            }
        });

        if (store.openModelProviderPanelId) {
            windowRef.requestAnimationFrame(() => {
                dialogs.renderFloatingModelProviderPanel(store.openModelProviderPanelId, toggleModelProviderSelection);
            });
        } else {
            dialogs.closeFloatingModelProviderPanel();
        }
    }

    function syncImageGenerateResolutionOptions(id) {
        const modelSelect = documentRef.getElementById(`${id}-apiconfig`);
        const providerSelect = documentRef.getElementById(`${id}-provider`);
        const resolutionSelect = documentRef.getElementById(`${id}-resolution`);
        const aspectSelect = documentRef.getElementById(`${id}-aspect`);
        if (!modelSelect || !resolutionSelect || !aspectSelect) return;

        const model = state.models.find((candidate) => candidate.id === modelSelect.value);
        const selectedProviderId = providerSelect?.value || '';
        const provider = providerSettings.getResolvedModelProvider(model, selectedProviderId);
        const normalizedProviderId = providerSettings.getResolvedModelProviderId(model, selectedProviderId);
        if (providerSelect && normalizedProviderId && providerSelect.value !== normalizedProviderId) {
            providerSelect.value = normalizedProviderId;
        }
        const protocol = getEffectiveProtocol(model, provider);
        const variantId = imageVariantId(model, protocol);
        const sizeDraft = imageSizeControlsForVariant(state.nodes.get(id), resolutionSelect, protocol, variantId, {
            resolution: resolutionSelect.value,
            aspect: aspectSelect.value,
            customWidth: documentRef.getElementById(`${id}-custom-resolution-width`)?.value,
            customHeight: documentRef.getElementById(`${id}-custom-resolution-height`)?.value
        });
        const controls = normalizeImageSizeControls(sizeDraft, protocol, variantId);
        resolutionSelect.innerHTML = getImageResolutionOptionsForModel(model, state.providers, normalizedProviderId)
            .map((option) => `<option value="${option.value}">${option.label}</option>`)
            .join('');
        resolutionSelect.value = controls.resolution;
        const aspectControl = getImageAspectSelectState(protocol, controls.resolution, controls.aspect, variantId);
        aspectSelect.innerHTML = aspectControl.options
            .map((option) => `<option value="${option.value}" ${option.disabled ? 'disabled' : ''}>${option.label}</option>`)
            .join('');
        aspectSelect.value = aspectControl.value;
        aspectSelect.disabled = aspectControl.disabled;
        aspectSelect.title = aspectControl.title;
        const isOpenAiModel = protocol === 'openai';
        const isTtapiOpenAiModel = protocol === 'ttapi-openai';
        const usesOpenAiImageControls = isOpenAiModel || isTtapiOpenAiModel;
        syncImageParameterControls(documentRef, id, protocol, variantId, model, state.nodes.get(id)?.data, provider);
        const searchField = documentRef.getElementById(`${id}-search-field`);
        searchField?.classList.toggle('hidden', !supportsImageWebSearch(protocol, variantId));
        const maskPort = documentRef.querySelector(`.node-port[data-node-id="${id}"][data-port="mask"][data-direction="input"]`);
        if (maskPort) {
            const wasHidden = maskPort.classList.contains('hidden');
            const supportsMask = usesOpenAiImageControls && (!isOpenAiModel || getOpenAiImageCapabilities(variantId)?.maxReferences !== 0);
            maskPort.classList.toggle('hidden', !supportsMask);
            maskPort.setAttribute('aria-hidden', String(!supportsMask));
            if (wasHidden !== maskPort.classList.contains('hidden')) connectionProjection?.nodeGeometryChanged(id);
        }
        const customField = documentRef.getElementById(`${id}-custom-resolution-field`);
        if (customField) customField.classList.toggle('hidden', resolutionSelect.value !== 'custom');
        documentRef.getElementById(`${id}-requested-resolution`)?.classList.toggle('hidden', resolutionSelect.value === 'custom');
        const widthInput = documentRef.getElementById(`${id}-custom-resolution-width`);
        const heightInput = documentRef.getElementById(`${id}-custom-resolution-height`);
        if (controls.customWidth && widthInput) widthInput.value = controls.customWidth;
        if (controls.customHeight && heightInput) heightInput.value = controls.customHeight;
        const requestedResolution = documentRef.getElementById(`${id}-requested-resolution`);
        if (requestedResolution) {
            try {
                requestedResolution.textContent = resolveImageRequestSize({ protocol, modelId: variantId, ...controls }).display;
            } catch {
                requestedResolution.textContent = '请输入有效的宽度和高度';
            }
        }
        const hint = documentRef.getElementById(`${id}-custom-resolution-hint`);
        if (widthInput && heightInput && hint) {
            const validation = resolutionSelect.value === 'custom'
                ? validateModelImageSize(model, widthInput.value, heightInput.value, protocol)
                : { valid: true, errors: [] };
            hint.textContent = validation.valid ? '' : validation.errors.join(' ');
            hint.style.display = validation.valid ? 'none' : 'block';
            widthInput.classList.toggle('invalid', !validation.valid);
            heightInput.classList.toggle('invalid', !validation.valid);
        }
        modelSelect.dispatchEvent(new windowRef.Event('cainflow:image-model-configuration-changed'));
    }

    function updateAllNodeModelDropdowns() {
        for (const [id, node] of state.nodes) {
            if (['ImageGenerate', 'VideoGenerate', 'TextChat', 'ArkInference'].includes(node.type)) {
                const modelSelect = documentRef.getElementById(`${id}-apiconfig`);
                const providerSelect = documentRef.getElementById(`${id}-provider`);
                const providerField = documentRef.getElementById(`${id}-provider-field`);
                if (!modelSelect) continue;

                const currentModelId = modelSelect.value;
                const currentProviderId = providerSelect?.value || node.providerId || '';
                const taskType = node.type === 'ImageGenerate'
                    ? 'image'
                    : ({ VideoGenerate: 'video', TextChat: 'chat', ArkInference: 'inference' }[node.type]);
                const models = getModelsForTask(state.models, taskType);
                if (mountProviderPicker(state, node, taskType, modelSelect, providerSelect)) {
                    if (models.some(model => model.id === currentModelId)) {
                        if (taskType === 'image') syncImageGenerateResolutionOptions(id);
                        if (taskType === 'video') providerSelect.dispatchEvent(new windowRef.Event('change', { bubbles: true }));
                    }
                    continue;
                }
                if (currentModelId && !models.some(m => m.id === currentModelId)) {
                    modelSelect.replaceChildren(new Option('缺失模型 · ' + currentModelId, currentModelId));
                    continue;
                }
                if (models.length === 0) {
                    modelSelect.innerHTML = '<option value="">-- 暂无可用模型 --</option>';
                    modelSelect.value = '';
                    if (providerSelect) providerSelect.innerHTML = '<option value="">-- 暂无可用供应商 --</option>';
                    if (providerField) providerField.classList.add('hidden');
                    node.providerId = '';
                    if (node.type === 'ImageGenerate') {
                        node.apiConfigId = node.data.apiConfigId = '';
                        syncImageGenerateResolutionOptions(id);
                    }
                    continue;
                }

                modelSelect.innerHTML = models
                    .map((model) => `<option value="${model.id}">${dialogs.escapeHtml(model.name || model.modelId || model.id)}</option>`)
                    .join('');
                const selectedModel = models.find((model) => model.id === currentModelId) || models[0];
                modelSelect.value = selectedModel.id;
                if (currentProviderId && !providerSettings.getResolvedModelProviderId(selectedModel, currentProviderId)) {
                    providerSelect?.replaceChildren(new Option('供应商不可用，请重新选择', currentProviderId),
                        ...providerSettings.getModelBoundProviders(selectedModel).map(p => new Option(p.name, p.id)));
                    providerField?.classList.remove('hidden');
                    continue;
                }

                if (providerSelect && providerField) {
                    const boundProviders = providerSettings.getModelBoundProviders(selectedModel);
                    if (boundProviders.length > 0) {
                        providerSelect.innerHTML = boundProviders
                            .map((provider) => `<option value="${provider.id}">${dialogs.escapeHtml(provider.name || provider.id)}</option>`)
                            .join('');
                        providerSelect.value = providerSettings.getResolvedModelProviderId(selectedModel, currentProviderId);
                        providerField.classList.remove('hidden');
                    } else {
                        providerSelect.innerHTML = '<option value="">-- 暂无可用供应商 --</option>';
                        providerSelect.value = providerSettings.getResolvedModelProviderId(selectedModel, currentProviderId);
                        providerField.classList.add('hidden');
                    }
                }

                node.providerId = providerSettings.getResolvedModelProviderId(selectedModel, providerSelect?.value || currentProviderId)
                    || (selectedModel.modelApi !== undefined ? currentProviderId : '');
                if (node.type === 'ImageGenerate') {
                    node.apiConfigId = node.data.apiConfigId = selectedModel.id;
                    syncImageGenerateResolutionOptions(id);
                    fitNodeToContent(id, { allowShrink: true, preserveCurrentWidth: true, reason: 'element-resize' });
                }
                if (['VideoGenerate', 'TextChat', 'ArkInference'].includes(node.type)) {
                    providerSelect?.dispatchEvent(new windowRef.Event('change', { bubbles: true }));
                }
            }
        }
    }

    function addModel(requestedTask = 'chat', defaultProvider = state.providers.length === 1 ? state.providers[0] : null) {
        if (state.providers.length === 0) {
            showToast('请先添加供应商，再获取或添加模型。', 'info');
            const addProvider = documentRef.getElementById('btn-add-provider');
            addProvider?.scrollIntoView?.({ block: 'center' });
            addProvider?.focus?.();
            return;
        }
        const newModelId = 'mod_' + Math.random().toString(36).substr(2, 9);
        const taskType = normalizeModelTaskType(requestedTask);
        state.models.push({
            id: newModelId,
            name: '新模型配置',
            modelId: '',
            providerIds: defaultProvider ? [defaultProvider.id] : [],
            providerId: defaultProvider ? defaultProvider.id : '',
            taskType,
            protocol: normalizeModelProtocol('', { taskType }, defaultProvider)
        });
        store.modelCollapseState.set(newModelId, false);
        renderModels();
        updateAllNodeModelDropdowns();
        saveState();
        windowRef.setTimeout(() => {
            const card = modelsList.querySelector(`[data-model-id="${newModelId}"]`);
            card?.scrollIntoView?.({ block: 'center' });
            card?.querySelector('[data-field="modelId"]')?.focus({ preventScroll: true });
        }, 50);
    }

    return {
        getProviderModelListUrl,
        shouldFetchVectorEnginePricing,
        getOpenAiProviderBaseUrl,
        getNewApiPricingUrl,
        normalizeFetchedModelId,
        inferFetchedModelTaskType,
        getFetchedModelTaskTypeLabel,
        getModelCompatibilityFormatLabel,
        inferFetchedModelProtocol,
        normalizeFetchedModelName,
        parseNewApiPricingModels,
        parseFetchedModels,
        mergeFetchedModels,
        fetchProviderModelPayload,
        fetchVectorEnginePricingModels,
        findMatchingModelConfig,
        modelAlreadyExists,
        stageFetchedModel,
        addFetchedModel,
        getModelRequestPreview,
        getModelProtocolHelp,
        fetchProviderModels,
        renderModels,
        syncImageGenerateResolutionOptions,
        updateAllNodeModelDropdowns,
        collapseAllModelConfigCards,
        addModel
    };
}
