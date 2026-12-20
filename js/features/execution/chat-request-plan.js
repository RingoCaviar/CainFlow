import { getOpenAIChatCapabilities } from './openai-chat-capabilities.js';
import { applyThinking, THINKING_PROFILES } from './thinking-config.js';
import { resolveProviderUrl } from './provider-request-utils.js';
import { getArkModelProtocol } from './model-compatibility-format.js';
import { checkModelFileAttachments, fileAttachmentError, googleFileAttachmentParts, modelFileMime, previewFileAttachments } from './model-file-attachments.js';

export class ChatRequestPlanError extends Error {
    constructor(code, message, details = {}) {
        super(message);
        this.name = 'ChatRequestPlanError';
        this.code = code;
        this.details = details;
    }
}

function normalizeMessages(messages) {
    if (!Array.isArray(messages)) return [];
    return messages.map((message) => ({
        role: message?.role === 'assistant' ? 'assistant' : 'user',
        content: String(message?.content || '')
    })).filter((message) => message.content.trim());
}

function normalizeMedia(media) {
    if (!Array.isArray(media)) return [];
    return media.map((item) => ({ type: String(item?.type || ''), url: String(item?.url || ''), fileId: String(item?.fileId || '') }))
        .filter((item) => item.type || item.url || item.fileId);
}

function validateMedia(media, protocol, capabilities) {
    for (const item of media) {
        if (item.type !== 'image' && !(capabilities.ark && ['audio', 'video'].includes(item.type))) {
            throw new ChatRequestPlanError('unsupported_media', `不支持的对话附件类型：${item.type || 'unknown'}`, { mediaType: item.type || 'unknown' });
        }
        if (item.type === 'image' && capabilities?.imageInput === false) {
            throw new ChatRequestPlanError('unsupported_media', '当前模型不支持图片输入', { mediaType: 'image' });
        }
        if (protocol === 'google' && !/^data:image\/.+;base64,/i.test(item.url)) {
            throw new ChatRequestPlanError('unsupported_media_source', 'Google 对话协议仅支持可内联的图片附件', { mediaType: 'image', source: item.url });
        }
        if (capabilities.ark && !item.url && !item.fileId) {
            throw new ChatRequestPlanError('unsupported_media_source', '方舟媒体附件需要资源地址或文件 ID', { mediaType: item.type });
        }
    }
}

export function isArkChatProtocol(protocol) {
    return protocol === 'ark-chat' || protocol === 'ark-responses';
}

export function resolveChatRequestTarget({ provider, model, protocol, attachments = [], searchEnabled = false }) {
    const arkProtocol = getArkModelProtocol(provider, 'chat', protocol) || protocol;
    const url = resolveProviderUrl(provider, { ...model, protocol: arkProtocol }, 'chat');
    if (isArkChatProtocol(arkProtocol)) {
        return { protocol: arkProtocol === 'ark-responses' ? 'responses' : 'openai', url, ark: true };
    }
    const target = URL.canParse(url) ? new URL(url) : null;
    if (protocol === 'openai' && target && /\/responses\/?$/.test(target.pathname)) {
        return { protocol: 'responses', url };
    }
    const official = target?.origin === 'https://api.openai.com';
    if (searchEnabled && protocol === 'openai' && target) {
        const searchModel = /^(?:gpt-5-search-api|gpt-4o(?:-mini)?-search-preview)(?:-\d{4}-\d{2}-\d{2})?$/.test(model.modelId);
        // Standard GPT models need the hosted search tool, even through a relay.
        if (!searchModel && provider.autoComplete === false && provider.responsesEndpoint) {
            const endpoint = URL.canParse(provider.responsesEndpoint) ? new URL(provider.responsesEndpoint) : null;
            if (!endpoint || !['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) {
                throw new ChatRequestPlanError('invalid_configuration', '请检查供应商的 Responses 地址。');
            }
            return { protocol: 'responses', url: endpoint.href };
        }
        if (!searchModel && provider.autoComplete !== false && (official || /^gpt-/i.test(model.modelId))
            && /\/chat\/completions\/?$/i.test(target.pathname)) {
            target.pathname = target.pathname.replace(/\/chat\/completions\/?$/i, '/responses');
            return { protocol: 'responses', url: target.href };
        }
    }
    if (protocol === 'openai' && official) {
        const profile = getOpenAIChatCapabilities({ model, provider, protocol });
        const requiresResponses = attachments.some(file => {
            const mimeType = modelFileMime(file);
            return mimeType !== 'application/pdf' && !mimeType.startsWith('image/');
        });
        if (requiresResponses || (attachments.length && profile?.chatCompletions === false)) {
            return { protocol: 'responses', url: new URL('/v1/responses', target).href };
        }
    }
    return { protocol: protocol === 'google' ? 'google' : 'openai', url };
}

const arkAudioFormats = { mpeg: 'mp3', 'x-wav': 'wav', mp4: 'm4a', 'x-m4a': 'm4a', 'x-aac': 'aac' };

function arkMediaPart({ type, url, fileId }, responses = false) {
    if (responses) {
        const source = fileId ? { file_id: fileId } : { [`${type}_url`]: url };
        return { type: `input_${type}`, ...source, ...(type === 'image' ? { detail: 'auto' } : {}) };
    }
    const field = type === 'audio' ? 'input_audio' : `${type}_url`;
    const inlineAudio = !fileId && type === 'audio' && /^data:audio\/([^;,]+);base64,([\s\S]+)$/i.exec(url);
    if (inlineAudio) {
        const [, subtype, data] = inlineAudio;
        const lowerSubtype = subtype.toLowerCase();
        return { type: field, [field]: { data, format: arkAudioFormats[lowerSubtype] || lowerSubtype } };
    }
    return { type: field, [field]: fileId ? { file_id: fileId } : { url } };
}

function buildOpenAiBody({ model, messages, systemPrompt, media, attachments, ark, systemRole = 'system' }) {
    const requestMessages = [];
    const lastUserIndex = messages.map((item) => item.role).lastIndexOf('user');
    if (systemPrompt) requestMessages.push({ role: systemRole, content: systemPrompt });
    messages.forEach((message, index) => {
        const attachHere = index === lastUserIndex && (media.length > 0 || attachments.length > 0);
        requestMessages.push({
            role: message.role,
            content: attachHere
                ? [
                    ...(message.content ? [{ type: 'text', text: message.content }] : []),
                    ...media.map(item => ark ? arkMediaPart(item) : { type: 'image_url', image_url: { url: item.url } }),
                    ...attachments.map(({ name, mimeType, data }) => {
                        const url = `data:${mimeType};base64,${data}`;
                        const type = mimeType.split('/')[0];
                        if (ark && ['audio', 'video'].includes(type)) return arkMediaPart({ type, url });
                        return mimeType.startsWith('image/') ? { type: 'image_url', image_url: { url } }
                            : { type: 'file', file: { filename: name, file_data: url } };
                    })
                ]
                : message.content
        });
    });
    return { model: model.modelId, messages: requestMessages };
}

function buildOpenAiResponsesBody({ model, messages, systemPrompt, media, attachments, ark }) {
    const lastUserIndex = messages.map(item => item.role).lastIndexOf('user');
    const imagePart = image_url => ({ type: 'input_image', image_url, detail: 'auto' });
    const input = messages.map((message, index) => index === lastUserIndex ? {
        role: 'user',
        content: [
            ...(message.content ? [{ type: 'input_text', text: message.content }] : []),
            ...media.map(item => ark ? arkMediaPart(item, true) : imagePart(item.url)),
            ...attachments.map(({ name, mimeType, data }) => {
                const fileData = `data:${mimeType};base64,${data}`;
                const type = mimeType.split('/')[0];
                if (ark && ['audio', 'video'].includes(type)) return arkMediaPart({ type, url: fileData }, true);
                return mimeType.startsWith('image/') ? imagePart(fileData)
                    : { type: 'input_file', filename: name, file_data: fileData };
            })
        ]
    } : message);
    return { model: model.modelId, store: false, input, ...(systemPrompt ? { instructions: systemPrompt } : {}) };
}

function migrateOpenAIChatParams(body) {
    const tokenLimit = body.max_output_tokens ?? body.max_tokens;
    if (body.max_completion_tokens == null && tokenLimit != null) body.max_completion_tokens = tokenLimit;
    delete body.max_output_tokens;
    delete body.max_tokens;
    if (body.reasoning_effort == null && body.reasoning?.effort != null) body.reasoning_effort = body.reasoning.effort;
    delete body.reasoning;
}

function migrateOpenAIResponsesParams(body) {
    const tokenLimit = body.max_output_tokens ?? body.max_completion_tokens ?? body.max_tokens;
    if (tokenLimit != null) body.max_output_tokens = tokenLimit;
    if (body.reasoning_effort != null && body.reasoning?.effort == null) {
        body.reasoning = { ...body.reasoning, effort: body.reasoning_effort };
    }
    if (body.verbosity != null && body.text?.verbosity == null) body.text = { ...body.text, verbosity: body.verbosity };
    if (body.response_format && body.text?.format == null) {
        const { type, json_schema } = body.response_format;
        body.text = { ...body.text, format: { type, ...json_schema } };
    }
    // These Chat Completions fields have no direct equivalent in this non-streaming request.
    for (const key of ['max_completion_tokens', 'max_tokens', 'reasoning_effort', 'verbosity', 'response_format',
        'stop', 'n', 'logprobs', 'stream_options', 'stream', 'frequency_penalty', 'presence_penalty', 'logit_bias']) delete body[key];
    if (Array.isArray(body.tools)) {
        body.tools = body.tools.map(tool => tool?.type === 'function' && tool.function
            ? { type: 'function', ...tool.function } : tool);
    }
    if (body.tool_choice?.type === 'function' && body.tool_choice.function) {
        body.tool_choice = { type: 'function', name: body.tool_choice.function.name };
    }
}

function applyOpenAIChatLimits(body, capabilities, protocol) {
    const profile = THINKING_PROFILES[capabilities.thinkingProfile];
    const responses = protocol === 'responses';
    const configuredEffort = responses ? body.reasoning?.effort : body.reasoning_effort;
    if (profile && configuredEffort != null && !profile.levels.includes(configuredEffort)) {
        throw new ChatRequestPlanError('unsupported_parameter', `${body.model} 不支持 reasoning_effort=${configuredEffort}。可用档位：${profile.levels.join('、')}。`, {
            parameter: 'reasoning_effort'
        });
    }
    if (!profile) delete body[responses ? 'reasoning' : 'reasoning_effort'];
    if (!capabilities.verbosity) {
        delete body.verbosity;
        if (responses && body.text?.verbosity != null) {
            const { verbosity, ...textConfig } = body.text;
            if (Object.keys(textConfig).length) body.text = textConfig;
            else delete body.text;
        }
    }
    if (capabilities.stop === false) delete body.stop;
    const effort = (profile ? configuredEffort : undefined) ?? capabilities.defaultEffort;
    if (effort && effort !== 'none') {
        for (const field of ['temperature', 'top_p', 'logprobs', 'top_logprobs']) delete body[field];
    }
    if (responses || (!body.tools?.length && !body.functions?.length)) return;
    if (capabilities.functionCalling === 'responses-only') {
        throw new ChatRequestPlanError('unsupported_parameter', `${body.model} 的工具调用需要 Responses API，请移除工具参数或选择支持 Chat Completions 工具调用的模型。`, {
            parameter: 'tools'
        });
    }
    if (capabilities.functionCalling === 'without-reasoning' && effort !== 'none') {
        throw new ChatRequestPlanError('unsupported_parameter', `${body.model} 在 Chat Completions 中进行工具调用时需要 reasoning_effort=none。`, {
            parameter: 'tools'
        });
    }
}

function applyChatSearch(body, protocol, url) {
    if (protocol === 'openai') {
        const host = URL.canParse(url) ? new URL(url).hostname : '';
        if (/^dashscope(?:-intl|-us)?\.aliyuncs\.com$/.test(host)) body.enable_search = true;
        else body.web_search_options ??= {};
        return;
    }
    const tools = body.tools ?? [];
    if (!Array.isArray(tools)) throw new ChatRequestPlanError('unsupported_parameter', '联网搜索需要 tools 参数为数组。');
    if (protocol === 'google') {
        if (!tools.some(tool => tool?.googleSearch || tool?.google_search)) body.tools = [...tools, { googleSearch: {} }];
        return;
    }
    const search = tools.find(tool => /^web_search(?:_preview)?(?:_\d{4}_\d{2}_\d{2})?$/.test(tool?.type));
    if (!search) {
        const tool = { type: 'web_search' };
        const options = body.web_search_options;
        if (options?.search_context_size) tool.search_context_size = options.search_context_size;
        if (options?.user_location?.approximate) tool.user_location = { ...options.user_location.approximate, type: 'approximate' };
        body.tools = [...tools, tool];
    }
    delete body.web_search_options;
    body.tool_choice ??= body.tools.length === 1 ? 'required' : { type: search?.type || 'web_search' };
}

function buildGoogleBody({ messages, systemPrompt, media, attachments }) {
    const lastUserIndex = messages.map((item) => item.role).lastIndexOf('user');
    const contents = messages.map((message, index) => ({
        role: message.role === 'assistant' ? 'model' : 'user',
        parts: [
            { text: message.content },
            ...(index === lastUserIndex ? media.map((item) => {
                const match = item.url.match(/^data:(.+?);base64,(.+)$/i);
                return { inlineData: { mimeType: match[1], data: match[2] } };
            }) : []),
            ...(index === lastUserIndex ? googleFileAttachmentParts(attachments) : [])
        ]
    }));
    const body = { contents };
    if (systemPrompt) body.systemInstruction = { parts: [{ text: systemPrompt }] };
    return body;
}

export function createChatRequestPlan({
    provider,
    model,
    protocol = model?.protocol,
    messages,
    systemPrompt = '',
    media = [],
    attachments = [],
    capabilities = {},
    searchEnabled = false,
    customParams = {},
    thinking
}) {
    if (!provider || !model) throw new ChatRequestPlanError('invalid_configuration', '缺少对话模型或 Provider 配置');
    const { protocol: effectiveProtocol, url, ark } = resolveChatRequestTarget({ provider, model, protocol, attachments, searchEnabled });
    const official = protocol === 'openai' ? getOpenAIChatCapabilities({ model, provider, protocol }) : null;
    if (official?.chatCompletions === false && effectiveProtocol !== 'responses') {
        throw new ChatRequestPlanError('unsupported_model', `${model.modelId} 仅支持 Responses API，请选择支持 Chat Completions 的对话模型。`);
    }
    const normalizedMessages = normalizeMessages(messages);
    const normalizedMedia = normalizeMedia(media);
    const hasArkAttachments = ark && (normalizedMedia.length > 0 || attachments.length > 0);
    const nativeInput = ark && customParams?.[effectiveProtocol === 'responses' ? 'input' : 'messages'];
    const hasNativeInput = Array.isArray(nativeInput) ? nativeInput.length > 0 : typeof nativeInput === 'string' && !!nativeInput.trim();
    if (!normalizedMessages.length && !hasArkAttachments && !hasNativeInput) {
        throw Object.assign(new ChatRequestPlanError('empty_messages', '请输入提问内容'), { failureCategory: 'input' });
    }
    if (hasArkAttachments && !normalizedMessages.some(message => message.role === 'user')) {
        normalizedMessages.push({ role: 'user', content: '' });
    }
    validateMedia(normalizedMedia, effectiveProtocol, {
        imageInput: capabilities.imageInput !== false && official?.imageInput !== false, ark
    });
    checkModelFileAttachments(attachments, { task: 'chat', protocol: effectiveProtocol, imageInput: capabilities.imageInput !== false && official?.imageInput !== false });
    const messageFields = effectiveProtocol === 'responses' ? ['input', 'messages'] : [effectiveProtocol === 'google' ? 'contents' : 'messages'];
    const messageField = messageFields.find(field => Object.hasOwn(customParams ?? {}, field));
    if (attachments.length && messageField) {
        throw fileAttachmentError(`自定义 ${messageField} 会覆盖已连接的文件附件，请移除该参数。`);
    }
    const bodyOptions = { model, messages: normalizedMessages, systemPrompt, media: normalizedMedia, attachments, ark, systemRole: official?.systemRole };
    const baseBody = effectiveProtocol === 'google' ? buildGoogleBody(bodyOptions)
        : effectiveProtocol === 'responses' ? buildOpenAiResponsesBody(bodyOptions) : buildOpenAiBody(bodyOptions);
    const requestBody = { ...baseBody, ...(customParams && typeof customParams === 'object' ? customParams : {}) };
    if (searchEnabled) applyChatSearch(requestBody, effectiveProtocol, url);
    if (effectiveProtocol === 'responses') {
        requestBody.model = baseBody.model;
        if (searchEnabled && !ark) {
            requestBody.instructions = [requestBody.instructions,
                '请调用 web_search 查询本次问题，依据检索结果作答并附上来源链接。若无法检索，请明确说明，不要编造实时信息。'
            ].filter(Boolean).join('\n\n');
            if (requestBody.include != null && !Array.isArray(requestBody.include)) {
                throw new ChatRequestPlanError('unsupported_parameter', '联网搜索需要 include 参数为数组。');
            }
            requestBody.include = [...new Set([...(requestBody.include ?? []), 'web_search_call.action.sources'])];
        }
        migrateOpenAIResponsesParams(requestBody);
    } else if (official) {
        requestBody.model = baseBody.model;
        migrateOpenAIChatParams(requestBody);
    }
    if (ark) {
        requestBody.model = model.modelId;
        requestBody.stream = false;
        delete requestBody.stream_options;
    }
    const thinkingProvider = effectiveProtocol === 'responses' ? { ...provider, responsesEndpoint: url } : provider;
    applyThinking(requestBody, { model, provider: thinkingProvider, task: 'chat', protocol: effectiveProtocol === 'responses' ? effectiveProtocol : protocol }, thinking);
    if (official) applyOpenAIChatLimits(requestBody, official, effectiveProtocol);
    const plan = {
        protocol: effectiveProtocol,
        method: 'POST',
        url,
        requestBody,
        searchEnabled,
        provider,
        model,
        ...(ark ? { ark: true } : {})
    };
    plan.preview = {
        protocol: effectiveProtocol,
        method: plan.method,
        url,
        contentType: 'application/json',
        provider: provider.name || provider.id || '',
        model: model.name || model.modelId || '',
        requestBody: attachments.length ? { attachments: previewFileAttachments(attachments) } : requestBody
    };
    return plan;
}

export function executeChatRequestPlan(plan, { fetchRef = fetch, headers = {}, signal } = {}) {
    if (!plan?.requestBody || !plan?.url) {
        throw new ChatRequestPlanError('invalid_plan', '对话请求计划不完整');
    }
    if (plan.ark && plan.provider?.apikey) {
        headers = new Headers(headers);
        if (!headers.has('Authorization')) headers.set('Authorization', `Bearer ${plan.provider.apikey}`);
    }
    return fetchRef('/proxy', {
        method: plan.method || 'POST',
        headers,
        body: JSON.stringify(plan.requestBody),
        signal
    });
}

export function getChatSearchNotice(payload) {
    const output = Array.isArray(payload.output) ? payload.output : [];
    const calls = output.filter(item => item?.type === 'web_search_call');
    if (calls.some(call => call.status === 'completed')) return '';
    if (calls.some(call => call.status === 'failed')) return '联网搜索失败，以下回答可能不含实时信息。';
    if (calls.some(call => !call.status && call.action?.sources?.length)) return '';
    const citations = annotations => Array.isArray(annotations) && annotations.some(note =>
        note?.type === 'url_citation' && (note.url || note.url_citation?.url));
    if (output.some(item => item?.type === 'message' && Array.isArray(item.content)
        && item.content.some(part => citations(part?.annotations)))
        || citations(payload.choices?.[0]?.message?.annotations)) return '';
    return '供应商未返回搜索记录或引用，无法确认回答是否来自实时搜索。';
}

export function readChatResponseText(payload, protocol, searchEnabled = false) {
    if (protocol === 'responses') {
        const output = Array.isArray(payload.output) ? payload.output : [];
        if (searchEnabled && (payload.error || payload.status === 'failed')) {
            throw new ChatRequestPlanError('provider_request_failed', '供应商返回联网请求失败，请检查模型和线路的搜索支持。');
        }
        return output.filter(item => item.type === 'message')
            .flatMap(item => item.content || []).map(part => typeof part === 'string' ? part
                : part.type === 'output_text' ? part.text || '' : '').join('')
            || payload.output_text
            || (searchEnabled && payload.choices?.length ? readChatResponseText(payload, 'openai') : '')
            || output.filter(item => item.type === 'transcription').flatMap(item => item.transcription || [])
                .filter(part => part.type === 'transcription_text').map(part => part.text || '').join('\n');
    }
    const content = protocol === 'google'
        ? payload.candidates?.[0]?.content?.parts?.filter(part => !part.thought).map(part => part.text || '').join('')
        : payload.choices?.[0]?.message?.content;
    return Array.isArray(content) ? content.map(part => typeof part === 'string' ? part : String(part?.text || '')).join('')
        : String(content || '');
}

export async function requestChatCompletion(plan, { fetchRef = fetch, headers = {}, signal } = {}) {
    const response = await executeChatRequestPlan(plan, { fetchRef, headers, signal });
    if (!response.ok) {
        const body = await response.text();
        const thinkingError = /reasoning|thinking/i.test(body) ? '思考参数被接口拒绝，请检查兼容方式与档位。' : '';
        const error = new ChatRequestPlanError('provider_request_failed', `${plan.model?.name || plan.model?.modelId || '对话模型'} / ${plan.provider?.name || plan.provider?.id || 'Provider'}：对话请求失败（HTTP ${response.status}）${thinkingError}`,  {
            status: response.status,
            body: body.slice(0, 2000)
        });
        throw error;
    }
    const payload = await response.json();
    const text = readChatResponseText(payload, plan.protocol, plan.searchEnabled);
    if (!text.trim()) throw new ChatRequestPlanError('empty_response', 'API 返回了空回复');
    const searchNotice = plan.searchEnabled && plan.protocol === 'responses' ? getChatSearchNotice(payload) : '';
    return { text, payload, ...(searchNotice ? { searchNotice } : {}) };
}
