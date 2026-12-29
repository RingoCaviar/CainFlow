import { playableReference, storeReference } from '../media/object-storage.js';
import { isOriginalFileUrl } from '../workflow/file-import.js';

const asList = value => [value].flat().filter(Boolean);
const identity = (provider, id, key) => JSON.stringify([
    provider.id, provider.endpoint, provider.connectionVersion, id, key
]);

// Keep signed links only within this execution context, never on serialized nodes.
export function createVideoReferences({ readMediaAsset, blobToDataUrl, fetchRef, refreshLink, uploadVideo = storeReference }) {
    const links = new Map();
    function remember(provider, { videoId, videoAssetKey, videoUrl }) {
        if (!videoId || !videoAssetKey || !/^https?:\/\//i.test(videoUrl)) return;
        const key = identity(provider, videoId, videoAssetKey);
        if (links.size >= 64) links.delete(links.keys().next().value);
        links.set(key, { url: videoUrl, until: Date.now() + 300000 });
    }

    async function read(item, type, signal) {
        let blob;
        if (item.assetKey) blob = await readMediaAsset(item.assetKey);
        else if (item.fileImport && isOriginalFileUrl(item.url)) {
            const response = await fetchRef(item.url, { signal, redirect: 'error' });
            if (response.ok) {
                blob = await response.blob();
                if (!blob.type && item.mimeType) blob = blob.slice(0, blob.size, item.mimeType);
            }
        }
        signal?.throwIfAborted();
        if (!blob?.size || !blob.type.startsWith(type + '/')) {
            throw Error(type === 'audio' ? '参考音频不可用，请重新导入。' : '参考视频不可用，请重新导入或恢复上游结果。');
        }
        return blob;
    }

    async function resolveVideo(options, item, signal) {
        const { provider, progress } = options;
        const key = identity(provider, item.id, item.assetKey);
        const cached = links.get(key);
        if (cached?.until > Date.now()
            && await playableReference(fetchRef, cached.url, signal)) return cached.url;
        links.delete(key);
        if (item.id && refreshLink) {
            progress?.('正在刷新上游视频链接…');
            let url;
            try { url = await refreshLink(options, item, signal); }
            catch { signal?.throwIfAborted(); }
            if (url && await playableReference(fetchRef, url, signal)) {
                remember(provider, { videoId: item.id, videoAssetKey: item.assetKey, videoUrl: url });
                return url;
            }
        }
        progress?.('正在准备本地参考视频…');
        const blob = await read(item, 'video', signal);
        progress?.('正在验证或上传参考视频…');
        return uploadVideo(provider, blob, signal);
    }

    async function prepare(options, signal, encode) {
        const { inputs } = options;
        const videos = asList(inputs.video), sounds = asList(inputs.audio);
        if (!videos.length && !sounds.length) return encode(options);
        // Validate role combinations, counts and model settings before any upload.
        encode({ ...options, preview: true });
        const mediaBindings = { audio: [], video: [] };
        for (const item of sounds) {
            const blob = await read(item, 'audio', signal);
            const mime = { 'audio/mpeg': 'audio/mpeg', 'audio/mp3': 'audio/mpeg',
                'audio/wav': 'audio/wav', 'audio/x-wav': 'audio/wav' }[blob.type];
            if (!mime) throw Error('参考音频请使用 MP3 或 WAV。');
            if (blob.size > 15 * 1024 * 1024) throw Error('参考音频超过 15 MB，请缩短或使用音频 URL。');
            mediaBindings.audio.push(await blobToDataUrl(blob.slice(0, blob.size, mime)));
        }
        for (const item of videos) {
            signal?.throwIfAborted();
            mediaBindings.video.push(await resolveVideo(options, item, signal));
        }
        signal?.throwIfAborted();
        const body = encode({ ...options, mediaBindings });
        if (sounds.length && new Blob([JSON.stringify(body)]).size > 64 * 1024 * 1024) {
            throw Error('视频请求超过 64 MB，请减少参考素材或改用 URL。');
        }
        return body;
    }
    return { prepare, remember };
}
