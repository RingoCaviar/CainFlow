import { configureStorage, storageSettings } from '../media/object-storage.js';

const kodoRegions = {
    'cn-east-1': '华东 · 浙江', 'cn-east-2': '华东 · 浙江 2', 'cn-north-1': '华北 · 河北',
    'cn-south-1': '华南 · 广东', 'us-north-1': '北美 · 洛杉矶', 'ap-southeast-1': '亚太 · 新加坡',
    'ap-southeast-2': '亚太 · 河内', 'ap-southeast-3': '亚太 · 胡志明'
};

export function bindObjectStorage(panel, provider) {
    const root = panel.querySelector('.object-storage');
    if (!root) return;
    root.innerHTML = `
        <summary>对象存储 <span role="status"></span></summary>
        <p>使用 S3 兼容服务。运行时优先复用上游视频链接，必要时上传本地素材，并将临时读取链接交给当前供应商。私有桶需允许本站跨域 GET 和 PUT。</p>
        <label>服务预设<select name="preset">
            <option value="">自定义 S3 兼容服务</option>
            <optgroup label="七牛云 Kodo">${Object.entries(kodoRegions).map(([region, label]) =>
                '<option value="' + region + '">七牛云 · ' + label + '</option>').join('')}</optgroup>
        </select></label>
        <p data-kodo-help hidden>在七牛云「空间管理 → 空间概览」复制 S3 空间名，可能与空间名称不同。请使用该空间所属区域。</p>
        <div class="object-storage-fields">
            <label>服务地址（不含桶名）<input name="endpoint" type="url" placeholder="https://s3.us-east-1.amazonaws.com" autocomplete="off"></label>
            <label>签名区域<input name="region" placeholder="us-east-1 或 auto"></label>
            <label><span data-bucket-label>存储桶</span><input name="bucket" placeholder="my-bucket"></label>
            <label>访问方式<select name="style"><option value="path">路径式 · 域名/桶名</option><option value="virtual">虚拟主机式 · 桶名.域名</option></select></label>
            <label>目录前缀<input name="prefix"></label>
            <label>链接有效期（分钟）<input name="ttl" type="number" min="5" max="10080"></label>
            <label>Access Key ID<input name="accessKey" type="password" autocomplete="new-password"></label>
            <label>Secret Access Key<input name="secretKey" type="password" autocomplete="new-password"></label>
            <label>临时安全令牌（可选）<input name="token" type="password" autocomplete="new-password"></label>
        </div>
        <label class="provider-remember"><input type="checkbox" name="files">同时上传支持链接的对话和生图文件附件</label>
        <p>仅在此浏览器保存配置。密钥和令牌刷新后需重填。链接过期后文件仍在桶中，请设置自动清理规则。</p>
        <button type="button" class="btn btn-secondary btn-sm" data-storage-save>保存并启用</button>
        <button type="button" class="btn btn-ghost btn-sm" data-storage-clear>停用并清除配置</button>
        <output role="alert"></output>`;
    const field = name => root.querySelector('[name=' + name + ']');
    const status = root.querySelector('[role=status]');
    const error = root.querySelector('output');
    const preset = field('preset');
    function showPreset() {
        root.querySelector('[data-kodo-help]').hidden = !preset.value;
        root.querySelector('[data-bucket-label]').textContent = preset.value ? 'S3 空间名' : '存储桶';
    }
    function detectPreset() {
        const region = field('region').value.trim();
        preset.value = Object.hasOwn(kodoRegions, region) && field('endpoint').value.trim() === 'https://s3.' + region + '.qiniucs.com'
            ? region : '';
        showPreset();
    }
    preset.onchange = () => {
        field('region').value = preset.value;
        field('endpoint').value = preset.value ? 'https://s3.' + preset.value + '.qiniucs.com' : '';
        field('style').value = 'path';
        showPreset();
    };
    field('endpoint').oninput = field('region').oninput = detectPreset;
    function sync() {
        const config = storageSettings(provider);
        const values = config || { ttl: 60, prefix: 'cainflow' };
        for (const input of root.querySelectorAll('input:not([type=checkbox])')) input.value = values[input.name] ?? '';
        detectPreset();
        field('files').checked = !!values.files;
        field('style').value = values.virtual ? 'virtual' : 'path';
        status.textContent = !config ? '未启用' : config.ready ? '已启用' : '需重新填写密钥';
        error.textContent = '';
    }
    function save(input) {
        try {
            configureStorage(provider, input);
            sync();
            root.open = false;
        } catch (err) {
            error.textContent = err instanceof DOMException ? '请允许浏览器保存配置。' : err.message;
        }
    }
    root.querySelector('[data-storage-save]').onclick = () => {
        const input = { files: field('files').checked, virtual: field('style').value === 'virtual' };
        for (const item of root.querySelectorAll('input:not([type=checkbox])')) input[item.name] = item.value.trim();
        save(input);
    };
    root.querySelector('[data-storage-clear]').onclick = () => save(null);
    sync();
}
