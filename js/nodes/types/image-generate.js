/**
 * 定义图片生成节点的元数据、端口配置与默认尺寸。
 */
import { FILE_ATTACHMENT_INPUT } from '../../features/execution/model-file-attachments.js';

export const imageGenerateNode = {
    type: 'ImageGenerate',
    title: '图片生成',
    cssClass: 'node-generate',
    icon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2L2 7l10 5 10-5-10-5z"/><path d="M2 17l10 5 10-5"/><path d="M2 12l10 5 10-5"/></svg>',
    inputs: [
        { name: 'style', type: 'style', label: '画面风格' },
        { name: 'prompt', type: 'text', label: '提示词输入' },
        { name: 'camera_prompt', type: 'text', label: '视角提示词' },
        { name: 'image_1', type: 'image', label: '参考图 1' },
        { name: 'image_2', type: 'image', label: '参考图 2' },
        { name: 'image_3', type: 'image', label: '参考图 3' },
        { name: 'image_4', type: 'image', label: '参考图 4' },
        { name: 'image_5', type: 'image', label: '参考图 5' },
        { name: 'mask', type: 'image', label: '遮罩' },
        FILE_ATTACHMENT_INPUT,
        { name: 'params', type: 'params', label: '自定义参数' }
    ],
    outputs: [{ name: 'image', type: 'image', label: '图片输出' }],
    capabilities: ['imageResult', 'canonicalImages', 'recoverableImageAsset', 'imageRestore'],
    defaultWidth: 410,
    minWidth: 360,
    maxWidth: 720,
    defaultHeight: 60,
    minHeight: 60,
    contentSized: true
};
