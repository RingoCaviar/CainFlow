import { isWebPage } from '../workflow/web-original-files.js';
import { configureStorage, forgetStorageKey, storageSettings } from '../media/object-storage.js';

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
        ${isWebPage() ? '<label class="provider-remember"><input type="checkbox" name="remember" checked>在此浏览器记住密钥 <small>共用设备请取消勾选后保存。</small></label>' : ''}
        <p data-storage-hint></p>
        <p>链接过期后文件仍在桶中，请设置自动清理规则。</p>
        <button type="button" class="btn btn-secondary btn-sm" data-storage-save>保存并启用</button>
        <button type="button" class="btn btn-ghost btn-sm" data-storage-forget hidden>清除密钥</button>
        <button type="button" class="btn btn-ghost btn-sm" data-storage-clear>停用并清除配置</button>
        <output role="alert"></output>`;
    const field = name => root.querySelector('[name=' + name + ']');
    const status = root.querySelector('[role=status]');
    const error = root.querySelector('output');
    const preset = field('preset');
    const remember = field('remember');
    const forget = root.querySelector('[data-storage-forget]');
    const hint = root.querySelector('[data-storage-hint]');
    let saved;
    function updateHint() {
        let same = false;
        try { same = saved?.ready && new URL(field('endpoint').value).origin === saved.endpoint; } catch { /* Incomplete address. */ }
        for (const name of ['accessKey', 'secretKey', 'token']) {
            field(name).placeholder = same && (name !== 'token' || saved.temporary) ? '已设置，留空保留' : '';
        }
        hint.textContent = saved?.ready && !same ? '服务地址已更换，请重新填写密钥。'
            : same ? '凭据全部留空可保留原密钥。更换时请填写完整的一组凭据。'
                : '密钥与工作流分开保存，临时凭据过期后需要更新。';
    }
    function showPreset() {
        root.querySelector('[data-kodo-help]').hidden = !preset.value;
        root.querySelector('[data-bucket-label]').textContent = preset.value ? 'S3 空间名' : '存储桶';
    }
    function detectPreset() {
        const region = field('region').value.trim();
        preset.value = Object.hasOwn(kodoRegions, region) && field('endpoint').value.trim() === 'https://s3.' + region + '.qiniucs.com'
            ? region : '';
        showPreset();
        updateHint();
    }
    preset.onchange = () => {
        field('region').value = preset.value;
        field('endpoint').value = preset.value ? 'https://s3.' + preset.value + '.qiniucs.com' : '';
        field('style').value = 'path';
        showPreset();
        updateHint();
    };
    field('endpoint').oninput = field('region').oninput = detectPreset;
    async function refresh(action) {
        root.setAttribute('aria-busy', 'true');
        const controls = root.querySelectorAll('button, input, select');
        for (const control of controls) control.disabled = true;
        error.textContent = '';
        try {
            if (action) await action();
            saved = await storageSettings(provider);
            const values = saved || { ttl: 60, prefix: 'cainflow' };
            for (const input of root.querySelectorAll('input:not([type=checkbox])')) input.value = values[input.name] ?? '';
            detectPreset();
            field('files').checked = !!values.files;
            if (remember) remember.checked = values.remember !== false;
            field('style').value = values.virtual ? 'virtual' : 'path';
            forget.hidden = !saved?.ready;
            status.textContent = !saved ? '未启用' : !saved.ready ? '需重新填写密钥'
                : saved.remember ? '已启用' : '已启用，仅当前页面';
            if (action && saved?.ready) root.open = false;
        } catch (err) {
            if (!action) status.textContent = '读取失败';
            error.textContent = err instanceof DOMException ? '无法访问加密存储，请检查浏览器权限。' : err.message;
        } finally {
            for (const control of controls) control.disabled = false;
            root.removeAttribute('aria-busy');
        }
    }
    root.querySelector('[data-storage-save]').onclick = () => {
        const input = { files: field('files').checked, virtual: field('style').value === 'virtual',
            remember: remember?.checked ?? true, version: saved?.version };
        for (const item of root.querySelectorAll('input:not([type=checkbox])')) input[item.name] = item.value.trim();
        refresh(() => configureStorage(provider, input));
    };
    forget.onclick = () => refresh(() => forgetStorageKey(provider, saved.version));
    root.querySelector('[data-storage-clear]').onclick = () => refresh(() => configureStorage(provider, null));
    refresh();
}
