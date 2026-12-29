import { createMediaPreparation, uploadGrant } from '../model-api/index.js';
export { imageParameterConflicts, planGenerationInputs, videoParameters, buildVideoSubmission } from '../model-api/index.js';
import { requestAccess } from './provider-access.js';
import { prepareModelFileAttachments } from './model-file-attachments.js';

const preparation = createMediaPreparation();

export async function prepareImageFiles(plan, files, provider, protocol, options) {
    const { signal, fetchRef, transport, execution } = options;
    const profile = plan.profile;
    if (!profile.upload || !files.length) {
        // The saved-canvas worker has a pinned reader, but no page storage grant.
        return prepareModelFileAttachments(files, {
            task: 'image', protocol, provider: options.allowObjectStorage ? provider : undefined
        }, options);
    }
    if (protocol !== 'google') throw Error('当前协议未声明文件上传编码。');
    const result = await preparation.prepare(plan, {
        signal, execution, currentGrant: () => uploadGrant(provider, profile),
        currentVersion: id => files.find(f => f.fileImport?.id === id)?.version,
        read: async ({ index }, signal) => (await prepareModelFileAttachments([files[index]],
            { task: 'image', protocol }, { ...options, signal }))[0],
        async upload(file, target, attempt) {
            const response = await requestAccess(provider, target.url, 'upload', {
                body: file, signal: attempt.signal, attempt
            }, fetchRef, transport);
            if (!response.ok) throw Error('文件上传失败，请检查端点授权。');
            const { fileUri, expiresAt } = await response.json();
            if (typeof fileUri !== 'string' || !/^https:\/\/[^\s]+$/.test(fileUri)) throw Error('上传服务未返回有效文件引用。');
            return { value: fileUri, expiresAt };
        }
    });
    return plan.request.inputs.filter(i => i.role === 'attachment').map(({ id, source }) => {
        const { name, mimeType, size } = files[source.index];
        return { name, mimeType, size, fileUri: result.get(id) };
    });
}
