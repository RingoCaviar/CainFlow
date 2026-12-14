import assert from 'node:assert/strict';
import test from 'node:test';
import {
    getExtensionForMime,
    getExtensionFromSource,
    getMimeForExtension,
    getMimeFromDataUri,
    getPickerTypesForFile,
    hasExplicitExtension,
    resolveSaveFilename
} from '../js/core/save-filename.js';

test('hasExplicitExtension distinguishes real extensions from numeric versions and trailing dots', () => {
    assert.equal(hasExplicitExtension('poster.png'), true);
    assert.equal(hasExplicitExtension('clip.mp4'), true);
    assert.equal(hasExplicitExtension('archive.tar.gz'), true);
    assert.equal(hasExplicitExtension('video.3gp'), true);
    assert.equal(hasExplicitExtension('workflow_v4.3.5'), false);
    assert.equal(hasExplicitExtension('cainflow.123'), false);
    assert.equal(hasExplicitExtension('my.backup.'), false);
    assert.equal(hasExplicitExtension('poster'), false);
    assert.equal(hasExplicitExtension('.gitignore'), false);
});

test('resolveSaveFilename respects explicit extensions and completes missing ones by priority', () => {
    // 1. Respects explicit extension on filename even if mime differs
    assert.equal(
        resolveSaveFilename('my_poster.jpg', { mime: 'image/png', fallbackExtension: '.webp' }),
        'my_poster.jpg'
    );

    // 2. Numeric version suffix is treated as stem, so extension is appended
    assert.equal(
        resolveSaveFilename('workflow_v4.3.5', { mime: 'application/json' }),
        'workflow_v4.3.5.json'
    );

    // 3. Trailing dot is stripped before appending extension
    assert.equal(
        resolveSaveFilename('my.backup.', { mime: 'image/png' }),
        'my.backup.png'
    );

    // 4. Priority: source URL/path extension -> mime -> fallbackExtension
    assert.equal(
        resolveSaveFilename('cainflow_1', {
            source: 'https://cdn.example.com/assets/photo.webp?v=1#hash',
            mime: 'image/png',
            fallbackExtension: '.jpg'
        }),
        'cainflow_1.webp'
    );

    // 5. Blob source / data URI MIME when filename and URL lack extension
    assert.equal(
        resolveSaveFilename('cainflow_2', {
            source: new Blob(['bytes'], { type: 'image/jpeg' }),
            fallbackExtension: '.png'
        }),
        'cainflow_2.jpg'
    );
    assert.equal(
        resolveSaveFilename('cainflow_3', {
            source: 'data:image/webp;base64,UklGRg==',
            fallbackExtension: '.png'
        }),
        'cainflow_3.webp'
    );

    // 6. Unknown mime (application/octet-stream) falls back to fallbackExtension, or stays extensionless if none
    assert.equal(
        resolveSaveFilename('export_data', { mime: 'application/octet-stream', fallbackExtension: '.bin' }),
        'export_data.bin'
    );
    assert.equal(
        resolveSaveFilename('unknown_blob', { mime: 'application/octet-stream' }),
        'unknown_blob'
    );
});

test('getExtensionForMime and getExtensionFromSource handle common formats', () => {
    assert.equal(getExtensionForMime('IMAGE/JPEG; charset=utf-8'), '.jpg');
    assert.equal(getExtensionForMime('application/x-zip-compressed'), '.zip');
    assert.equal(getExtensionForMime('application/octet-stream'), '');
    assert.equal(getExtensionFromSource('https://example.com/a/b/video.MOV?token=abc'), '.mov');
    assert.equal(getExtensionFromSource('https://example.com/api/media/123'), '');
});

test('getPickerTypesForFile builds showSaveFilePicker types for known extensions and mimes', () => {
    assert.deepEqual(getPickerTypesForFile('poster.png'), [
        { description: 'PNG 图片', accept: { 'image/png': ['.png'] } }
    ]);
    assert.deepEqual(getPickerTypesForFile('archive.zip'), [
        { description: 'ZIP 压缩包', accept: { 'application/zip': ['.zip'] } }
    ]);
    assert.deepEqual(getPickerTypesForFile('flow.json'), [
        { description: 'JSON 文件', accept: { 'application/json': ['.json'] } }
    ]);
    assert.equal(getPickerTypesForFile('unknown_file'), undefined);
});

test('getMimeFromDataUri and getMimeForExtension round-trip known formats and workflow JSON edge cases', () => {
    assert.equal(getMimeFromDataUri('data:image/webp;base64,UklGRg=='), 'image/webp');
    assert.equal(getMimeFromDataUri('https://example.com/a.png'), '');
    assert.equal(getMimeForExtension('.webp'), 'image/webp');
    assert.equal(getMimeForExtension('json'), 'application/json');
    assert.equal(resolveSaveFilename('flow.json', { mime: 'application/json', fallbackExtension: '.json' }), 'flow.json');
    assert.equal(resolveSaveFilename('my.backup.', { mime: 'application/json', fallbackExtension: '.json' }), 'my.backup.json');
});
