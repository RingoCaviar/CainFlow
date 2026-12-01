export function seedreamGroupParameters(profile) {
    if (profile.label !== '4.0') return {};
    function select(id, label, choices) {
        return { id, label, exposed: true, taskTypes: ['image'], uiControl: 'select', dataType: 'string',
            options: [{ value: '', label: '默认' }, ...choices.map(([value, label]) => ({ value, label }))] };
    }
    return {
        sequential_image_generation: select('sequential_image_generation', '单次请求的生图模式', [['auto', '自动组图'], ['disabled', '单图']]),
        max_images: { id: 'max_images', label: '每次组图最多张数', taskTypes: ['image'], exposed: true,
            dataType: 'number', uiControl: 'number', min: 1, max: 15, omitIfEmpty: true },
        stream: select('stream', '流式返回', [['true', '开启'], ['false', '关闭']])
    };
}

export function applySeedreamGroups(body, values, profile) {
    if (profile.label !== '4.0') return;
    const mode = values.sequential_image_generation;
    if (mode) {
        if (!['auto', 'disabled'].includes(mode)) throw new Error('请选择自动组图或单图。');
        body.sequential_image_generation = mode;
    }
    const limit = values.max_images;
    if (mode === 'auto' && limit != null && limit !== '') {
        const n = Number(limit);
        if (!['string', 'number'].includes(typeof limit) || !Number.isInteger(n) || n < 1 || n > 15) throw new Error('每次组图最多张数须为 1–15 的整数。');
        body.sequential_image_generation_options = { max_images: n };
    }
    if (values.stream != null && values.stream !== '') {
        if (![true, false, 'true', 'false'].includes(values.stream)) throw new Error('请指定有效的流式返回开关。');
        body.stream = String(values.stream) === 'true';
    }
}

export function isSeedreamMultiResult(values = {}) {
    return values.sequential_image_generation === 'auto' || String(values.stream) === 'true' || String(values.layer_decomposition) === 'true';
}
