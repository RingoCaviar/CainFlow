import { registerProtocol } from './index.js';

export const MuseVideoProtocol = {
    id: 'muse-video', label: 'Muse Video', taskTypes: ['video'],
    videoMeta: { supportsImage: true, requiresPolling: true },
    parameters: {
        prompt: { id: 'prompt', label: '提示词', required: true, exposed: true, inputPort: true,
            portType: 'text', uiControl: 'textarea', placeholder: '描述画面和运动' },
        image_1: { id: 'image_1', label: '输入图片', inputPort: true, portType: 'image', portOnly: true, portCount: 1 },
        referenceVideoUrls: { id: 'referenceVideoUrls', label: '参考视频 URL', exposed: true,
            uiControl: 'textarea', rows: 2, placeholder: '每行一个视频 URL，建议只传一个' },
        duration: { id: 'duration', label: '时长', exposed: true, uiControl: 'select', dataType: 'string' },
        size: { id: 'size', label: '尺寸', exposed: true, uiControl: 'select', defaultValue: '1280x720',
            options: [{ value: '1280x720', label: '1280×720 (16:9)' }, { value: '720x1280', label: '720×1280 (9:16)' }] }
    }
};

registerProtocol(MuseVideoProtocol);
