import { mountProviderPicker } from '../../nodes/provider-picker.js';
import { webMediaTransport } from '../model-api/index.js';
import { requestAccess } from '../execution/provider-access.js';
import {
    getModelProviderIds,
    getModelsForTask,
    normalizeAutoCompleteBase,
    normalizeProviderEndpointUrl
} from '../execution/provider-request-utils.js';
import { getModelProtocolConfig } from '../execution/model-protocol-registry.js';
import { getArkCatalogProtocol } from '../execution/model-compatibility-format.js';
import { isArkProviderEndpoint, resolveArkProviderUrl } from '../execution/ark-provider-url.js';

const MAX_MODEL_CATALOG_PAGES = 20;

export function createModelSettings({ ctx, store, dialogs, providerSettings }) {
    const {
        state,
        documentRef,
        windowRef,
        showToast,
        fitNodeToContent,
        fetchImpl
    } = ctx;

    const {
        modelFetchDialogState,
        constants
    } = store;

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

    async function fetchProviderModelPayload(url, provider) {
        const response = await requestAccess(provider, url, 'models', {}, fetchImpl, ctx.providerSession ? webMediaTransport : undefined);
        const responseText = await readResponseTextWithTimeout(
            response,
            constants.MODEL_FETCH_CLIENT_TIMEOUT_SECONDS,
            ctx.providerSession ? '读取模型列表超时，请检查网络后重新获取'
                : `读取模型列表响应超时（${constants.MODEL_FETCH_CLIENT_TIMEOUT_SECONDS} 秒）。供应商已经响应，但本地代理返回体没有正常结束，请重启 CainFlow 后重试`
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
        const payload = await fetchProviderModelPayload(pricingUrl, provider);
        return parseFetchedModels(parseNewApiPricingModels(payload), 'openai');
    }

    async function fetchProviderModelPages(url, protocol, provider, isCurrent) {
        const pages = [];
        const seenTokens = new Set();
        const target = new URL(url);
        try {
            for (let page = 0; page < MAX_MODEL_CATALOG_PAGES && isCurrent(); page++) {
                const payload = await fetchProviderModelPayload(target.href, provider);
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

    function modelAlreadyExists(providerId, modelId) {
        return state.models.some(model => model.modelId === modelId && getModelProviderIds(model).includes(providerId));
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
            if (protocol === 'ttapi' || protocol === 'ttapi-openai') throw new Error('TTAPI 请求格式暂不支持自动获取模型列表，请点“手动添加”填写模型 ID');
            if (!url) throw new Error('请先填写供应商 API 地址');
            const googleOnly = protocol === 'google' && new URL(url).hostname === 'generativelanguage.googleapis.com';

            modelFetchDialogState.status = '正在请求供应商模型列表...';
            dialogs.renderProviderModelsDialog();
            const catalogs = [];
            if (!googleOnly && (protocol !== 'google' ||
                provider.modelAccess?.targets?.some(t => t.operation === 'models' && t.protocolId === 'openai'))) {
                catalogs.push(fetchProviderModelPages(getProviderModelListUrl(provider, 'openai'), 'openai', provider, isCurrent));
            }
            if (protocol === 'google') {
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
            const message = ctx.providerSession && error?.code === 'web_connect'
                ? `浏览器无法连接。请检查网络和服务地址，并请供应商允许来自 ${windowRef.location.origin} 的跨域请求（CORS）`
                : error?.message || String(error);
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

    function syncImageGenerateResolutionOptions(id) {
        const modelSelect = documentRef.getElementById(`${id}-apiconfig`);
        modelSelect?.dispatchEvent(new windowRef.Event('cainflow:image-model-configuration-changed'));
    }

    function updateAllNodeModelDropdowns({ orderOnly = false } = {}) {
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
                    if (!orderOnly && models.some(model => model.id === currentModelId)) {
                        if (taskType === 'image') syncImageGenerateResolutionOptions(id);
                        if (taskType === 'video') providerSelect.dispatchEvent(new windowRef.Event('change', { bubbles: true }));
                    }
                    continue;
                }
                if (orderOnly) continue;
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

    return {
        getProviderModelListUrl,
        shouldFetchVectorEnginePricing,
        getOpenAiProviderBaseUrl,
        getNewApiPricingUrl,
        normalizeFetchedModelId,
        inferFetchedModelTaskType,
        getFetchedModelTaskTypeLabel,
        normalizeFetchedModelName,
        parseNewApiPricingModels,
        parseFetchedModels,
        mergeFetchedModels,
        fetchProviderModelPayload,
        fetchVectorEnginePricingModels,
        modelAlreadyExists,
        fetchProviderModels,
        syncImageGenerateResolutionOptions,
        updateAllNodeModelDropdowns,
    };
}
