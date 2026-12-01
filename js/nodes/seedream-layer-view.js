function boundingRect(layer, width, height) {
    if (layer.z_index === 0) return [0, 0, 100, 100];
    const { absolute, normalized } = layer.bounding_box || {};
    if (Array.isArray(absolute) && absolute.length === 4 && width > 0 && height > 0) {
        return absolute.map((value, i) => 100 * value / (i % 2 ? height : width));
    }
    if (Array.isArray(normalized) && normalized.length === 4) return normalized.map(value => value / 10);
    return null;
}

export function createSeedreamLayerView({ documentRef, metadata, index, readOriginalAt, choose, extract, showToast }) {
    if (!Number.isInteger(metadata?.[index]?.z_index)) return null;
    let start = index;
    while (start > 0 && metadata[start]?.z_index > 0) start--;
    let end = start + 1;
    while (end < metadata.length && metadata[end]?.z_index > 0) end++;
    const group = metadata.slice(start, end);
    if (group[0]?.z_index !== 0) return null;
    const element = (tag, text) => {
        const el = documentRef.createElement(tag);
        if (text != null) el.textContent = text;
        return el;
    };
    function button(label, action) {
        const el = element('button', label);
        el.type = 'button';
        el.dataset.nodeReadAction = 'true';
        el.addEventListener('click', event => { event.stopPropagation(); void action(); });
        return el;
    }
    let dialog;
    function close() { dialog?.close(); dialog?.remove(); dialog = null; }
    function open() {
        if (dialog?.open) return;
        dialog = element('dialog');
        const active = dialog;
        dialog.className = 'seedream-layer-dialog';
        dialog.setAttribute('aria-label', '图层与文字识别');
        const header = element('header');
        header.append(element('h2', '图层与文字识别'), button('关闭', close));
        const body = element('div');
        body.className = 'seedream-layer-body';
        const stage = element('div');
        stage.className = 'seedream-layer-composite';
        stage.setAttribute('aria-label', '按图层顺序合成的预览');
        const details = element('section');
        const select = element('select');
        select.setAttribute('aria-label', '查看图层');
        const sources = new Map();
        const sourceAt = i => {
            if (!sources.has(i)) sources.set(i, readOriginalAt(start + i));
            return sources.get(i);
        };
        const label = item => item.z_index ? `图层 ${item.z_index} · ${item.name || '未命名'}` : (item.name || '底图');
        for (const [i, item] of group.entries()) {
            const option = element('option', label(item)); option.value = String(i); select.append(option);
        }
        select.value = String(index - start);
        const info = element('div');
        async function copy(text) {
            try { await documentRef.defaultView.navigator.clipboard.writeText(text); showToast('文字已复制', 'success'); }
            catch { showToast('无法访问剪贴板，可选中并复制文字。', 'warning'); }
        }
        function download(url, filename) {
            const anchor = element('a');
            anchor.href = url; anchor.download = filename; documentRef.body.append(anchor); anchor.click(); anchor.remove();
        }
        function update() {
            const i = Number(select.value), layer = group[i], recognition = layer.text_recognition;
            info.replaceChildren();
            if (layer.description) info.append(element('p', layer.description));
            const actions = element('div'); actions.className = 'image-result-actions';
            actions.append(button('选为节点结果', async () => { close(); await choose(start + i); }),
                button('导出此图', async () => {
                    try {
                        const image = await sourceAt(i);
                        if (!image) throw Error();
                        download(image, 'layer-' + layer.z_index + (/^data:image\/jpeg/i.test(image) ? '.jpg' : '.png'));
                    } catch { showToast('此图层的本地原图无法读取。', 'warning'); }
                }));
            if (extract) actions.append(button('作为独立素材', () => {
                try { extract(start + i, label(layer)); close(); }
                catch (error) { showToast(error.message || '无法创建图层素材。', 'warning'); }
            }));
            info.append(actions);
            if (!recognition) {
                info.append(element('p', !layer.layerOcrRequested ? '此批次未请求文字识别。' :
                    group.some(item => item.text_recognition?.text) ? '此图层未返回规整文字。' : '本次拆层未识别出规整文字。'));
                return;
            }
            const text = element('pre', recognition.text || '此图层未识别出规整文字。');
            text.className = 'seedream-ocr-text';
            info.append(text);
            const styles = element('details');
            styles.append(element('summary', '行坐标与文字样式'), element('pre', JSON.stringify(recognition.lines || [], null, 2)));
            info.append(styles);
            const ocrActions = element('div'); ocrActions.className = 'image-result-actions';
            ocrActions.append(button('复制文字', () => copy(recognition.text || '')),
                button('导出 OCR JSON', () => {
                    const url = URL.createObjectURL(new Blob([JSON.stringify(recognition, null, 2)], { type: 'application/json' }));
                    download(url, 'layer-' + layer.z_index + '-ocr.json');
                    setTimeout(() => URL.revokeObjectURL(url), 1000);
                }));
            info.append(ocrActions);
        }
        details.append(select, info); select.addEventListener('change', update); update();
        body.append(stage, details); dialog.append(header, body); documentRef.body.append(dialog);
        dialog.addEventListener('close', () => { active.remove(); if (dialog === active) dialog = null; }, { once: true });
        dialog.showModal();
        async function compose() {
            const base = element('img');
            base.alt = label(group[0]); base.src = await sourceAt(0); await base.decode();
            if (dialog !== active) return;
            const [declaredWidth, declaredHeight] = String(group[0].size || '').split('x').map(Number);
            const width = declaredWidth || base.naturalWidth, height = declaredHeight || base.naturalHeight;
            stage.style.aspectRatio = `${width} / ${height}`;
            stage.append(base);
            for (let i = 1; i < group.length; i++) {
                const layer = group[i], rect = boundingRect(layer, width, height);
                if (!rect || !rect.every(Number.isFinite)) throw new Error('缺少有效的图层边界框。');
                const [left, top, right, bottom] = rect;
                const img = element('img'); img.alt = label(layer); img.src = await sourceAt(i);
                if (dialog !== active) return;
                Object.assign(img.style, { left: left + '%', top: top + '%', width: (right-left) + '%', height: (bottom-top) + '%' });
                stage.append(img);
            }
        }
        void compose().catch(() => { if (dialog === active) stage.replaceChildren(element('p', '无法还原完整预览，请检查图层位置及本地原图。')); });
    }
    const trigger = button('图层与文字识别', open);
    trigger.className = 'seedream-layer-open';
    return { trigger, close };
}
