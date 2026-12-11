export const ark3dOperation = {
    id: 'ark-3d',
    label: '火山方舟 · 3D 生成',
    helpText: '输入提示词，或在自定义参数的 content 中按方舟格式传入图片。运行结果包含 3D 文件下载链接。',
    path: '/contents/generations/tasks',
    inputField: 'content',
    mediaTypes: ['image'],
    asyncTask: true,
    validateResult(payload) {
        if (typeof payload?.content?.file_url !== 'string' || !payload.content.file_url.trim()) {
            throw Object.assign(new Error('方舟 3D 任务已完成，但未返回文件下载链接。'), { failureCategory: 'provider_request_failed' });
        }
    }
};
