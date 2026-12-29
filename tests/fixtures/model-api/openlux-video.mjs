import assert from 'node:assert/strict';
import { originals } from '../../helpers/image-first-integrated-fixture.mjs';

const seedance = '/api/v3/contents/generations/tasks';
export const videoCases = [
    { protocolId: 'openlux-muse', modelId: 'muse-video-2.0', path: '/v1/videos',
        params: { duration: '12s', size: '720x1280', referenceVideoUrls: 'https://media.invalid/boat.mp4' },
        expected: prompt => ({ model: 'muse-video-2.0', prompt, seconds: '12', size: '720x1280',
            reference_videos: ['https://media.invalid/boat.mp4'] }) },
    { protocolId: 'openlux-seedance', modelId: 'doubao-seedance-2-6-261215', path: seedance,
        params: { ratio: '9:16', resolution: '1080p', duration: '25', generate_audio: 'false', seed: '0' },
        expected: text => ({ model: 'doubao-seedance-2-6-261215', ratio: '9:16', resolution: '1080p',
            duration: 25, generate_audio: false, seed: 0, content: [{ type: 'text', text }] }) }
];

// Use the live controls so the test catches coercion and stale draft problems.
export async function setVideoParameters(app, params) {
    await app.evaluate(`(() => {
        for (const [id, value] of Object.entries(${JSON.stringify(params)})) {
            const control = document.getElementById('movie-param-' + id);
            control.value = value;
            if (control.value !== value) throw Error('Missing option ' + id);
            control.dispatchEvent(new Event(control.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
        }
    })()`);
}

export function connectVideoFixtures(nodes, connections, protocolId) {
    nodes.push({ id: 'photo', type: 'ImageImport', x: -280, y: 100 });
    connections.push({ id: 'reference', type: 'image', from: { nodeId: 'photo', port: 'image' },
        to: { nodeId: 'movie', port: protocolId === 'openlux-muse' ? 'image_1' : 'referenceImages' } });
}

export async function attachVideoReference(app) {
    await app.evaluate(`(async () => {
        const files = new DataTransfer();
        files.items.add(new File([await (await fetch('${originals[0]}')).blob()], 'red.png', { type: 'image/png' }));
        const input = document.querySelector('#photo-file');
        input.files = files.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await app.waitFor("document.querySelector('#photo img')?.naturalWidth > 0");
}

export function expectedWithPhoto(expected, preview = false) {
    const url = preview ? '[已省略媒体数据]' : originals[0];
    if (expected.content) expected.content.push({ type: 'image_url', role: 'reference_image', image_url: { url } });
    else expected.input_reference = url;
    if (preview && expected.reference_videos) expected.reference_videos = ['[已省略资源地址]'];
    return expected;
}

export async function checkVideoPreview(app, expected) {
    await app.evaluate("document.getElementById('movie').dispatchEvent(new MouseEvent('contextmenu', {bubbles:true,cancelable:true,clientX:300,clientY:140}))");
    await app.evaluate("document.querySelector('#context-menu-preview-request-body').click()");
    await app.waitFor("document.querySelector('.node-request-body-preview-code code')?.checkVisibility()");
    const preview = await app.evaluate("JSON.parse(document.querySelector('.node-request-body-preview-code code').textContent)");
    assert.deepEqual(preview.requestBody, expectedWithPhoto(expected, true));
    await app.evaluate("document.querySelector('button[data-close-request-body-preview]').click()");
}

export async function verifyPlayback(app, selector = '#movie video') {
    await app.waitFor(`document.querySelector('${selector}')?.readyState >= 2`, 12000);
    const playback = await app.send('Runtime.evaluate', {
        expression: `document.querySelector('${selector}').play()`, userGesture: true, awaitPromise: true
    });
    assert.ok(!playback.exceptionDetails, playback.exceptionDetails?.exception?.description);
    await app.waitFor(`document.querySelector('${selector}').currentTime > 0`);
}
