// URL-only JSON variant. A preset denotes an aspect and a tier, not the
// pixel dimensions of the multipart encoder. Never resize explicit pixels.
const sizes = {
    '1K': { '1:1': '1024x1024', '4:3': '1152x864', '3:4': '864x1152', '16:9': '1424x800',
        '9:16': '800x1424', '3:2': '1248x832', '2:3': '832x1248', '21:9': '1568x672' },
    '2K': { '1:1': '2048x2048', '4:3': '2368x1776', '3:4': '1776x2368', '16:9': '2816x1584',
        '9:16': '1584x2816', '3:2': '2496x1664', '2:3': '1664x2496', '21:9': '3136x1344' }
};
const allowed = new Set(Object.values(sizes).flatMap(Object.values));

export function encodeUrlImage(model, { prompt, resolution, aspect, pixels, images, mask, parameters = {} }) {
    if (mask) throw Error('所选协议不支持遮罩，请移除遮罩或切换协议。');
    const body = { model, prompt, n: 1 };
    if (pixels) {
        const size = Object.hasOwn(sizes, resolution) ? sizes[resolution][aspect || '1:1'] : pixels;
        if (!allowed.has(size)) throw Error('所选协议不支持此尺寸，请选择 1K 或 2K 及支持的宽高比。');
        body.size = size;
    }
    if (images.length > 10) throw Error('当前协议按文档建议最多发送 10 张 URL 参考图，请减少参考图。');
    for (const value of images) {
        const url = URL.canParse(value) && new URL(value);
        if (!url || !/^https?:\/\//i.test(value) || url.username || url.password) {
            throw Error('所选协议仅接受已获授权的 HTTP(S) 参考图链接，不会上传本机图片。');
        }
    }
    if (images.length) body.image = images.length === 1 ? images[0] : images;
    for (const [key, options] of Object.entries({ response_format: ['url', 'b64_json'], output_format: ['jpeg', 'png'] })) {
        const value = parameters[key];
        if (value == null || value === '' || value === 'auto') continue;
        if (!options.includes(value)) throw Error('所选协议不支持此图片返回格式。');
        body[key] = value;
    }
    return body;
}
