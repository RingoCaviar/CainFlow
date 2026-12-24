/**
 * 维护模型兼容格式的统一注册表，作为设置页、节点 UI 与执行层的单一来源。
 */
import { getAllProtocols, getProtocol } from './protocols/index.js';
import { ARK_INFERENCE_OPERATIONS } from './ark-inference.js';

const MODEL_PROTOCOLS = Object.freeze({
    ...Object.fromEntries(Object.entries(ARK_INFERENCE_OPERATIONS).map(([id, operation]) => [id, {
        id, label: operation.label, defaultTaskTypes: ['inference'], helpText: operation.helpText
    }])),
    responses: Object.freeze({
        id: 'responses', label: 'OpenAI Responses', defaultTaskTypes: ['chat'],
        helpText: '使用部署绑定的 Responses 端点。附件、搜索与思考档位由模型能力配置决定。'
    }),
    'ark-chat': Object.freeze({
        id: 'ark-chat', label: '火山方舟 Chat Completions', defaultTaskTypes: ['chat'],
        helpText: '调用方舟 /api/v3/chat/completions。可使用模型 ID、推理接入点 ID 或供应商配置的别名。'
    }),
    'ark-responses': Object.freeze({
        id: 'ark-responses', label: '火山方舟 Responses', defaultTaskTypes: ['chat'],
        helpText: '调用方舟 /api/v3/responses。按模型能力接收文本、图片、视频、音频和文件。'
    }),
    'ark-video': Object.freeze({
        id: 'ark-video', label: '火山方舟视频生成', defaultTaskTypes: ['video'],
        helpText: '在方舟 /api/v3/contents/generations/tasks 提交视频生成任务并查询结果。'
    }),
    seedream: Object.freeze({
        id: 'seedream', label: '火山方舟 Seedream', defaultTaskTypes: ['image'],
        helpText: '调用方舟 /api/v3/images/generations。可使用任意模型 ID，已知版本用于预填参数。'
    }),
    'openlux-seedream': Object.freeze({
        id: 'openlux-seedream', label: 'OpenLux Seedream', defaultTaskTypes: ['image'],
        helpText: '调用 OpenLux /v1/images/generations。请求体只含 Seedream 字段，不发送 quality 和 n。模型号用文档中的完整 ID，例如 doubao-seedream-5-5-261028。'
    }),
    google: Object.freeze({
        id: 'google',
        label: 'Google / Gemini',
        defaultTaskTypes: ['chat', 'image'],
        helpText: 'Google / Gemini 格式会走 generateContent，请求体按 Gemini 协议构造。'
    }),
    openai: Object.freeze({
        id: 'openai',
        label: 'OpenAI 兼容',
        defaultTaskTypes: ['chat', 'image'],
        helpText: 'OpenAI 兼容格式会按模型用途，分别走 /chat/completions 或 /images/generations；生图节点有参考图输入时自动改走 /images/edits。'
    }),
    'newapi-image-async': Object.freeze({
        id: 'newapi-image-async',
        label: 'NEW API 异步图片',
        defaultTaskTypes: ['image'],
        helpText: 'NEW API 原生异步图片模式会提交到 /v1/videos，并通过 /v1/videos/{id} 轮询任务；最终图片会从 image_url、url 或兼容字段 video_url 中读取。'
    }),
    'async-video-api': Object.freeze({
        id: 'async-video-api',
        label: '6789中转视频',
        defaultTaskTypes: ['video'],
        helpText: '6789中转视频接口会创建异步视频任务，并通过 /v1/videos/{taskId} 查询结果。'
    }),
    'api6789-seedance': Object.freeze({
        id: 'api6789-seedance',
        label: '6789 Seedance',
        defaultTaskTypes: ['video'],
        helpText: '6789 Seedance 会创建到 /v1/videos，并通过 /v1/videos/{taskId} 轮询任务；成功时返回 file 或 download_url。',
        videoMeta: Object.freeze({
            statusText: '6789 Seedance',
            supportsEnhancePrompt: false,
            supportsUpsample: false,
            note: '支持 seedance2.0、seedance2.0fast、seedance2.0mini 与 seedance2.5 的文生视频和参考图视频。'
        })
    }),
    ttapi: Object.freeze({
        id: 'ttapi',
        label: 'TTAPI Gemini',
        defaultTaskTypes: ['image'],
        helpText: 'TTAPI Gemini 生图会走 /gemini/image/generate，请求头使用 TT-API-KEY，请求体包含 prompt、model、refer_images、aspect_ratio、image_size、google_search 与 image_search。'
    }),
    'ttapi-openai': Object.freeze({
        id: 'ttapi-openai',
        label: 'TTAPI OpenAI',
        defaultTaskTypes: ['image'],
        helpText: 'TTAPI OpenAI 会走 /v1/images/generations；有参考图输入时改走 /v1/images/edits。请求头使用 TT-API-KEY；生成请求体包含 prompt、model、background、moderation、n、quality、size 等参数，编辑请求体会发送 images、prompt、model、mask 等字段。'
    }),
    'veo-unified': Object.freeze({
        id: 'veo-unified',
        label: 'VEO 视频 · 统一格式',
        defaultTaskTypes: ['video'],
        helpText: '统一格式会创建到 /v1/video/create，并通过 /v1/video/query 轮询结果。',
        videoMeta: Object.freeze({
            statusText: '统一格式',
            supportsEnhancePrompt: true,
            supportsUpsample: true,
            note: '统一格式会走 /v1/video/create 与 /v1/video/query，支持 enhance_prompt、enable_upsample 等参数。'
        })
    }),
    'veo-openai': Object.freeze({
        id: 'veo-openai',
        label: 'VEO 视频 · OpenAI 格式',
        defaultTaskTypes: ['video'],
        helpText: 'OpenAI 视频格式会创建到 /v1/videos，并通过 /v1/videos/{id} 轮询，最终从 /v1/videos/{id}/content 下载视频。',
        videoMeta: Object.freeze({
            statusText: 'OpenAI 视频格式',
            supportsEnhancePrompt: false,
            supportsUpsample: false,
            note: 'OpenAI 视频格式会走 /v1/videos、/v1/videos/{id} 与 /content，参数按 OpenAI 视频兼容格式发送。'
        })
    }),
    'doubao-video': Object.freeze({
        id: 'doubao-video',
        label: '豆包视频',
        defaultTaskTypes: ['video'],
        helpText: '豆包视频生成会创建到 /volc/v1/contents/generations/tasks，并通过 /volc/v1/contents/generations/tasks/{id} 轮询任务状态。参数按文档作为顶层字段发送，图片通过 content 中的 role 区分首帧、尾帧与参考图。',
        videoMeta: Object.freeze({
            statusText: '豆包视频生成',
            supportsEnhancePrompt: false,
            supportsUpsample: false,
            note: '豆包视频生成会走 /volc/v1/contents/generations/tasks 创建任务，再通过 /volc/v1/contents/generations/tasks/{id} 查询状态；分辨率、宽高比、时长等参数按文档作为顶层字段发送。'
        })
    })
});

export const MODEL_PROTOCOL_IDS = Object.freeze(Object.keys(MODEL_PROTOCOLS));

function getRegisteredProtocolOverride(protocol = '') {
    const registeredProtocol = getProtocol(protocol);
    if (!registeredProtocol) return null;

    const taskTypes = Array.isArray(registeredProtocol.taskTypes)
        ? registeredProtocol.taskTypes.filter(Boolean)
        : [];

    return {
        label: registeredProtocol.label || '',
        taskTypes,
        videoMeta: registeredProtocol.videoMeta || null
    };
}

export function isKnownModelProtocol(protocol = '') {
    return Object.prototype.hasOwnProperty.call(MODEL_PROTOCOLS, protocol) || Boolean(getProtocol(protocol));
}

export function getModelProtocolConfig(protocol = '') {
    const baseConfig = MODEL_PROTOCOLS[protocol] || null;
    if (!baseConfig) {
        const registered = getRegisteredProtocolOverride(protocol);
        if (!registered) return null;
        return {
            id: protocol,
            label: registered.label || protocol,
            defaultTaskTypes: registered.taskTypes,
            videoMeta: registered.videoMeta || null,
            helpText: getProtocol(protocol)?.helpText || ''
        };
    }

    const registeredOverride = getRegisteredProtocolOverride(protocol);
    if (!registeredOverride) return baseConfig;

    return {
        ...baseConfig,
        label: registeredOverride.label || baseConfig.label,
        defaultTaskTypes: registeredOverride.taskTypes.length
            ? registeredOverride.taskTypes
            : baseConfig.defaultTaskTypes,
        videoMeta: registeredOverride.videoMeta || baseConfig.videoMeta
    };
}

export function getModelProtocolHelpText(protocol = '', fallback = '') {
    return getModelProtocolConfig(protocol)?.helpText || fallback;
}

export function getVideoProtocolOptionMeta(protocol = '') {
    return getModelProtocolConfig(protocol)?.videoMeta || {
        statusText: 'OpenAI 视频格式',
        supportsEnhancePrompt: false,
        supportsUpsample: false,
        note: 'OpenAI 视频格式会走 /v1/videos、/v1/videos/{id} 与 /content，参数按 OpenAI 视频兼容格式发送。'
    };
}

export function getProtocolSelectOptions(taskType = '') {
    const ids = [...new Set([...MODEL_PROTOCOL_IDS, ...getProtocolSelectOptionsFromRegistry(taskType).map((option) => option.value)])];
    return ids
        .map((id) => getModelProtocolConfig(id))
        .filter((config) => !taskType || config.defaultTaskTypes.includes(taskType))
        .map((config) => ({
            value: config.id,
            label: config.label
        }));
}

function getProtocolSelectOptionsFromRegistry(taskType = '') {
    return getAllProtocols()
        .filter((protocol) => !taskType || protocol.taskTypes?.includes(taskType))
        .map((protocol) => ({ value: protocol.id, label: protocol.label || protocol.id }));
}
