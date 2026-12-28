import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

function listJavaScriptFiles(directory) {
    return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
        const path = resolve(directory, entry.name);
        if (entry.isDirectory()) return listJavaScriptFiles(path);
        return entry.isFile() && entry.name.endsWith('.js') ? [path] : [];
    });
}

test('application decisions do not use browser alert, confirm or prompt', () => {
    const globals = /\b(?:window|windowRef|globalThis|defaultView|self)\s*\??(?:\.\s*(?:alert|confirm|prompt)\b|\.?\[['"](?:alert|confirm|prompt)['"]\])/;
    const direct = /\b(?:alert|confirm|prompt)\s*(?:\?\.)?\s*\(/;
    const defaults = /(?:[=:]\s*(?:alert|confirm)|\bpromptRef\s*[=:]\s*prompt)\s*(?:[,;}]|$)/;
    for (const file of [resolve('index.html'), resolve('index.js'), ...listJavaScriptFiles(resolve('js'))]) {
        if (file.startsWith(resolve('js/vendor'))) continue;
        const source = readFileSync(file, 'utf8');
        // These two domain callbacks receive an explicit decision function from the UI.
        const injected = file === resolve('js/features/media/missing-media-actions.js')
            || file === resolve('js/features/persistence/retired-save-nodes.js');
        const lines = source.split('\n');
        for (const [index, line] of lines.entries()) {
            const code = injected ? line.replace(/await confirm\(/, '') : line;
            if (globals.test(code) || direct.test(code) || defaults.test(code)) {
                assert.fail(`${file}:${index + 1} use app-dialogs.js for in-app decisions`);
            }
        }
    }
});

test('every application ES module can be instantiated', () => {
    const files = [
        resolve('index.js'),
        ...listJavaScriptFiles(resolve('js'))
    ];
    const script = [
        "const { readFileSync } = require('node:fs');",
        "const vm = require('node:vm');",
        "for (const file of JSON.parse(readFileSync(0, 'utf8'))) {",
        "  new vm.SourceTextModule(readFileSync(file, 'utf8'), { identifier: file });",
        "}"
    ].join('\n');
    const result = spawnSync(process.execPath, [
        '--experimental-vm-modules',
        '-e',
        script
    ], { encoding: 'utf8', input: JSON.stringify(files) });

    assert.ifError(result.error);

    assert.equal(result.status, 0, result.stderr || result.stdout);
});
