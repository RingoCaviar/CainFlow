export const batchSweepNode = {
    type: 'BatchSweep',
    title: '批量实验',
    cssClass: 'node-batch-sweep',
    icon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg>',
    inputs: [{ name: 'prompt', type: 'text', label: '提示词输入', multiple: true }, { name: 'referenceImages', type: 'image', label: '共同参考图', multiple: true }],
    outputs: [{ name: 'image', type: 'image', label: '已确认图片' }],
    capabilities: ['imageResult', 'canonicalImages', 'recoverableImageAsset', 'imageRestore'],
    defaultWidth: 360,
    minWidth: 300,
    defaultHeight: 124,
    minHeight: 100
};
