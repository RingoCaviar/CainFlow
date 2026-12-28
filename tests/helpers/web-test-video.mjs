export async function makeVideo(app, hue = 0) {
    return Buffer.from(await app.evaluate(`(async () => {
        const canvas = document.createElement('canvas'), context = canvas.getContext('2d');
        const stream = canvas.captureStream(15), parts = [];
        const recorder = new MediaRecorder(stream, { mimeType: 'video/webm;codecs=vp8' });
        recorder.ondataavailable = e => parts.push(e.data);
        const stopped = new Promise(resolve => recorder.onstop = resolve);
        recorder.start();
        for (let i = 0; i < 10; i++) {
            context.fillStyle = 'hsl(' + (i * 30 + ${hue}) + ' 65% 55%)';
            context.fillRect(0, 0, 300, 150);
            await new Promise(resolve => setTimeout(resolve, 75));
        }
        recorder.stop();
        await stopped;
        stream.getTracks().forEach(t => t.stop());
        return Array.from(new Uint8Array(await new Blob(parts).arrayBuffer()));
    })()`));
}
