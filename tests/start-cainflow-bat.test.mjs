import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const launcher = await readFile(new URL('../start_cainflow.bat', import.meta.url), 'utf8');

test('launcher diagnostics remain cmd-safe across Windows code pages', () => {
    assert.match(launcher, /if exist "%APP_DIR%\.venv\\Scripts\\python\.exe" \([\s\S]*?else if exist "%APP_DIR%python_runtime\\python\.exe"/);
    assert.match(launcher, /:dependencies_missing[\s\S]*?Error: CainFlow desktop dependencies are missing\./);
    assert.match(launcher, /echo\s+%PYTHON_CMD% -m pip install -r requirements\.txt/);
    assert.doesNotMatch(launcher, /[^\x00-\x7F]/);
});

test('source smoke runs isolate backend state and logs under the smoke workspace', async () => {
    const script = await readFile(new URL('../scripts/smoke-test-cainflow.ps1', import.meta.url), 'utf8');
    for (const name of ['DATA', 'WORKFLOWS', 'EXPORTS', 'LOG']) {
        assert.ok(script.includes('CAINFLOW_' + name + '_DIR = Join-Path'));
    }
    assert.ok(script.includes('.scratch\\smoke-runs'));
    assert.match(launcher, /set "?PYTHONDONTWRITEBYTECODE=1/i);
});

test('smoke checks use the announced ephemeral port and never kill by listener', async () => {
    const script = await readFile(new URL('../scripts/smoke-test-cainflow.ps1', import.meta.url), 'utf8');
    assert.doesNotMatch(script, /8767|Get-NetTCPConnection|OwningProcess/);
    assert.ok(script.includes('"--port", "0"'));
    assert.ok(script.includes('WaitForExit'));
});
