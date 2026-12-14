const MIME_TO_EXTENSION = {
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/jpg': '.jpg',
    'image/webp': '.webp',
    'image/gif': '.gif',
    'image/avif': '.avif',
    'image/bmp': '.bmp',
    'image/svg+xml': '.svg',
    'image/tiff': '.tiff',
    'image/x-icon': '.ico',
    'image/vnd.microsoft.icon': '.ico',
    'video/mp4': '.mp4',
    'video/webm': '.webm',
    'video/quicktime': '.mov',
    'video/x-msvideo': '.avi',
    'video/x-matroska': '.mkv',
    'video/ogg': '.ogv',
    'audio/mpeg': '.mp3',
    'audio/wav': '.wav',
    'audio/x-wav': '.wav',
    'audio/ogg': '.ogg',
    'audio/aac': '.aac',
    'audio/flac': '.flac',
    'audio/webm': '.weba',
    'application/zip': '.zip',
    'application/x-zip-compressed': '.zip',
    'application/json': '.json',
    'text/json': '.json',
    'text/plain': '.txt',
    'text/csv': '.csv',
    'text/markdown': '.md',
    'application/pdf': '.pdf'
};

const EXTENSION_PICKER_META = {
    '.png': { description: 'PNG 图片', mime: 'image/png', accept: ['.png'] },
    '.jpg': { description: 'JPEG 图片', mime: 'image/jpeg', accept: ['.jpg', '.jpeg'] },
    '.jpeg': { description: 'JPEG 图片', mime: 'image/jpeg', accept: ['.jpg', '.jpeg'] },
    '.webp': { description: 'WebP 图片', mime: 'image/webp', accept: ['.webp'] },
    '.gif': { description: 'GIF 图片', mime: 'image/gif', accept: ['.gif'] },
    '.avif': { description: 'AVIF 图片', mime: 'image/avif', accept: ['.avif'] },
    '.bmp': { description: 'BMP 图片', mime: 'image/bmp', accept: ['.bmp'] },
    '.svg': { description: 'SVG 图片', mime: 'image/svg+xml', accept: ['.svg'] },
    '.tiff': { description: 'TIFF 图片', mime: 'image/tiff', accept: ['.tiff', '.tif'] },
    '.tif': { description: 'TIFF 图片', mime: 'image/tiff', accept: ['.tiff', '.tif'] },
    '.ico': { description: 'ICO 图标', mime: 'image/x-icon', accept: ['.ico'] },
    '.mp4': { description: 'MP4 视频', mime: 'video/mp4', accept: ['.mp4'] },
    '.webm': { description: 'WebM 视频', mime: 'video/webm', accept: ['.webm'] },
    '.mov': { description: 'MOV 视频', mime: 'video/quicktime', accept: ['.mov'] },
    '.avi': { description: 'AVI 视频', mime: 'video/x-msvideo', accept: ['.avi'] },
    '.mkv': { description: 'MKV 视频', mime: 'video/x-matroska', accept: ['.mkv'] },
    '.ogv': { description: 'OGV 视频', mime: 'video/ogg', accept: ['.ogv'] },
    '.mp3': { description: 'MP3 音频', mime: 'audio/mpeg', accept: ['.mp3'] },
    '.wav': { description: 'WAV 音频', mime: 'audio/wav', accept: ['.wav'] },
    '.ogg': { description: 'OGG 音频', mime: 'audio/ogg', accept: ['.ogg'] },
    '.aac': { description: 'AAC 音频', mime: 'audio/aac', accept: ['.aac'] },
    '.flac': { description: 'FLAC 音频', mime: 'audio/flac', accept: ['.flac'] },
    '.zip': { description: 'ZIP 压缩包', mime: 'application/zip', accept: ['.zip'] },
    '.json': { description: 'JSON 文件', mime: 'application/json', accept: ['.json'] },
    '.txt': { description: '文本文件', mime: 'text/plain', accept: ['.txt'] },
    '.csv': { description: 'CSV 表格', mime: 'text/csv', accept: ['.csv'] },
    '.md': { description: 'Markdown 文档', mime: 'text/markdown', accept: ['.md'] },
    '.pdf': { description: 'PDF 文档', mime: 'application/pdf', accept: ['.pdf'] }
};

const EXPLICIT_EXT_RE = /^(.+)\.([a-z0-9]{1,10})$/i;

function normalizeMime(mime) {
    return typeof mime === 'string' ? mime.split(';')[0].trim().toLowerCase() : '';
}

function normalizeExtension(ext) {
    if (typeof ext !== 'string') return '';
    const trimmed = ext.trim();
    if (!trimmed) return '';
    return trimmed.startsWith('.') ? trimmed : `.${trimmed}`;
}

/**
 * Determine whether a filename already has a real extension rather than
 * a numeric version suffix (e.g. `v4.3.5`) or a trailing dot (`my.backup.`).
 */
export function hasExplicitExtension(filename) {
    if (typeof filename !== 'string') return false;
    const base = filename.trim().split(/[\\/]/).pop() || '';
    const match = EXPLICIT_EXT_RE.exec(base);
    if (!match) return false;
    const [, stem, ext] = match;
    if (!stem || !stem.replace(/\./g, '')) return false;
    return /[a-z]/i.test(ext);
}

/** Extract the explicit extension (including leading dot) if present, else `''`. */
export function getExplicitExtension(filename) {
    if (!hasExplicitExtension(filename)) return '';
    const base = filename.trim().split(/[\\/]/).pop() || '';
    const match = EXPLICIT_EXT_RE.exec(base);
    return match ? `.${match[2]}` : '';
}

/** Extract the MIME type from a `data:` URI string, or `''`. */
export function getMimeFromDataUri(source) {
    if (typeof source !== 'string') return '';
    const match = /^data:([^;,]+)/i.exec(source.trim());
    return match ? normalizeMime(match[1]) : '';
}

/** Map a file extension (with or without leading dot) to its known MIME type, or `''`. */
export function getMimeForExtension(ext) {
    const normalized = normalizeExtension(ext).toLowerCase();
    return EXTENSION_PICKER_META[normalized]?.mime || '';
}

/** Map a MIME type to its canonical lowercase extension (with leading dot), or `''`. */
export function getExtensionForMime(mime) {
    const normalized = normalizeMime(mime);
    if (!normalized || normalized === 'application/octet-stream') return '';
    return MIME_TO_EXTENSION[normalized] || '';
}

/** Infer an extension from a Blob, data URI, or URL/path string. */
export function getExtensionFromSource(source) {
    if (!source) return '';
    if (typeof Blob !== 'undefined' && source instanceof Blob) {
        return getExtensionForMime(source.type);
    }
    const text = String(source).trim();
    if (!text) return '';
    const dataMime = getMimeFromDataUri(text);
    if (dataMime) return getExtensionForMime(dataMime);
    const withoutQuery = text.split(/[?#]/)[0];
    const base = withoutQuery.split(/[\\/]/).pop() || '';
    if (!hasExplicitExtension(base)) return '';
    const ext = getExplicitExtension(base).toLowerCase();
    return ext === '.jpeg' ? '.jpg' : ext;
}

/** Sanitize a filename while preserving valid extensions or completing missing ones. */
export function resolveSaveFilename(filename, { source, mime, fallbackExtension = '' } = {}) {
    const raw = typeof filename === 'string' ? filename.trim() : '';
    const baseOnly = raw.split(/[\\/]/).pop() || '';
    const sanitized = (baseOnly || 'cainflow_export').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');

    if (hasExplicitExtension(sanitized)) {
        return sanitized;
    }

    const resolvedExt =
        getExtensionFromSource(source)
        || getExtensionForMime(mime)
        || normalizeExtension(fallbackExtension);

    const stem = sanitized.replace(/\.+$/, '') || 'cainflow_export';
    return resolvedExt ? `${stem}${resolvedExt}` : stem;
}

/** Build `showSaveFilePicker` `types` options when the format is known, else `undefined`. */
export function getPickerTypesForFile(filename, { mime, description } = {}) {
    const ext = getExplicitExtension(filename).toLowerCase() || getExtensionForMime(mime);
    const meta = EXTENSION_PICKER_META[ext];
    if (meta) {
        return [{
            description: description || meta.description,
            accept: { [meta.mime]: meta.accept }
        }];
    }
    const normalizedMime = normalizeMime(mime);
    if (ext && normalizedMime && normalizedMime !== 'application/octet-stream') {
        return [{
            description: description || `${ext.slice(1).toUpperCase()} 文件`,
            accept: { [normalizedMime]: [ext] }
        }];
    }
    return undefined;
}
