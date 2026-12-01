const pngSignature = [137, 80, 78, 71, 13, 10, 26, 10];

export function seedreamEditingParameters(profile) {
    if (profile.label === '4.0') return {};
    const current = profile.label === '5.5';
    return { background: { id: 'background', label: '透明通道', exposed: true, taskTypes: ['image'],
        dataType: 'string', uiControl: 'select', options: [
            { value: '', label: current ? '默认（自动）' : '默认（不透明）' },
            ...(current ? [{ value: 'auto', label: '自动' }] : []),
            { value: 'opaque', label: '不透明' }, { value: 'transparent', label: '透明 PNG' }
        ] } };
}

function validateTransparentReference(bytes) {
    const fail = () => { throw new Error('此模型生成透明图需要一张带 Alpha 通道的 PNG 参考图。'); };
    if (bytes.length < 33 || !pngSignature.every((byte, index) => byte === bytes[index])) fail();
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const typeAt = offset => String.fromCharCode(...bytes.subarray(offset, offset + 4));
    if (view.getUint32(8) !== 13 || typeAt(12) !== 'IHDR') fail();
    const width = view.getUint32(16), height = view.getUint32(20);
    if (Math.min(width, height) <= 14 || width * height > 36_000_000 || Math.max(width, height) > 16 * Math.min(width, height)) {
        throw new Error('透明 PNG 参考图的像素或宽高比超出 Seedream 限制。');
    }
    if (bytes[25] === 4 || bytes[25] === 6) return;
    // Indexed, grayscale and RGB PNGs can represent transparency with tRNS.
    for (let offset = 33; offset + 12 <= bytes.length;) {
        const length = view.getUint32(offset), type = typeAt(offset + 4);
        if (offset + 12 + length > bytes.length || type === 'IDAT' || type === 'IEND') break;
        if (type === 'tRNS' && length > 0 && [0, 2, 3].includes(bytes[25])) return;
        offset += length + 12;
    }
    fail();
}

export function applySeedreamEditing(body, values, profile, images) {
    const background = values.background;
    if (profile.label === '4.0' || !background || body.layer_decomposition || String(values.layer_decomposition) === 'true') return;
    if (!seedreamEditingParameters(profile).background.options.some(option => option.value === background)) {
        throw new Error('所选模型不支持此透明通道模式。');
    }
    if (background === 'transparent') {
        if ((body.output_format || profile.defaultFormat) !== 'png') throw new Error('透明图的输出格式请选择 PNG。');
        if (profile.label !== '5.5') {
            if (images.length !== 1) throw new Error('此模型生成透明图需要一张带 Alpha 通道的 PNG 参考图。');
            if (!/^https?:\/\//i.test(images[0])) {
                if (!images[0].startsWith('data:image/png;base64,')) throw new Error('透明参考图必须是 PNG。');
                validateTransparentReference(Uint8Array.from(atob(images[0].slice(22)), char => char.charCodeAt(0)));
            }
        }
    }
    body.background = background;
}

export async function validateRemoteSeedreamTransparency(body, variantId, readImage, signal) {
    if (body?.background !== 'transparent' || !variantId?.startsWith('doubao-seedream-5-0-') ||
        typeof body.image !== 'string' || !/^https?:\/\//i.test(body.image)) return;
    const blob = await readImage(body.image, signal);
    if (blob.size > 30 * 1024 ** 2) throw new Error('透明 PNG 参考图超过 30 MB。');
    validateTransparentReference(new Uint8Array(await blob.arrayBuffer()));
}
