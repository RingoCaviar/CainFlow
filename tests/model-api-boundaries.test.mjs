import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('runtime import graph and negative examples enforce model API boundaries', () => {
    const script = fileURLToPath(new URL('./fixtures/model-api/check-boundaries.mjs', import.meta.url));
    execFileSync(process.execPath, ['--experimental-vm-modules', '--no-warnings', script], { windowsHide: true });
});
