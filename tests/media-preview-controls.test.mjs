import test from 'node:test';
import assert from 'node:assert/strict';
import { createPreviewIndexManager } from '../js/features/media/state/preview-index-manager.js';
import { formatProgressBytes } from '../js/features/media/utils/format-utils.js';
import { parseResolutionText, isInlineImageData, isRemoteImageUrl } from '../js/features/media/utils/image-validation-utils.js';
import { createVideoAutoSaveToastManager } from '../js/features/media/video/video-auto-save-toast.js';

test('preview and save use the same valid index after deleting images', () => {
    const manager = createPreviewIndexManager({});
    for (const index of [manager.getImagePreviewIndex, manager.getImageSavePreviewIndex]) {
        assert.equal(index({ imagePreviewIndex: 4 }, ['a', 'b']), 1);
        assert.equal(index({ imagePreviewIndex: -1 }, ['a']), 0);
        assert.equal(index({ imagePreviewIndex: 2 }, []), 0);
    }
});

test('image previews distinguish inline, remote and unsupported sources', () => {
    assert.equal(isInlineImageData('data:image/jpeg;base64,aA=='), true);
    assert.equal(isInlineImageData('data:text/plain,a'), false);
    assert.equal(isRemoteImageUrl('https://example.org/a.png'), true);
    assert.equal(isRemoteImageUrl('file:///a.png'), false);
    assert.deepEqual(parseResolutionText('1920×1080'), { width: 1920, height: 1080 });
    assert.equal(parseResolutionText('unknown'), null);
});

test('video saving switches from unknown size to bounded download progress', () => {
    const createElement = () => ({ style: {}, classList: { toggle() {} }, setAttribute() {}, appendChild() {} });
    const manager = createVideoAutoSaveToastManager({
        documentRef: { createElement }, windowRef: {},
        showToast: () => ({ element: { ...createElement(), isConnected: true } })
    });
    manager.update('video', { loaded: 1024 });
    const record = manager.get('video');
    assert.equal(record.bar.style.width, '');
    assert.equal(formatProgressBytes(1024), '1.0 KB');
    assert.equal(record.sizeText.textContent, '1.0 KB / 未知大小');
    manager.update('video', { loaded: 2049, total: 2048 });
    assert.equal(record.bar.style.width, '100%');
    assert.equal(record.sizeText.textContent, '2.0 KB / 2.0 KB');
});
