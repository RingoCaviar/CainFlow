import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { testWorkspace } from '../scripts/test-workspace.mjs';

function webFixture() {
    const cwd = mkdtempSync(join(testWorkspace(), 'web bundle-'));
    function write(file, content) {
        mkdirSync(join(cwd, dirname(file)), { recursive: true });
        writeFileSync(join(cwd, file), content);
    }
    write('scripts/build-web.mjs', readFileSync('scripts/build-web.mjs'));
    write('web.html', "import('./js/app/web-config.js'); import('./js/app/web-bootstrap.js');");
    write('index.html', '<script>fetch("/api/local")</script>');
    write('js/app/web-config.js', "export const shellPath = './index.html';");
    write('js/app/web-bootstrap.js', "export const lazy = () => import('./lazy.js');");
    write('js/app/lazy.js', 'export const valid = true;');
    write('js/app/private.js', 'private');
    write('log/session.log', 'log');
    write('.scratch/issues/001.md', 'ticket');
    write('data/secrets.json', '{}');
    write('server.py', 'private');
    for (const path of ['js/services/json-body-worker.js', 'js/core/zip-archive-worker.js',
        'js/services/notification-sw.js', 'js/vendor/three.module.js', 'js/vendor/tokenizer.LICENSE',
        'sounds/Sweet_Resolution_notice.mp3', 'LICENSE', 'NOTICE']) write(path, '');
    return { cwd, write };
}

test('Windows menu builds separate Web releases on repeated B selections', { skip: process.platform !== 'win32' }, () => {
    const { cwd, write } = webFixture();
    write('scripts/script-menu.bat', readFileSync('scripts/script-menu.bat'));
    const menu = choice => spawnSync('cmd.exe', ['/d', '/c', 'scripts\\script-menu.bat', choice], {
        cwd, encoding: 'utf8', env: { ...process.env, CAINFLOW_MENU_NO_PAUSE: '1' }, timeout: 15000
    });
    for (const [choice, folder] of [['B', 'web'], ['b', 'web-2'], ['B', 'web-3']]) {
        const result = menu(choice);
        assert.equal(result.status, 0, result.stderr || result.stdout);
        assert.ok(existsSync(join(cwd, 'dist', folder, 'index.html')));
        assert.ok(!existsSync(join(cwd, 'dist', folder, 'keep')));
        write(`dist/${folder}/keep`, folder);
    }
    assert.equal(readFileSync(join(cwd, 'dist/web/keep'), 'utf8'), 'web');
});

test('Web packaging rejects leaked secrets in lazy code and never mixes a previous site into a release', () => {
    const { cwd, write } = webFixture();
    write('js/app/lazy.js', "export const key = 'sk-" + 'x'.repeat(36) + "';");
    const build = () => spawnSync(process.execPath, ['scripts/build-web.mjs', 'site'], { cwd, encoding: 'utf8' });
    const leaked = build();
    assert.notEqual(leaked.status, 0);
    assert.match(leaked.stderr, /Possible embedded credential in js\/app\/lazy.js/);
    assert.doesNotMatch(leaked.stderr, /x{36}/);
    assert.equal(existsSync(join(cwd, 'site')), false);
    write('js/app/lazy.js', "import '../../data/secrets.json' with { type: 'json' };");
    assert.match(build().stderr, /outside Web allowlist/);
    write('js/app/lazy.js', 'export const valid = true;');
    const result = build();
    assert.equal(result.status, 0, result.stderr);
    const resources = readdirSync(join(cwd, 'site'), { recursive: true }).map(name => name.replaceAll('\\', '/'));
    assert.ok(resources.some(name => name.endsWith('/js/app/lazy.js')));
    for (const path of ['js/app/private.js', 'log/session.log', '.scratch/issues/001.md', 'data/secrets.json', 'server.py']) {
        assert.equal(resources.some(name => name.endsWith(path)), false);
    }
    write('site/keep', 'existing');
    assert.notEqual(build().status, 0);
    assert.equal(readFileSync(join(cwd, 'site/keep'), 'utf8'), 'existing');
});

test('Web startup ships a minimal rotating vector logo', () => {
    const html = readFileSync('web.html', 'utf8');
    const startup = html.match(/<main id="web-startup"[\s\S]*?<\/main>/)?.[0] ?? '';
    assert.match(startup, /<svg\b[\s\S]*<path\b/);
    assert.match(startup, /class="startup-mark"/);
    assert.match(startup, /viewBox="0 0 128 128"/);
    assert.match(startup, /class="startup-wordmark"[^>]*>CainFlow<\/div>/);
    assert.doesNotMatch(startup, /class="startup-(?:flow|stream|lens|pulse|orbit|node|wire|progress)/);
    assert.doesNotMatch(startup, /<(?:img|video|canvas)\b/i);
    assert.doesNotMatch(html, /@keyframes cainflow-startup-flow/);
    assert.match(html, /\.startup-mark\s*\{[^}]*animation:\s*cainflow-startup-rotate 2\.8s linear infinite/s);
    assert.match(html, /@keyframes cainflow-startup-rotate\s*\{\s*to\s*\{\s*transform:\s*rotate\(360deg\);\s*\}\s*\}/);
    assert.match(html, /prefers-reduced-motion:\s*reduce/);
    assert.match(html, /#web-startup\[data-state="error"\] \.startup-mark\s*\{\s*animation:\s*none;\s*\}/);
    assert.match(html, /#web-startup\[data-state="leaving"\]\s*\{[^}]*pointer-events:\s*none/);
    assert.ok(Buffer.byteLength(html) < 32 * 1024, `startup shell grew to ${Buffer.byteLength(html)} bytes`);
});
