/**
 * 节点轻量中文别名词表与统一搜索匹配逻辑，供节点选择器与命令面板共用。
 */

export const NODE_SEARCH_ALIASES = Object.freeze({
    ImageGenerate: Object.freeze(['生图', '绘图', '出图', '文生图', '图生图', 'AI生图', '画图']),
    BatchSweep: Object.freeze(['批量矩阵实验', '矩阵实验', '模型对比', '参数实验']),
    ImageImport: Object.freeze(['导图', '上传', '导入', '素材', '原图', '文件导入', '参考图']),
    ImageCompare: Object.freeze(['对比', '比对', '前后对比', 'AB对比']),
    ImageMerge: Object.freeze(['拼图', '合并图片', '多图拼接', '网格拼图']),
    ImageResize: Object.freeze(['缩放', '裁剪', '调整尺寸', '改尺寸', '分辨率']),
    ColorReset: Object.freeze(['调色', '校色', '白平衡', '色彩校正', '去偏色']),
    ImagePreview: Object.freeze(['预览', '看图', '查看', '展示']),
    ImageSave: Object.freeze(['导出', '保存', '存图', '下载']),
    ECommerceImageSet: Object.freeze(['套图', '电商', '商品套图', '详情页', '主图']),
    ProductRetouch: Object.freeze(['精修', '修图', '产品精修', '溶图', '商业修图']),
    VideoGenerate: Object.freeze(['视频', '生视频', '文生视频', '图生视频', '动画']),
    VisualStyle: Object.freeze(['风格', '画风', '视觉风格', '参考风格']),
    CameraControl: Object.freeze(['视角', '镜头', '机位', '运镜', '构图', '相机']),
    CustomParams: Object.freeze(['参数', '自定义', '扩展参数', 'JSON参数']),
    TextChat: Object.freeze(['对话', '聊天', '大模型', 'LLM', '提示词优化', '润色', '扩写']),
    ArkInference: Object.freeze(['方舟', '推理', '结构化', 'JSON推理']),
    Text: Object.freeze(['文本', '提示词', 'Prompt', '文字', '输入文本']),
    TextMerge: Object.freeze(['合并文本', '拼接文本', '文本拼接', '串联']),
    TextSplit: Object.freeze(['分割文本', '拆分文本', '文本拆分', '分行'])
});

export function getNodeSearchAliases(type) {
    return NODE_SEARCH_ALIASES[type] || [];
}

export function matchNodeSearchQuery(node, rawQuery) {
    const tokens = String(rawQuery || '').trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    if (!tokens.length) return true;
    const aliases = Array.isArray(node?.aliases) ? node.aliases : getNodeSearchAliases(node?.type);
    const haystack = `${node?.title || ''} ${node?.type || ''} ${aliases.join(' ')} ${node?.matchLabel || ''}`.toLocaleLowerCase();
    return tokens.every(token => haystack.includes(token));
}
