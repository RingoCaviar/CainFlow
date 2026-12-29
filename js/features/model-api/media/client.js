import { snapshot } from '../contracts/values.js';
import { protocolCatalog } from '../protocols/catalog.js';
import {
    checkMediaRejection, mediaResponseFailure, parseMediaResponse, resolveAuthorizedTarget, sendAuthorizedRequest
} from '../execution/access.js';
import { videoTaskProgress } from '../responses/video.js';
import { videoRejection } from '../responses/video-rejection.js';
import { decodeImageResult } from '../responses/image.js';
import { buildVideoSubmission } from './generation.js';
import { createImageEncoding } from './image-plan.js';

function responseModel({ protocolId, protocol, taskType, providerModelId }) {
    return { protocolId, protocol, taskType, providerModelId };
}

function bindingVersion({ model, provider }) {
    return JSON.stringify([model.id, model.providerId, model.modelId, model.providerModelId, model.taskType,
        model.protocol, model.protocolId, model.protocolVersion, provider.id, provider.endpoint,
        provider.autoComplete, provider.connectionVersion, provider.modelAccess]);
}

// Only prepared media crosses this boundary. Storage, credentials and task persistence belong to the host.
export function createMediaClient({ transport, protocols = protocolCatalog, readImage }) {
    const pending = new WeakMap();

    function remember({ model, provider, prompt }, url, body, buildEditForm) {
        const plan = snapshot({ kind: model.taskType, body, multipart: Boolean(buildEditForm) });
        const binding = { model, provider };
        pending.set(plan, { binding, version: bindingVersion(binding), url, prompt, buildEditForm, used: false });
        return plan;
    }

    function planImage({ model, provider, prompt, settings, inputs = {}, thinking, referenceFirst, attachments = [] }) {
        if (attachments.length && (model.protocol !== 'google' ||
            attachments.some(file => !file.mimeType || (!file.data && !file.fileUri) || file.fileUri?.startsWith('file:')))) {
            throw Error('附件尚未准备好或协议不支持附件。');
        }
        const encoding = createImageEncoding({ model, provider, prompt, settings, inputs, thinking, referenceFirst }, protocols);
        return remember({ model, provider, prompt }, encoding.url, encoding.buildBody(attachments),
            encoding.edit ? encoding.buildEditForm : undefined);
    }

    function planVideo({ model, provider, prompt, inputs, settings = {}, mediaBindings }) {
        const url = protocols.mediaUrl(model, provider, 'video', 'create');
        const body = buildVideoSubmission({ model, provider, prompt, inputs, settings, mediaBindings }, protocols);
        return remember({ model, provider, prompt }, url, body);
    }

    async function send({ model, provider }, url, operation, options) {
        const response = await sendAuthorizedRequest(transport, provider, url, operation, {
            ...options, selectedProtocol: model.protocolId
        });
        if (!response.ok) checkMediaRejection(model, response, await response.text(), options.prompt);
        if (operation === 'download') return response;
        return parseMediaResponse(response, JSON.parse, model, protocols);
    }

    async function submit(plan, { signal, executionId } = {}) {
        const entry = pending.get(plan);
        if (!entry || entry.version !== bindingVersion(entry.binding)) throw Error('请求计划无效或授权已变化。');
        signal?.throwIfAborted();
        if (entry.used) throw Error('请勿重复提交同一请求。');
        // Reserve before any asynchronous work, even if the supplier never returns a receipt.
        entry.used = true;
        const { binding, buildEditForm, prompt, url } = entry;
        const { provider } = binding;
        const model = responseModel(binding.model);
        resolveAuthorizedTarget(provider, url, 'create', model.protocolId);
        let body = plan.body;
        if (buildEditForm) {
            if (!readImage) throw Error('图片编辑需要提供图片读取器。');
            body = await buildEditForm(body, value => {
                signal?.throwIfAborted();
                return readImage(value, signal);
            });
        }
        const verify = () => {
            if (entry.version !== bindingVersion(binding)) throw Error('模型配置或授权已变化。');
        };
        const result = await send({ model, provider }, url, 'create', { body, prompt, signal, executionId, verify,
            firstByteTimeoutMs: plan.kind === 'image' ? 180000 : undefined });
        if (plan.kind === 'image') {
            const image = decodeImageResult(result, model, plan.body.output_format);
            if (!image) throw mediaResponseFailure(Error('响应中没有图片。'), 200);
            return image;
        }
        const progress = videoTaskProgress(result, model.protocol);
        if (!progress.id) {
            const rejection = progress.failed && videoRejection(result, prompt);
            const failure = rejection || Error('未收到视频任务 ID，请核对原任务。');
            throw mediaResponseFailure(Object.assign(failure, { modelApiFailure: true }), 200);
        }
        return videoReceipt(progress, progress.id, result, prompt);
    }

    function videoReceipt(progress, id, result, prompt) {
        const receipt = { id, status: progress.status };
        if (progress.completed && progress.result.url) receipt.video_url = progress.result.url;
        if (progress.failed) receipt.error = videoRejection(result, prompt)?.message || '视频生成失败。';
        return receipt;
    }

    async function query(binding, id, { signal, executionId } = {}) {
        const { model, provider } = binding;
        const url = protocols.mediaUrl(model, provider, 'video', 'query', id);
        const selected = responseModel(model);
        const result = await send({ model: selected, provider }, url, 'poll', { signal, executionId });
        const progress = videoTaskProgress(result, selected.protocol, id);
        if (!progress) throw Error('视频查询返回的任务 ID 与原任务不匹配。');
        return videoReceipt(progress, id, result);
    }

    function download({ model, provider }, id, { signal, executionId } = {}) {
        const url = protocols.mediaUrl(model, provider, 'video', 'download', id);
        return send({ model, provider }, url, 'download', { signal, executionId });
    }

    return Object.freeze({ planImage, planVideo, submit, query, download });
}
