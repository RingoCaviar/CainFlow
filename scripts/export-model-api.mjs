// Export only the static import graph. Do not evaluate application code or copy platform secrets.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const script = fileURLToPath(import.meta.url);
const root = fileURLToPath(new URL('../', import.meta.url));

function build(output) {
    const files = new Map();
    function include(name) {
        if (files.has(name)) return;
        if (!/^(?:[\w-]+\/)*[\w-]+\.(?:js|json)$/.test(name) ||
            /(?:^|\/)(?:index|web-[\w-]+|legacy-ark)\.js$/.test(name)) {
            throw Error('Unexpected standalone dependency: ' + name);
        }
        const content = readFileSync(join(root, 'js/features/model-api', name), 'utf8');
        files.set(name, content);
        if (name.endsWith('.json')) return;
        const entry = new vm.SourceTextModule(content, { identifier: name });
        for (const ref of entry.dependencySpecifiers) {
            if (!ref.startsWith('./') && !ref.startsWith('../')) throw Error('External dependency: ' + ref);
            include(posix.join(posix.dirname(name), ref));
        }
    }
    include('core.js');
    files.set('package.json', JSON.stringify({ private: true, type: 'module', exports: './core.js' }, null, 2) + '\n');
    for (const name of ['LICENSE', 'NOTICE']) files.set(name, readFileSync(join(root, name)));
    files.set('README.md', readFileSync(join(root, 'docs/architecture/model-api/standalone.md')));
    mkdirSync(dirname(output), { recursive: true });
    mkdirSync(output);
    for (const [name, content] of files) {
        const path = join(output, name);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, content, { flag: 'wx' });
    }
    console.log('Exported', files.size, 'files to', output);
}

if (!process.argv[2]) throw Error('Usage: node scripts/export-model-api.mjs <new-output-directory>');
if (vm.SourceTextModule) build(resolve(process.argv[2]));
else execFileSync(process.execPath, ['--experimental-vm-modules', script, process.argv[2]], {
    stdio: 'inherit', windowsHide: true
});
