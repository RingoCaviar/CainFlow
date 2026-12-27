import assert from 'node:assert/strict';
import test from 'node:test';
import { reloadAppBrowser, withAppBrowser } from './helpers/app-browser.mjs';
import { uploadImageOriginal } from './helpers/image-upload.mjs';

async function exerciseResize() {
    const { createMediaUtils } = await import('/js/features/media/media-utils.js');
    const fixture = document.createElement('canvas');
    fixture.width = 512;
    fixture.height = 320;
    const paint = fixture.getContext('2d');
    for (let i = 0; i < 400; i++) {
        paint.fillStyle = `hsla(${i},75%,50%,0.55)`;
        paint.fillRect(i * 47 % 512, i * 91 % 320, 21, 35);
    }
    const input = fixture.toDataURL();
    const counters = { loads: 0, draws: 0, blobs: 0, sync: [] };
    function CountedImage() {
        counters.loads++;
        return new Image();
    }
    const documentRef = {
        createElement(tag) {
            const element = document.createElement(tag);
            const blob = element.toBlob.bind(element);
            const sync = element.toDataURL.bind(element);
            element.toBlob = (...args) => { counters.blobs++; blob(...args); };
            element.toDataURL = (...args) => { counters.sync.push(args[0]); return sync(...args); };
            const getContext = element.getContext.bind(element);
            element.getContext = (...args) => {
                const ctx = getContext(...args);
                const draw = ctx.drawImage.bind(ctx);
                ctx.drawImage = (image, ...rest) => {
                    counters.draws++;
                    draw(image, ...rest);
                };
                return ctx;
            };
            return element;
        }
    };
    const utils = createMediaUtils({ imageCtor: CountedImage, documentRef });
    const half = { mode: 'scale', scalePercent: 50 };
    const [limited, first] = await Promise.all([
        utils.processImageResolution(input, 256 * 160), utils.resizeImageData(input, half)
    ]);
    const second = await utils.resizeImageData(first.dataUrl, half);
    const repeated = await utils.resizeImageData(input, { mode: 'dimensions', targetWidth: 256 });
    const chain = { ...counters, sync: [...counters.sync], matches: first.dataUrl === limited.data && repeated.dataUrl === first.dataUrl,
        bytes: second.estimatedBytes };
    const resolution = await utils.getImageResolution(second.dataUrl);
    const reference = async (url, w, h, format = 'image/png', quality) => {
        const image = new Image();
        await new Promise((resolve, reject) => { image.onload = resolve; image.onerror = reject; image.src = url; });
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(image, 0, 0, w, h);
        return canvas.toDataURL(format, quality);
    };
    const png = await reference(input, 256, 160);
    const fractional = await utils.resizeImageData(first.dataUrl, { mode: 'scale', scalePercent: 73 });
    const formats = [];
    for (const format of ['image/jpeg', 'image/webp']) {
        for (const quality of [42, 91]) {
            const encoded = await utils.resizeImageData(input, { ...half, format, quality });
            const next = await utils.resizeImageData(encoded.dataUrl, { ...half, format: 'image/png' });
            formats.push(encoded.outputQuality === quality / 100 &&
                encoded.dataUrl === await reference(input, 256, 160, format, quality / 100) &&
                next.dataUrl === await reference(encoded.dataUrl, 128, 80));
        }
    }
    const qualityDraws = [];
    for (const enabled of [true, false]) {
        const pipeline = createMediaUtils({ documentRef, useGpuCanvas: () => enabled });
        const before = counters.draws;
        await Promise.all([55, 70, 90].map(quality =>
            pipeline.resizeImageData(input, { ...half, format: 'image/jpeg', quality })));
        qualityDraws.push(counters.draws - before);
    }
    return {
        chain, formats, qualityDraws, resolution, sync: counters.sync,
        exact: png === first.dataUrl && second.dataUrl === await reference(png, 128, 80),
        fractional: fractional.dataUrl === await reference(png, 187, 117),
        bytes: utils.dataURLtoBlob(second.dataUrl).size
    };
}

test('resize reuses input and quality-independent drawing while honoring each node’s encoded output', async () => {
    await withAppBrowser({ autoCheckUpdatesOnLoad: false, nodes: [], connections: [] }, async app => {
        const result = await app.evaluate('(' + exerciseResize + ')()');
        assert.deepEqual(result.chain, { loads: 2, draws: 2, blobs: 2, sync: [], matches: true, bytes: result.bytes });
        assert.equal(result.resolution, '128 × 80');
        assert.deepEqual(result.qualityDraws, [1, 3]);
        assert.deepEqual(result.sync, ['image/webp', 'image/webp']);
        assert.ok(result.exact && result.fractional);
        assert.deepEqual(result.formats, [true, true, true, true]);
    });
});

test('rapid resize edits survive a color node, a second resize and a workflow reload', async () => {
    const nodes = [
        { id: 'source', type: 'ImageImport', x: 10, y: 120 },
        { id: 'first', type: 'ImageResize', resizeMode: 'scale', scalePercent: 50, x: 320, y: 120 },
        { id: 'color', type: 'ColorReset', temperature: 21, x: 640, y: 120 },
        { id: 'last', type: 'ImageResize', resizeMode: 'scale', scalePercent: 50, x: 970, y: 120 }
    ];
    const connections = nodes.slice(1).map(({ id }, index) => ({
        id: 'edge-' + index, type: 'image',
        from: { nodeId: nodes[index].id, port: 'image' }, to: { nodeId: id, port: 'image' }
    }));
    await withAppBrowser({ autoCheckUpdatesOnLoad: false, nodes, connections }, async app => {
        const input = await app.evaluate(`(() => {
            const canvas = document.createElement('canvas');
            canvas.width = 1600;
            canvas.height = 960;
            const ctx = canvas.getContext('2d');
            ctx.fillStyle = '#988b79';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            return canvas.toDataURL();
        })()`);
        await uploadImageOriginal(app, 'source', input);
        const waitForOutput = (width, height) => app.waitFor(`(async () => {
            const { state } = await (await import('/js/app/bootstrap.js')).bootstrapCainFlowApp();
            const last = state.nodes.get('last');
            return state.nodes.get('first')?.outputWidth === ${width * 2}
                && state.nodes.get('color')?.colorResetPreviewMeta?.width === ${width * 2}
                && last?.outputWidth === ${width} && last.outputHeight === ${height} && !!last.imageData;
        })()`);
        await waitForOutput(400, 240);
        await app.evaluate("document.getElementById('first').click()");
        await app.waitFor("!!document.getElementById('first-scale-percent')");
        await app.evaluate(`(() => {
            const slider = document.getElementById('first-scale-percent');
            for (const value of [30, 43, 61, 70]) {
                slider.value = value;
                slider.dispatchEvent(new Event('input', { bubbles: true }));
            }
            slider.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        await waitForOutput(560, 336);
        await app.waitFor(`fetch('/api/storage/documents/session').then(r => r.json())
            .then(d => d.value.nodes.find(n => n.id === 'first')?.scalePercent === 70)`);
        await reloadAppBrowser(app);
        await waitForOutput(560, 336);
    });
});
