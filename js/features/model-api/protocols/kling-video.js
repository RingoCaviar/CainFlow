export const klingAdapters = ['kling-text', 'kling-image', 'kling-omni', 'kling-motion'];

const flash = 'kling-video-v4-flash';
const standard = ['kling-v2-5-turbo', 'kling-v2-6', 'kling-v3', 'kling-video-v4', flash, 'kling-video-v4.5-preview'];
const omniModels = ['kling-video-o1', 'kling-v3-omni', flash];
const motionModels = ['kling-v2-6', 'kling-v3'];
const ratios = ['16:9', '9:16', '1:1'];
const labels = { std: '标准', pro: '高品质', '4k': '4K', on: '开启', off: '关闭', yes: '保留', no: '移除',
    image: '跟随图片（视频最长 10 秒）', video: '跟随视频（最长 30 秒）', adaptive: '自适应',
    feature: '参考生成', base: '编辑原视频', sdr: 'SDR', hdr: 'HDR', intelligence: '智能分镜' };

function select(id, label, values, defaultValue = '') {
    const options = values.map(value => ({ value, label: id === 'duration' ? value + ' 秒' : labels[value] || value }));
    if (!defaultValue) options.unshift({ value: '', label: '随模型默认' });
    return { id, label, options, defaultValue, exposed: true, uiControl: 'select', dataType: 'string' };
}

function photo(id, label, portCount = 1) {
    return { id, label, portCount, inputPort: true, portType: 'image', portOnly: true };
}

export function klingTemplate(adapter, model) {
    const omni = adapter === 'kling-omni', motion = adapter === 'kling-motion';
    const supportsImage = adapter !== 'kling-text';
    const models = motion ? motionModels : omni ? omniModels : standard;
    const matched = models.includes(model);
    const v4 = model === 'kling-video-v4', isFlash = model === flash;
    const preview = model === 'kling-video-v4.5-preview';
    const v3 = model === 'kling-v3' || model === 'kling-v3-omni';
    const maxVideos = motion ? 1 : v4 || isFlash ? 5 : omni ? 1 : 0;
    const maxImages = omni ? (isFlash ? 10 : 7) : motion ? 1 : supportsImage ? 2 : 0;
    const parameters = {
        prompt: { id: 'prompt', label: '提示词', inputPort: true, portType: 'text', exposed: true,
            required: !motion, uiControl: 'textarea', placeholder: motion ? '可选，描述场景或运镜' : '描述画面和运动' }
    };
    if (supportsImage) parameters.image_1 = photo('image_1', motion ? '人物图片' : '首帧');
    if (supportsImage && !motion) parameters.image_2 = photo('image_2', '尾帧');
    if (omni) parameters.referenceImages = photo('referenceImages', '参考图', maxImages);
    if (maxVideos) parameters.referenceVideoUrls = { id: 'referenceVideoUrls', label: '参考视频 URL',
        exposed: true, uiControl: 'textarea', rows: 2,
        placeholder: motion ? '一个 MP4 或 MOV 地址' : '每行一个公网 URL，最多 ' + maxVideos + ' 个' };
    if (motion) {
        parameters.character_orientation = select('character_orientation', '人物朝向', ['video', 'image'], 'video');
        parameters.keep_original_sound = select('keep_original_sound', '原视频声音', ['yes', 'no']);
    } else {
        const max = preview ? 45 : v4 ? 30 : isFlash ? 20 : v3 ? 15 : 0;
        const seconds = max ? Array.from({ length: max - 2 }, (_, i) => String(i + 3)) : ['5', '10'];
        parameters.duration = select('duration', '时长', seconds, '5');
        if (!supportsImage || omni) {
            const extra = preview ? ['21:9', '4:3', '3:4', 'adaptive']
                : isFlash && omni ? ['21:9', 'adaptive'] : v4 || isFlash ? ['21:9'] : [];
            parameters.ratio = select('ratio', '画面比例', [...ratios, ...extra]);
        }
        if (v4) parameters.dynamic_range = select('dynamic_range', '动态范围', ['sdr', 'hdr']);
        if (omni && !isFlash) parameters.refer_type = select('refer_type', '参考视频用途', ['feature', 'base']);
        if (v3 || model === 'kling-v2-6') parameters.sound = select('sound', '生成声音', ['off', 'on']);
        if (!omni) {
            parameters.negative_prompt = { id: 'negative_prompt', label: '负面提示词', exposed: true, uiControl: 'textarea', rows: 2 };
            if (v3) parameters.shot_type = select('shot_type', '多镜头', ['intelligence']);
        }
    }
    if (preview || v4 || (isFlash && !omni)) {
        const values = preview ? ['1080p', '480p'] : v4 ? ['1080p', '720p', '4k'] : ['720p'];
        parameters.resolution = select('resolution', '分辨率', values, values[0]);
    } else {
        const modes = isFlash ? ['std'] : v3 && !motion ? ['std', 'pro', '4k'] : ['std', 'pro'];
        parameters.mode = select('mode', '生成模式', modes, omni && !isFlash ? 'pro' : 'std');
    }
    const fields = Object.keys(parameters).filter(key => !parameters[key].inputPort && key !== 'referenceVideoUrls');
    return { kling: true, matched, supportsImage, promptOptional: motion, omni, motion, v4, isFlash,
        parameters, fields, maxImages, maxVideos, video: maxVideos > 0,
        error: matched ? '' : '当前可灵协议支持的模型 ID 为 ' + models.join('、') + '。' };
}

export function encodeKling(spec, model, prompt, inputs, params, { ensure, integer, referenceValue, present }) {
    const { motion, omni, v4, isFlash, parameters } = spec;
    const body = { model };
    if (prompt) body.prompt = prompt;
    for (const field of spec.fields) {
        const control = parameters[field];
        let value = present(params[field]) ? params[field] : control.defaultValue;
        if (!present(value)) continue;
        if (field === 'duration') value = String(integer(value, '时长'));
        ensure(typeof value === 'string' && (!control.options || control.options.some(item => item.value === value)),
            '当前可灵模型不支持所选' + control.label + '。');
        if (field === 'shot_type') body.multi_shot = true;
        if (field === 'duration') value = Number(value);
        if (field !== 'refer_type') body[field === 'ratio' ? 'aspect_ratio' : field] = value;
    }
    const negative = body.negative_prompt || '';
    if (v4 || isFlash) {
        const text = prompt + negative;
        const ascii = text.replace(/[^\x00-\x7F]/g, '').length;
        ensure(ascii * 11 + ([...text].length - ascii) * 26 <= 286000, '可灵提示词过长，请缩短提示词。');
    } else ensure([...(prompt || '')].length <= 2500 && [...negative].length <= 2500, '可灵提示词不能超过 2500 字。');
    ensure(body.dynamic_range !== 'hdr' || body.resolution !== '720p', 'HDR 仅支持 1080p 或 4K。');
    ensure(model !== 'kling-v2-6' || body.sound !== 'on' || body.mode === 'pro', '可灵 2.6 生成声音需要高品质模式。');

    const images = inputs.filter(i => i.type === 'image');
    const videos = inputs.filter(i => i.type === 'video');
    ensure(images.length + videos.length === inputs.length && videos.length <= spec.maxVideos,
        '当前可灵模型不支持此参考素材类型或数量。');
    const first = images.filter(i => i.role === 'firstFrame');
    const last = images.filter(i => i.role === 'lastFrame');
    const refs = images.filter(i => i.role === 'reference');
    ensure(images.length <= spec.maxImages && first.length + last.length + refs.length === images.length &&
        (omni || !refs.length), '请检查可灵图片输入端口与图片数量。');
    ensure(first.length <= 1 && last.length <= first.length, '首尾帧各限一张，尾帧需要首帧。');
    if (spec.supportsImage && !omni) ensure(first.length, motion ? '请连接人物图片。' : '可灵图生视频需要首帧。');

    function imageValue(item) {
        const value = referenceValue(item);
        if (/^https?:/i.test(value)) {
            ensure(!motion || /\.(jpe?g|png)$/i.test(new URL(value).pathname), '人物图片 URL 需要 JPG、JPEG 或 PNG 后缀。');
            return value;
        }
        const match = /^data:image\/(?:jpeg|png);base64,(.+)$/i.exec(value);
        ensure(match && match[1].length * 3 / 4 - (match[1].match(/=*$/)[0].length) <= 10 * 1024 * 1024,
            '可灵图片须为不超过 10 MB 的 JPEG 或 PNG。');
        return motion ? value : match[1];
    }
    if (motion) {
        ensure(videos.length === 1, '动作控制需要一个参考视频。');
        body.image_url = imageValue(first[0]);
        body.video_url = referenceValue(videos[0]);
        ensure(videos[0].source.kind === 'file' || /\.(mp4|mov)$/i.test(new URL(body.video_url).pathname),
            '动作控制的参考视频 URL 需要 MP4 或 MOV 后缀。');
        return body;
    }
    const edit = params.refer_type === 'base';
    ensure(!params.refer_type || videos.length, '请选择参考视频后再指定视频用途。');
    if (omni) {
        ensure(!edit || !first.length, '编辑原视频时不能指定首尾帧。');
        ensure(!videos.length || edit || body.sound !== 'on', '使用参考视频生成时不能开启声音。');
        if (!isFlash) {
            ensure(!videos.length || images.length <= 4, '带视频时最多使用 4 张图片。');
            ensure(!last.length || !refs.length, '首尾帧不能与参考图同时使用。');
        }
        if (images.length) body.image_list = [...first, ...last, ...refs].map(item => ({
            image_url: imageValue(item),
            ...(item.role !== 'reference' && { type: item.role === 'firstFrame' ? 'first_frame' : 'end_frame' })
        }));
        if (edit) delete body.duration;
    } else if (first.length) {
        body.image = imageValue(first[0]);
        if (last.length) body.image_tail = imageValue(last[0]);
    }
    if (videos.length) body.video_list = videos.map(item => ({
        video_url: referenceValue(item), refer_type: edit ? 'base' : 'feature'
    }));
    return body;
}

// OpenLux returns top-level failures as well as native nested Kling task replies.
export function decodeKling(result) {
    const data = result?.data;
    const failed = result?.status === 'failed' || (result?.code != null && Number(result.code) !== 0);
    const status = failed ? 'failed' : data?.task_status;
    const videos = data?.task_result?.videos;
    return {
        id: data?.task_id ?? (failed ? result.id : undefined),
        status: status === 'succeed' ? 'succeeded' : status,
        video_url: status === 'succeed' && Array.isArray(videos) ? videos[0]?.url : undefined,
        error: result?.error || data?.task_status_msg || result?.message,
        code: result?.code, request_id: result?.request_id
    };
}
