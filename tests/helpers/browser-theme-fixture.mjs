import { stopChild, within } from './test-process.mjs';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { testWorkspace as tmpdir } from '../../scripts/test-workspace.mjs';
import { join, resolve, sep } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { inflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

// Test-only Windows workaround used upstream by Playwright:
// https://github.com/microsoft/playwright/pull/43605
// Chromium's random port binding can fail on loopback despite available ports.
export function chromiumNetworkArgs(platform = process.platform) {
    return platform === 'win32' ? ['--test-type', '--disable-features=TcpPortRandomizationWin'] : [];
}

// Windows Chrome derives a global atom from the user data directory's leaf.
// Keep randomness in its parent so even a killed browser leaves a bounded name.
export function chromiumProfile(root) {
    return join(root, 'CainFlowTest');
}

export const chromePath = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
].filter(Boolean).find(existsSync);

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
// Use the same public runtime/server factories for current and baseline trees.
// Older launchers announce :0 instead of the actual kernel-assigned port.
const isolatedServerLauncher = `
import sys
from backend import main
main.initialize_runtime()
with main.create_server(host="127.0.0.1", port=int(sys.argv[1])) as server:
    main.config.PORT = server.server_address[1]
    main.print_banner()
    server.serve_forever()
`;

export async function startCainflowServer({ session = null, repoDirectory = repoRoot } = {}) {
    const dataDir = mkdtempSync(join(tmpdir(), 'cainflow-browser-data-'));
    let workflowsDir;
    let port = 0;
    const python = process.env.CAINFLOW_PYTHON || 'python';
    let baseUrl;
    let child, childClosed = Promise.resolve(), cleaned = false, backendLog = '';
    async function startProcess() {
        if (cleaned) throw new Error('The isolated backend has already been cleaned up');
        baseUrl = undefined;
        backendLog = '';
        let startupLog = '', startupError;
        child = spawn(python, ['-u', '-c', isolatedServerLauncher, String(port)], {
            cwd: repoDirectory,
            env: { ...process.env, NO_PROXY: [process.env.NO_PROXY, '127.0.0.1,localhost,::1'].filter(Boolean).join(','), no_proxy: [process.env.no_proxy, '127.0.0.1,localhost,::1'].filter(Boolean).join(','), PYTHONUNBUFFERED: '1', CAINFLOW_DATA_DIR: dataDir, CAINFLOW_LOG_DIR: join(dataDir, 'log'), CAINFLOW_EXPORTS_DIR: join(dataDir, 'exports'), CAINFLOW_WORKFLOWS_DIR: workflowsDir, CAINFLOW_SKIP_BROWSER_AUTO_OPEN: '1' },
            stdio: ['ignore', 'pipe', 'pipe']
        });
        const backendProcess = child;
        childClosed = new Promise(resolve => backendProcess.once('close', resolve));
        backendProcess.once('error', error => { startupError = error; });
        for (const output of [backendProcess.stdout, backendProcess.stderr]) output.on('data', chunk => {
            startupLog = (startupLog + chunk).slice(-4000);
            backendLog = startupLog;
            const announced = startupLog.match(/http:\/\/127\.0\.0\.1:(\d+)/);
            if (announced && Number(announced[1]) > 0) {
                port = Number(announced[1]);
                baseUrl = `http://127.0.0.1:${port}`;
            }
        });
        for (let attempt = 0; attempt < 120; attempt += 1) {
            if (startupError) throw startupError;
            if (backendProcess.exitCode !== null || backendProcess.signalCode !== null) throw new Error(`CainFlow server exited with code ${backendProcess.exitCode}: ${startupLog}`);
            try {
                if (baseUrl) {
                    const response = await fetch(`${baseUrl}/`, { signal: AbortSignal.timeout(1000) });
                    await response.body?.cancel();
                    if (response.ok) return;
                }
            } catch {}
            await new Promise((resolve) => setTimeout(resolve, 50));
            if (attempt === 119) throw new Error('CainFlow server did not become ready');
        }
    }
    async function stopProcess() {
        await stopChild(child, childClosed);
    }
    async function stop() {
        await stopProcess();
        if (cleaned) return;
        const failures = [];
        for (const directory of [dataDir, workflowsDir].filter(Boolean)) {
            assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep), 'only the isolated temporary directories may be removed');
            try { rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
            catch (error) { failures.push(error); }
        }
        if (failures.length) throw new AggregateError(failures, 'Failed to remove backend directories');
        cleaned = true;
    }
    try {
        workflowsDir = mkdtempSync(join(tmpdir(), 'cainflow-browser-workflows-'));
        await startProcess();
        if (session) {
            const value = typeof session === 'function' ? await session(baseUrl) : session;
            const response = await fetch(`${baseUrl}/api/storage/documents/session`, {
                signal: AbortSignal.timeout(15000), method: 'PUT', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ value })
            });
            await response.body?.cancel();
            if (!response.ok) throw new Error(`CainFlow session seed failed: HTTP ${response.status}`);
        }
        return {
            baseUrl,
            dataDir,
            workflowsDir,
            get pid() { return child.pid; },
            getDiagnostics() { return { baseUrl, pid: child.pid, exitCode: child.exitCode, signalCode: child.signalCode, log: backendLog }; },
            stopProcess,
            async restart() {
                const previousPid = child.pid;
                await stopProcess();
                await startProcess();
                return { previousPid, pid: child.pid, baseUrl, dataDir, workflowsDir };
            },
            stop
        };
    } catch (error) {
        await stop();
        throw error;
    }
}

export function parseColor(color) {
    if (color.startsWith('#')) {
        const hex = color.slice(1);
        const expanded = hex.length === 3 ? [...hex].map((value) => value + value).join('') : hex;
        return [0, 2, 4].map((offset) => Number.parseInt(expanded.slice(offset, offset + 2), 16)).concat(1);
    }
    const srgb = color.match(/^color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\)$/);
    if (srgb) return srgb.slice(1, 4).map((value) => Number(value) * 255).concat(Number(srgb[4] ?? 1));
    const values = color.match(/[\d.]+/g).map(Number);
    return [values[0], values[1], values[2], values[3] ?? 1];
}

export function composite(foreground, background) {
    const alpha = foreground[3];
    return [
        foreground[0] * alpha + background[0] * (1 - alpha),
        foreground[1] * alpha + background[1] * (1 - alpha),
        foreground[2] * alpha + background[2] * (1 - alpha), 1,
    ];
}

function luminance(color) {
    const channels = color.slice(0, 3).map((value) => {
        const channel = value / 255;
        return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

export function contrastRatio(foreground, background) {
    const lighter = Math.max(luminance(foreground), luminance(background));
    const darker = Math.min(luminance(foreground), luminance(background));
    return (lighter + 0.05) / (darker + 0.05);
}

function decodePng(buffer) {
    const width = buffer.readUInt32BE(16);
    const height = buffer.readUInt32BE(20);
    const chunks = [];
    for (let offset = 8; offset < buffer.length;) {
        const length = buffer.readUInt32BE(offset);
        const type = buffer.toString('ascii', offset + 4, offset + 8);
        if (type === 'IDAT') chunks.push(buffer.subarray(offset + 8, offset + 8 + length));
        offset += length + 12;
    }
    const packed = inflateSync(Buffer.concat(chunks));
    const stride = width * 4;
    const pixels = Buffer.alloc(stride * height);
    const paeth = (a, b, c) => {
        const p = a + b - c;
        const distances = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)];
        return distances[0] <= distances[1] && distances[0] <= distances[2] ? a : distances[1] <= distances[2] ? b : c;
    };
    for (let y = 0, source = 0; y < height; y += 1) {
        const filter = packed[source++];
        for (let x = 0; x < stride; x += 1) {
            const raw = packed[source++];
            const left = x >= 4 ? pixels[y * stride + x - 4] : 0;
            const up = y ? pixels[(y - 1) * stride + x] : 0;
            const upperLeft = y && x >= 4 ? pixels[(y - 1) * stride + x - 4] : 0;
            const prediction = [0, left, up, Math.floor((left + up) / 2), paeth(left, up, upperLeft)][filter];
            pixels[y * stride + x] = (raw + prediction) & 255;
        }
    }
    return { width, height, pixels };
}

export function pixelDifference(actualBuffer, baselineBuffer) {
    const actual = decodePng(actualBuffer);
    const baseline = decodePng(baselineBuffer);
    assert.deepEqual([actual.width, actual.height], [baseline.width, baseline.height], 'visual baseline dimensions must match');
    let changed = 0;
    for (let index = 0; index < actual.pixels.length; index += 4) {
        const delta = Math.max(...[0, 1, 2, 3].map((channel) => Math.abs(actual.pixels[index + channel] - baseline.pixels[index + channel])));
        if (delta > 8) changed += 1;
    }
    return changed / (actual.width * actual.height);
}

export function verifyScreenshotMatrix({ fixtureUrl, baselineDirectoryUrl, profilePrefix, themeIds, threshold = 0.03, windowSize = '1280,960' }) {
    assert.ok(chromePath, 'Chrome or Chromium is required for theme screenshots');
    const outputDir = mkdtempSync(join(tmpdir(), profilePrefix));
    const screenshots = [];
    try {
        for (const themeId of themeIds) {
            const screenshotPath = join(outputDir, `${themeId}.png`);
            const url = new URL(fixtureUrl);
            url.searchParams.set('theme', themeId);
            const result = spawnSync(chromePath, [
                '--headless=new', ...chromiumNetworkArgs(), '--no-proxy-server', '--disable-gpu', '--no-sandbox', '--disable-extensions',
                `--user-data-dir=${chromiumProfile(join(outputDir, `profile-${themeId}`))}`,
                `--window-size=${windowSize}`, '--virtual-time-budget=1000',
                `--screenshot=${screenshotPath}`, url.href,
            ], { encoding: 'utf8', timeout: 15000, killSignal: 'SIGKILL' });
            assert.equal(result.status, 0, result.stderr);
            const screenshot = readFileSync(screenshotPath);
            assert.ok(screenshot.length > 10_000, `${themeId} screenshot must contain the rendered state matrix`);
            const baseline = readFileSync(new URL(`${themeId}.png`, baselineDirectoryUrl));
            const difference = pixelDifference(screenshot, baseline);
            assert.ok(difference <= threshold, `${themeId} screenshot difference ${(difference * 100).toFixed(3)}% exceeds threshold`);
            screenshots.push(screenshot.toString('base64'));
        }
        assert.equal(new Set(screenshots).size, themeIds.length, 'each theme screenshot must retain a distinct visual identity');
    } finally {
        rmSync(outputDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
}

export function renderComputedFixture(fixtureUrl, profilePrefix, windowSize = '') {
    assert.ok(chromePath, 'Chrome or Chromium is required for browser surface tests');
    const profile = mkdtempSync(join(tmpdir(), profilePrefix));
    try {
        const sizeArg = windowSize ? [`--window-size=${windowSize}`] : [];
        const result = spawnSync(chromePath, ['--headless=new', ...chromiumNetworkArgs(), '--no-proxy-server', '--disable-gpu', '--no-sandbox', '--disable-extensions', ...sizeArg, `--user-data-dir=${chromiumProfile(profile)}`, '--virtual-time-budget=1000', '--dump-dom', fixtureUrl.href], { encoding: 'utf8', timeout: 15000, killSignal: 'SIGKILL' });
        assert.equal(result.status, 0, result.stderr);
        const match = result.stdout.match(/<pre id="surface-result">([^<]+)<\/pre>/);
        assert.ok(match, 'fixture must publish computed styles');
        return JSON.parse(match[1].replaceAll('&quot;', '"'));
    } finally {
        assert.ok(resolve(profile).startsWith(resolve(tmpdir()) + sep));
        rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
}

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

export async function removeClosedBrowserProfile(profile) {
    assert.ok(resolve(profile).startsWith(resolve(tmpdir()) + sep), 'only an isolated temporary browser profile may be removed');
    // Chrome subprocesses can release profile handles after the main process
    // exits on Windows. Retry only transient filesystem locks, then fail loudly.
    for (let attempt = 0; ; attempt += 1) {
        try { rmSync(profile, { recursive: true, force: true }); return; }
        catch (error) {
            if (attempt >= 40 || !['EPERM', 'EBUSY', 'ENOTEMPTY', 'EACCES'].includes(error.code)) throw error;
            await delay(100);
        }
    }
}


function createCdpClient(socket, commandTimeoutMs) {
    let sequence = 0;
    const pending = new Map();
    socket.addEventListener('message', ({ data }) => {
        const message = JSON.parse(data);
        pending.get(message.id)?.resolve(message);
    });
    const disconnect = () => {
        for (const { reject } of pending.values()) reject(new Error('Browser connection closed'));
        pending.clear();
    };
    socket.addEventListener('error', disconnect);
    socket.addEventListener('close', disconnect);
    return async (method, params = {}, timeout = commandTimeoutMs) => {
        if (socket.readyState !== WebSocket.OPEN) throw new Error('Browser connection closed');
        const id = ++sequence;
        try {
            const reply = new Promise((resolve, reject) => {
                pending.set(id, { resolve, reject });
                socket.send(JSON.stringify({ id, method, params }));
            });
            const response = await within(reply, timeout, `Browser command timed out: ${method}`);
            if (response.error) throw new Error(response.error.message);
            return response.result;
        } finally {
            pending.delete(id);
        }
    };
}

export async function startChromium(prefix, url, { args = [], commandTimeoutMs = 5000 } = {}) {
    assert.ok(chromePath, 'Chrome or Chromium is required');
    const root = mkdtempSync(join(tmpdir(), prefix));
    const profile = chromiumProfile(root);
    let browser, closed, socket, startupError;
    async function stop() {
        await stopChild(browser, closed, socket);
        await removeClosedBrowserProfile(root);
    }
    try {
        browser = spawn(chromePath, [
            '--headless=new', ...chromiumNetworkArgs(), '--disable-gpu', '--no-sandbox', '--disable-extensions',
            `--user-data-dir=${profile}`, '--remote-debugging-port=0', ...args, url,
        ], { stdio: 'ignore' });
        closed = new Promise(resolve => browser.once('close', resolve));
        browser.once('error', error => { startupError = error; });
        // The file is private to this launch. Never close a browser found by guessing a port.
        let endpoint;
        for (const deadline = Date.now() + 6000; Date.now() < deadline; await delay(50)) {
            if (startupError) throw startupError;
            if (browser.exitCode !== null || browser.signalCode !== null) throw new Error('Chrome exited before DevTools was ready');
            try {
                const port = Number(readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]);
                if (!port) continue;
                const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1000) });
                const page = (await response.json()).find(target => target.type === 'page' && target.url === new URL(url).href);
                if (page?.webSocketDebuggerUrl?.startsWith(`ws://127.0.0.1:${port}/devtools/page/`)) {
                    endpoint = page.webSocketDebuggerUrl;
                    break;
                }
            } catch (error) {
                if (error.code && error.code !== 'ENOENT') throw error;
            }
        }
        assert.ok(endpoint, 'Chrome did not expose a debugging page');
        socket = new WebSocket(endpoint);
        await within(new Promise((resolve, reject) => {
            socket.addEventListener('open', resolve, { once: true });
            const failed = () => reject(new Error('Chrome debugging connection failed'));
            socket.addEventListener('error', failed, { once: true });
            socket.addEventListener('close', failed, { once: true });
        }), 5000, 'Chrome debugging connection timed out');
        return { socket, send: createCdpClient(socket, commandTimeoutMs), stop };
    } catch (error) {
        await stop();
        throw error;
    }
}

export async function renderComputedFixtureAtViewport(fixtureUrl, profilePrefix, width, height) {
    const client = await startChromium(profilePrefix, fixtureUrl.href, { args: ['--no-proxy-server'] });
    try {
        await client.send('Emulation.setDeviceMetricsOverride', {
            width, height, deviceScaleFactor: 1, mobile: false
        });
        await client.send('Runtime.evaluate', {
            expression: 'document.getElementById("surface-result").textContent = ""'
        });
        await client.send('Page.reload');
        for (let attempt = 0; attempt < 200; attempt += 1) {
            const result = await client.send('Runtime.evaluate', {
                expression: 'document.getElementById("surface-result")?.textContent || ""',
                returnByValue: true
            });
            if (result.result.value) return JSON.parse(result.result.value);
            await delay(25);
        }
        throw new Error('computed fixture did not publish results');
    } finally {
        await client.stop();
    }
}

export async function renderHoveredFixture(fixtureUrl, profilePrefix) {
    const client = await startChromium(profilePrefix, fixtureUrl.href, { args: ['--no-proxy-server', '--window-size=1280,960'] });
    try {
        let fixtureReady = false;
        for (let attempt = 0; attempt < 200; attempt += 1) {
            const ready = await client.send('Runtime.evaluate', { expression: 'document.readyState === "complete" && Boolean(document.getElementById("hovered"))' });
            if (ready.result.value) {
                fixtureReady = true;
                break;
            }
            await delay(25);
        }
        assert.ok(fixtureReady, 'hover fixture must finish loading');
        const bounds = await client.send('Runtime.evaluate', { expression: 'JSON.stringify(document.getElementById("hovered").getBoundingClientRect().toJSON())', returnByValue: true });
        const rectangle = JSON.parse(bounds.result.value);
        const normal = await client.send('Runtime.evaluate', { expression: 'JSON.stringify({ border: getComputedStyle(document.querySelector("#hovered .node-glass-bg")).borderTopColor, shadow: getComputedStyle(document.querySelector("#hovered .node-glass-bg")).boxShadow })', returnByValue: true });
        await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1, button: 'none', pointerType: 'mouse' });
        await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rectangle.x + rectangle.width / 2, y: rectangle.y + rectangle.height / 2, button: 'none', pointerType: 'mouse' });
        await delay(250);
        const hovered = await client.send('Runtime.evaluate', { expression: 'JSON.stringify({ matchesHover: document.getElementById("hovered").matches(":hover"), border: getComputedStyle(document.querySelector("#hovered .node-glass-bg")).borderTopColor, shadow: getComputedStyle(document.querySelector("#hovered .node-glass-bg")).boxShadow })', returnByValue: true });
        return { ...JSON.parse(hovered.result.value), normal: JSON.parse(normal.result.value) };
    } finally {
        await client.stop();
    }
}
