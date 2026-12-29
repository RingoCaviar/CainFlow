import { klingAdapters, klingTemplate, encodeKling } from './kling-video.js';

// The editor and the encoder use the same published capability limits.
const seedance = {
    '2-0-260128': { family: 20, resolutions: ['480p', '720p', '1080p', '4k'] },
    '2-0-fast-260128': { family: 20, resolutions: ['480p', '720p'] },
    '2-0-mini-260615': { family: 20, resolutions: ['480p', '720p'] },
    '2-5-260628': { family: 25, resolutions: ['480p', '720p', '1080p', '4k'], limits: [30, 10, 10], draft: true },
    '2-5-flash-261115': { family: 25, resolutions: ['480p', '720p'], limits: [10, 5, 5] },
    '2-6-261215': { family: 26, resolutions: ['720p', '1080p', '4k'], limits: [30, 10, 10] },
    '2-6-flash-261215': { family: 26, resolutions: ['480p', '720p', '1080p'], limits: [10, 5, 5] }
};
const ratios = ['adaptive', '16:9', '4:3', '1:1', '3:4', '9:16', '21:9'];
const sizes = ['1280x720', '720x1280'];
const range = max => Array.from({ length: max - 3 }, (_, i) => i + 4);

export function videoTemplate(adapter, modelId) {
    if (klingAdapters.includes(adapter)) return klingTemplate(adapter, modelId);
    if (adapter === 'muse-video') {
        return { sizes, seconds: range(30), video: modelId === 'muse-video-2.0',
            matched: ['muse-video', 'muse-video-2.0'].includes(modelId) };
    }
    if (adapter !== 'ark-video') return null;
    const key = String(modelId).match(/^doubao-seedance-(.+)$/)?.[1];
    if (!Object.hasOwn(seedance, key)) return { matched: false };
    const spec = seedance[key];
    return { ...spec, matched: true, ratios, seconds: spec.family === 20 ? range(15) : [-1, ...range(30)] };
}

// Only local validation messages and fixed hints may cross the original-file privacy boundary.
class VideoInputError extends Error {}

function ensure(ok, message) {
    if (!ok) throw new VideoInputError(message);
}

export function videoParameterHint(error) {
    if (error instanceof VideoInputError) return error.message;
    const field = error?.param ?? error?.parameter ?? error?.field;
    const message = typeof error?.message === 'string' ? error.message.slice(0, 512) : '';
    if (!field && !/invalid|not valid|unsupported|not support|out of range|must be|exceed|不支持|无效|超出|超过|必须|范围/i.test(message)) return '';
    const parameter = field || message;
    if (typeof parameter !== 'string') return '';
    if (/\bduration\b|时长/i.test(parameter) || /^seconds$/i.test(field) || /\bseconds (?:must be|is invalid)\b/i.test(message)) {
        return '请检查视频时长，尝试缩短时长或使用模型默认值。';
    }
    if (/\bresolution\b|分辨率/i.test(parameter)) return '请检查视频分辨率，选择当前模型支持的分辨率。';
    if (/\b(aspect[ _])?ratio\b|宽高比|画面比例/i.test(parameter)) return '请检查视频比例，使用首尾帧时可尝试自适应比例。';
    return '';
}

const present = value => value !== '' && value !== undefined && value !== null;
function integer(value, name) {
    ensure((typeof value === 'number' || typeof value === 'string' && /^-?\d+$/.test(value))
        && Number.isSafeInteger(Number(value)), name + '必须是整数。');
    return Number(value);
}

function mediaUrl(value, type) {
    if (type === 'image' && /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/i.test(value)) return value;
    let url;
    try { url = new URL(value); } catch { /* report without echoing a signed URL */ }
    ensure(url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password,
        '请提供有效的媒体 URL，图片也可使用 PNG、JPEG 或 WebP 数据。');
    return value;
}

function referenceValue(input) {
    const { type, source } = input;
    if (source.kind === 'file' && ['[已连接视频]', '[已连接音频]'].includes(source.value)) return source.value;
    if (type === 'audio' && source.kind === 'inline' && /^data:audio\/(mpeg|wav);base64,[A-Za-z0-9+/]+=*$/i.test(source.value)) {
        return source.value;
    }
    return mediaUrl(source.value, type);
}

function flag(value, key) {
    ensure([true, false, 'true', 'false'].includes(value), key + ' 必须为布尔值。');
    return value === true || value === 'true';
}

function muse(spec, model, prompt, inputs, params) {
    ensure(spec.video || [...prompt].length <= 4000, 'Muse Video 提示词不能超过 4000 字。');
    const size = params.size || spec.sizes[0];
    ensure(spec.sizes.includes(size), 'Muse 仅支持 1280×720 和 720×1280。');
    ensure(!params.resolution || params.resolution === '720p', 'Muse 仅支持 720p。');
    const seconds = integer(String(present(params.duration) ? params.duration : '4').replace(/s$/, ''), '时长');
    ensure(spec.seconds.includes(seconds), 'Muse 时长必须为 4–30 秒。');
    const body = { model, prompt, seconds: String(seconds), size };
    const images = inputs.filter(i => i.type === 'image');
    ensure(images.length <= 1 && !images.some(i => i.role === 'lastFrame'), 'Muse 只能传一张图片，不能指定尾帧。');
    if (images.length) body.input_reference = mediaUrl(images[0].source.value, 'image');
    const videos = inputs.filter(i => i.type === 'video');
    ensure(!inputs.some(i => i.type === 'audio') && (!videos.length || spec.video), '该 Muse 模型不支持当前参考素材。');
    if (videos.length) body.reference_videos = videos.map(referenceValue);
    if (params.resolution) body.resolution = params.resolution;
    return body;
}

function ark(spec, model, prompt, inputs, p) {
    const byRole = role => inputs.filter(i => i.role === role);
    const first = byRole('firstFrame').length, last = byRole('lastFrame').length;
    const images = byRole('reference').length, videos = byRole('referenceVideo').length, audio = byRole('referenceAudio').length;
    ensure(first <= 1 && last <= first, '首帧、尾帧各限一张，尾帧需要首帧。');
    ensure(!first || !(images + videos + audio), '首尾帧不能与参考图、视频或音频混用。');
    const [maxImages, maxVideos, maxAudio] = spec.limits || [9, 3, 3];
    ensure(images <= maxImages && videos <= maxVideos && audio <= maxAudio, '参考素材超过当前模型数量限制。');
    ensure(!audio || spec.limits || images || videos, '当前模型的参考音频需要同时提供参考图或视频。');
    const roles = { firstFrame: 'first_frame', lastFrame: 'last_frame', reference: 'reference_image',
        referenceVideo: 'reference_video', referenceAudio: 'reference_audio' };
    const content = [{ type: 'text', text: prompt }];
    for (const input of inputs) {
        const type = input.type + '_url';
        ensure(Object.hasOwn(roles, input.role), '不支持此素材类型。');
        content.push({ type, role: roles[input.role], [type]: { url: referenceValue(input) } });
    }
    const body = { model, content };
    for (const key of ['generate_audio', 'watermark', 'return_last_frame', 'draft']) {
        if (present(p[key])) body[key] = flag(p[key], key);
    }
    if (audio) {
        ensure(body.generate_audio !== false, '使用参考音频时必须开启生成音频。');
        body.generate_audio = true;
    }
    if (present(p.duration)) {
        body.duration = integer(p.duration, '时长');
        ensure(spec.seconds.includes(body.duration), '当前模型不支持该时长，请重新选择。');
    }
    if (present(p.execution_expires_after)) {
        const expiry = integer(p.execution_expires_after, '任务过期时间');
        ensure(expiry >= 3600 && expiry <= 259200, '任务过期时间应为 3600–259200 秒。');
        body.execution_expires_after = expiry;
    }
    if (present(p.seed)) {
        body.seed = integer(p.seed, '种子');
        ensure(body.seed >= -1 && body.seed <= 2 ** 32 - 1, '种子应为 -1 到 4294967295 之间的整数。');
    }
    if (p.resolution) {
        ensure(spec.resolutions.includes(p.resolution), '当前模型不支持该分辨率。');
        body.resolution = p.resolution;
    }
    if (present(p.draft)) {
        ensure(spec.draft, '当前模型不支持样片参数。');
        if (body.draft) {
            ensure(!p.resolution || p.resolution === '480p', '样片仅支持 480p。');
            body.resolution = '480p';
        }
    }
    if (p.ratio || first) {
        body.ratio = p.ratio || 'adaptive';
        ensure(ratios.includes(body.ratio), '不支持该视频比例。');
    }
    if (p.output_format) {
        ensure(spec.family === 25 && ['mp4', 'mov'].includes(p.output_format), '当前模型不支持该输出格式。');
        body.output_format = p.output_format;
    }
    const task = p.omni_reference_task_type;
    if (task) {
        ensure(spec.family !== 20 && ['auto', 'reference', 'edit', 'extend'].includes(task), '当前模型不支持该参考任务。');
        body.omni_reference_task_type = task;
        if (['edit', 'extend'].includes(task)) {
            ensure(videos && (!p.ratio || p.ratio === 'adaptive'), '编辑或延长需要参考视频，比例只能自适应。');
            body.ratio = 'adaptive';
            if (task === 'edit') {
                ensure(body.duration === undefined || body.duration === -1, '视频编辑时长只能由模型决定。');
                body.duration = -1;
            }
        }
    }
    if (present(p.web_search) && flag(p.web_search, 'web_search')) {
        ensure(spec.family !== 26, '当前模型不支持联网搜索。');
        body.tools = [{ type: 'web_search' }];
    }
    return body;
}

export function encodeVideoTemplate(model, plan, params, custom = {}) {
    const spec = videoTemplate(model.protocol, model.modelId);
    if (!spec) return null;
    ensure(spec.matched, spec.error || '请检查模型 ID 与视频协议是否匹配，Seedance 需要完整日期后缀。');
    const { prompt, inputs } = plan.request;
    ensure(spec.promptOptional || prompt?.trim(), '请输入视频提示词。');
    const supported = spec.fields || (spec.family
        ? ['ratio', 'duration', 'resolution', 'seed', 'generate_audio', 'watermark', 'draft', 'output_format',
            'return_last_frame', 'web_search', 'omni_reference_task_type', 'execution_expires_after']
        : ['size', 'duration', 'resolution']);
    for (const key of Object.keys(custom || {})) {
        ensure(supported.includes(key), '该视频模板不支持此自定义参数，请检查参数节点。');
        ensure(!present(params[key]) || String(params[key]) === String(custom[key]), '自定义参数与节点设置冲突：' + key);
    }
    for (const key of Object.keys(params)) {
        if (present(params[key]) && !supported.includes(key) &&
            !['prompt', 'systemPrompt', 'referenceVideoUrls', 'referenceAudioUrls'].includes(key)) {
            throw Error('当前视频模板不支持保存的参数：' + key + '，请检查协议与草稿。');
        }
    }
    const values = { ...params, ...custom };
    if (spec.kling) return encodeKling(spec, model.modelId, prompt?.trim(), inputs, values,
        { ensure, integer, referenceValue, present });
    return (spec.family ? ark : muse)(spec, model.modelId, prompt.trim(), inputs, values);
}
