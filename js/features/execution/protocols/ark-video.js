import { registerProtocol } from './index.js';

const useProviderDefault = { value: '', label: '随模型默认' };
const options = (values) => [useProviderDefault, ...values.map(value => ({ value, label: value }))];
const booleanOptions = [useProviderDefault, { value: 'true', label: '开启' }, { value: 'false', label: '关闭' }];

export const ArkVideoProtocol = {
    id: 'ark-video',
    label: '火山方舟 · 视频生成',
    taskTypes: ['video'],
    helpText: '调用方舟原生视频任务接口，支持模型 ID 或推理接入点 ID，以及首尾帧和图像、视频、音频参考。',
    requestEncoding: 'json',
    createPath: '/contents/generations/tasks',
    queryPath: '/contents/generations/tasks/{{taskId}}',
    authentication: { location: 'header', field: 'Authorization', template: 'Bearer {apikey}' },
    videoMeta: { supportsImage: true, requiresPolling: true },
    parameters: {
        prompt: { id: 'prompt', label: '提示词', exposed: true, inputPort: true, portType: 'text', uiControl: 'textarea', placeholder: '描述视频内容，或提供参考素材' },
        image_1: { id: 'image_1', label: '首帧', inputPort: true, portType: 'image', portOnly: true, mediaRole: 'first_frame' },
        image_2: { id: 'image_2', label: '尾帧', inputPort: true, portType: 'image', portOnly: true, mediaRole: 'last_frame' },
        referenceImages: { id: 'referenceImages', label: '参考图', inputPort: true, portType: 'image', portOnly: true, portCount: 30, mediaRole: 'reference_image' },
        referenceVideoUrls: { id: 'referenceVideoUrls', label: '参考视频 URL', exposed: true, uiControl: 'textarea', rows: 2, placeholder: '每行一个公网 URL 或 asset:// 素材 ID' },
        referenceAudioUrls: { id: 'referenceAudioUrls', label: '参考音频 URL', exposed: true, uiControl: 'textarea', rows: 2, placeholder: '每行一个公网 URL 或 asset:// 素材 ID' },
        ratio: { id: 'ratio', label: '宽高比', exposed: true, uiControl: 'select', options: options(['adaptive', '16:9', '4:3', '1:1', '3:4', '9:16', '21:9']) },
        resolution: { id: 'resolution', label: '分辨率', exposed: true, uiControl: 'select', options: [...options(['480p', '720p', '1080p']), { value: '4k', label: '4K' }] },
        output_format: { id: 'output_format', label: '视频格式', exposed: true, uiControl: 'select', options: options(['mp4', 'mov']) },
        duration: { id: 'duration', label: '时长（秒）', exposed: true, uiControl: 'number', dataType: 'number', placeholder: '留空随模型默认，-1 由模型决定' },
        seed: { id: 'seed', label: '随机种子', exposed: true, uiControl: 'number', dataType: 'number', placeholder: '留空随模型默认' },
        camera_fixed: { id: 'camera_fixed', label: '固定镜头', exposed: true, uiControl: 'select', dataType: 'boolean', options: booleanOptions },
        generate_audio: { id: 'generate_audio', label: '生成音频', exposed: true, uiControl: 'select', dataType: 'boolean', options: booleanOptions },
        watermark: { id: 'watermark', label: '水印', exposed: true, uiControl: 'select', dataType: 'boolean', options: booleanOptions }
    },
    asyncTask: {
        taskIdPath: 'id',
        statusPath: 'status',
        completedStatuses: ['succeeded'],
        failedStatuses: ['failed', 'cancelled', 'expired'],
        resultPath: 'content.video_url'
    }
};

registerProtocol(ArkVideoProtocol);
