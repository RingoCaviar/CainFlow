// Tool controls are shared by node previews and the reference-copy editor.
const tools = [
    ['pen', '画笔', 'P', 'M12 20h9 M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z'],
    ['eraser', '橡皮擦', 'E', 'M8 20h13 M8 20l-5-5a2 2 0 0 1 0-3l9-9a2 2 0 0 1 3 0l6 6a2 2 0 0 1 0 3l-8 8 M7 8l10 10'],
    ['picker', '吸管', 'I', 'M15 9l5-5 M13 7l4 4 M14 8L4 18v2h2l10-10 M15 5l2-2a3 3 0 0 1 4 4l-2 2'],
    ['text', '文字', 'T', 'M4 7V4h16v3 M12 4v16 M8 20h8'],
    ['line', '直线', 'L', 'M5 19 19 5'],
    ['arrow', '箭头', 'A', 'M5 19 19 5 M7 5h12v12'],
    ['rect', '矩形', 'R', 'M3 5h18v14H3z'],
    ['circle', '圆形', 'C', 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0'],
    ['mask', '局部重绘', 'M', 'M3 7V5a2 2 0 0 1 2-2h2 M17 3h2a2 2 0 0 1 2 2v2 M21 17v2a2 2 0 0 1-2 2h-2 M7 21H5a2 2 0 0 1-2-2v-2 M12 5Q12 12 19 12Q12 12 12 19Q12 12 5 12Q12 12 12 5Z']
];

export const painterShortcuts = new Map(tools.map(([id, , key]) => [key.toLowerCase(), id]));

function icon(path) {
    return `<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>`;
}

function slider(id, label, min = 1) {
    return `<label class="painter-range">${label}<input type="range" id="painter-${id}" min="${min}" max="100" value="100" aria-label="${label}">
        <output for="painter-${id}">100%</output></label>`;
}

function settings() {
    return `<div class="painter-settings" role="group" aria-label="工具参数">
        <label data-for="eraser">擦除
            <select id="painter-erase-mode"><option value="alpha">擦成透明</option><option value="ink">仅涂鸦</option></select>
        </label>
        <div data-for="mask" class="painter-segment">
            <button type="button" id="painter-mask-add" aria-pressed="true">涂抹</button>
            <button type="button" id="painter-mask-erase" aria-pressed="false">擦除</button>
        </div>
        <label data-for="rect circle">样式
            <select id="painter-shape-style">
                <option value="stroke">仅描边</option><option value="fill">仅填充</option><option value="both">描边和填充</option>
            </select>
        </label>
        <label data-for="text">字号 <input type="number" id="painter-font-size" min="1" max="1024" value="32"> px</label>
        <label data-for="color"><span id="painter-color-name">颜色</span><input type="color" id="painter-color" value="#22d3ee"></label>
        <div data-for="width" class="painter-width">
            <span id="painter-width-name">大小</span>
            <input type="range" id="painter-size-slider" class="painter-size-slider" min="1" max="1024" value="4" aria-label="画笔大小">
            <input type="number" id="painter-size-value" min="1" max="1024" value="4" aria-label="像素大小"> px
        </div>
        <div data-for="pen eraser">${slider('hardness', '硬度', 0)}</div>
        <div data-for="opacity">${slider('opacity', '不透明度')}</div>
        <label data-for="fill">填充<input type="color" id="painter-fill-color" value="#f59e0b"></label>
        <div data-for="fill">${slider('fill-opacity', '填充不透明度')}</div>
        <span class="painter-hint" data-for="text">点击添加文字，拖动已有文字可移动</span>
        <span class="painter-hint" data-for="picker">点击图片取色，自动返回绘制工具</span>
        <span class="painter-hint" data-for="mask">红色为重绘区域。原图接「输入」作为首张参考图，遮罩接「遮罩」</span>
    </div>`;
}

function actions() {
    return `<div class="painter-actions" role="group" aria-label="图片编辑操作">
        <button type="button" class="painter-btn" id="painter-undo" title="撤销 (Ctrl+Z)" aria-label="撤销" disabled>${icon('M3 7v6h6 M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13')}</button>
        <button type="button" class="painter-btn" id="painter-redo" title="重做 (Ctrl+Shift+Z)" aria-label="重做" disabled>${icon('M21 7v6h-6 M3 17a9 9 0 0 1 9-9 9 9 0 0 1 6 2.3l3 2.7')}</button>
        <div class="painter-save-group">
            <button type="button" class="painter-btn painter-btn-save" id="painter-save" title="应用到当前 (Ctrl+S)" aria-label="确认编辑">应用到当前</button>
            <button type="button" class="painter-btn painter-btn-save" id="painter-save-more" aria-label="选择保存位置" aria-controls="painter-save-options" aria-expanded="false">${icon('m6 9 6 6 6-6')}</button>
            <div id="painter-save-options" hidden>
                <button type="button" id="painter-save-current">应用到当前</button>
                <button type="button" id="painter-save-copy">应用到新节点</button>
            </div>
        </div>
        <button type="button" class="painter-btn painter-btn-save" id="painter-save-mask" title="将遮罩输出为新节点 (Ctrl+S)" hidden>导出遮罩</button>
        <button type="button" class="painter-btn" id="painter-cancel" title="取消并退出 (Esc)" aria-label="取消编辑">${icon('M6 18 18 6 M6 6l12 12')}</button>
    </div>`;
}

export function painterMarkup() {
    const swatches = [
        ['青色', '#22d3ee'], ['红色', '#ef4444'], ['绿色', '#10b981'],
        ['橙色', '#f59e0b'], ['白色', '#ffffff'], ['黑色', '#000000']
    ];
    return `<div class="painter-body">
        <div class="painter-toolbar-left" role="group" aria-label="绘制工具">
            <div class="painter-tools">
                ${tools.map(([id, label, key, path]) => `<button type="button" class="painter-tool-btn" data-tool="${id}"
                    title="${label} (${key})" aria-label="${label}" aria-pressed="false">${icon(path)}${id === 'mask' ? '重绘' : label}</button>`).join('')}
            </div>
            <div class="painter-colors" role="group" aria-label="画笔颜色">
                ${swatches.map(([label, color]) => `<button type="button" class="painter-color-swatch"
                    data-color="${color}" style="background: ${color}" aria-label="${label}" aria-pressed="false"></button>`).join('')}
                <button type="button" class="painter-color-swatch painter-color-custom-btn" id="painter-custom-color" title="自定义颜色" aria-label="自定义颜色" aria-expanded="false" aria-controls="color-picker-panel"></button>
            </div>
        </div>
        <div class="painter-workspace">
            <div class="painter-top">
                <strong id="painter-active-name"></strong>
                ${settings()}
                ${actions()}
            </div>
            <div class="painter-canvas-container">
                <img class="painter-layer painter-source" alt="" draggable="false" crossorigin="anonymous">
                <canvas class="painter-layer" id="painter-canvas"></canvas>
                <canvas class="painter-layer painter-draft" aria-hidden="true"></canvas>
                <div class="painter-cursor" hidden></div>
                <div class="painter-type" hidden>
                    <textarea id="painter-text" aria-label="输入文字" spellcheck="false" rows="1" wrap="off"></textarea>
                </div>
                <div class="painter-type-actions" hidden>
                    <button type="button" class="painter-btn" id="painter-text-move" aria-label="移动文字" title="拖动或按方向键移动">${icon('M12 2v20 M2 12h20 M8 6l4-4 4 4 M8 18l4 4 4-4 M6 8l-4 4 4 4 M18 8l4 4-4 4')}</button>
                    <button type="button" class="painter-btn" id="painter-text-apply" aria-label="确认文字" title="确认文字 (Ctrl+Enter)">${icon('m4 12 5 5 11-11')}</button>
                </div>
            </div>
        </div>
        <div class="painter-color-panel" id="color-picker-panel" role="group" aria-label="自定义颜色">
            <canvas id="hue-wheel" class="painter-hue-canvas" role="slider" tabindex="0" aria-label="色相" aria-valuemin="0" aria-valuemax="359" aria-valuenow="190"></canvas>
            <div class="painter-hsb-controls">
                <div class="hsb-slider-group">
                    <label for="s-slider">饱和度 <span id="s-val">100%</span></label>
                    <input type="range" id="s-slider" class="hsb-slider" min="0" max="100" value="100">
                </div>
                <div class="hsb-slider-group">
                    <label for="b-slider">亮度 <span id="b-val">100%</span></label>
                    <input type="range" id="b-slider" class="hsb-slider" min="0" max="100" value="100">
                </div>
                <div class="painter-color-preview-row">
                    <div class="color-preview-box" id="color-preview" aria-hidden="true"></div>
                    <input type="text" class="color-hex-input" id="color-hex" aria-label="颜色值" value="#22d3ee" readonly>
                </div>
            </div>
        </div>
    </div>`;
}

export function bindPalette(overlay, windowRef, setColor) {
    let hsb_h = 190;
    let hsb_s = 85;
    let hsb_b = 93;
    const pickerPanel = overlay.querySelector('#color-picker-panel');
    const hueWheel = overlay.querySelector('#hue-wheel');
    const sSlider = overlay.querySelector('#s-slider');
    const bSlider = overlay.querySelector('#b-slider');
    const previewBox = overlay.querySelector('#color-preview');
    const hexInput = overlay.querySelector('#color-hex');
    const customSwatch = overlay.querySelector('#painter-custom-color');
    const swatches = overlay.querySelectorAll('.painter-color-swatch');
    function selectSwatch(selected) {
        for (const swatch of swatches) {
            swatch.classList.toggle('active', swatch === selected);
            if (swatch !== customSwatch) swatch.setAttribute('aria-pressed', String(swatch === selected));
        }
    }

    function hsbToHex(h, s, b) {
        b /= 100;
        s /= 100;
        const k = (n) => (n + h / 60) % 6;
        const f = (n) => b * (1 - s * Math.max(0, Math.min(k(n), 4 - k(n), 1)));
        const toHex = (x) => Math.round(x * 255).toString(16).padStart(2, '0');
        return `#${toHex(f(5))}${toHex(f(3))}${toHex(f(1))}`;
    }

    function updateColorFromHSB() {
        const hex = hsbToHex(hsb_h, hsb_s, hsb_b);
        setColor(hex);
        previewBox.style.background = hex;
        hexInput.value = hex.toUpperCase();
        customSwatch.style.background = hex;
        selectSwatch(customSwatch);

        hueWheel.setAttribute('aria-valuenow', String(Math.floor(hsb_h)));
        overlay.querySelector('#s-val').textContent = `${Math.round(hsb_s)}%`;
        overlay.querySelector('#b-val').textContent = `${Math.round(hsb_b)}%`;
    }

    function initHueWheel() {
        hueWheel.width = 160;
        hueWheel.height = 160;
        const hctx = hueWheel.getContext('2d');
        const cx = 80;
        const cy = 80;
        const r = 70;

        for (let angle = 0; angle < 360; angle++) {
            const start = (angle * Math.PI) / 180;
            const end = ((angle + 2) * Math.PI) / 180;
            hctx.beginPath();
            hctx.moveTo(cx, cy);
            hctx.arc(cx, cy, r, start, end);
            hctx.fillStyle = `hsl(${angle}, 100%, 50%)`;
            hctx.fill();
        }

        hctx.globalCompositeOperation = 'destination-out';
        hctx.beginPath();
        hctx.arc(cx, cy, r - 15, 0, Math.PI * 2);
        hctx.fill();
        hctx.globalCompositeOperation = 'source-over';
    }

    let release;
    hueWheel.addEventListener('mousedown', (e) => {
        const pick = (ev) => {
            const rect = hueWheel.getBoundingClientRect();
            const x = ev.clientX - rect.left - rect.width / 2;
            const y = ev.clientY - rect.top - rect.height / 2;
            hsb_h = (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
            updateColorFromHSB();
        };
        const onMove = (ev) => pick(ev);
        const onUp = () => {
            windowRef.removeEventListener('mousemove', onMove);
            windowRef.removeEventListener('mouseup', onUp);
        };
        windowRef.addEventListener('mousemove', onMove);
        windowRef.addEventListener('mouseup', onUp);
        release = onUp;
        pick(e);
    });

    hueWheel.addEventListener('keydown', (event) => {
        const steps = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1, PageUp: 15, PageDown: -15 };
        if (event.key === 'Home') hsb_h = 0;
        else if (event.key === 'End') hsb_h = 359;
        else if (Object.hasOwn(steps, event.key)) hsb_h = Math.min(359, Math.max(0, hsb_h + steps[event.key]));
        else return;
        event.preventDefault();
        updateColorFromHSB();
    });

    sSlider.addEventListener('input', (e) => {
        hsb_s = parseInt(e.target.value, 10);
        updateColorFromHSB();
    });
    bSlider.addEventListener('input', (e) => {
        hsb_b = parseInt(e.target.value, 10);
        updateColorFromHSB();
    });

    function setColorPanelOpen(open) {
        pickerPanel.classList.toggle('active', open);
        customSwatch.setAttribute('aria-expanded', String(open));
        if (open) {
            initHueWheel();
            updateColorFromHSB();
        }
    }

    customSwatch.addEventListener('click', (event) => {
        event.stopPropagation();
        const open = !pickerPanel.classList.contains('active');
        setColorPanelOpen(open);
        if (open && event.detail === 0) hueWheel.focus({ preventScroll: true });
    });

    overlay.addEventListener('click', (e) => {
        if (!pickerPanel.contains(e.target) && e.target !== customSwatch) {
            setColorPanelOpen(false);
        }
    });
    for (const swatch of swatches) {
        if (swatch === customSwatch) continue;
        swatch.addEventListener('click', () => {
            setColor(swatch.dataset.color);
            selectSwatch(swatch);
        });
    }

    return {
        sync(color) {
            selectSwatch([...swatches].find(button => button.dataset.color === color));
        },
        close() {
            if (!pickerPanel.classList.contains('active')) return false;
            setColorPanelOpen(false);
            customSwatch.focus({ preventScroll: true });
            return true;
        },
        dispose() { release?.(); }
    };
}
