// Build only reachable browser code. Never copy a workspace or serve the source tree.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const script = fileURLToPath(import.meta.url);
const root = dirname(dirname(script));
const localOnly = new Set([
    'js/app/bootstrap.js', 'js/services/desktop-bridge.js', 'js/services/browser-storage-migration.js'
]);
const extras = [
    'js/services/json-body-worker.js', 'js/core/zip-archive-worker.js',
    'js/services/notification-sw.js', 'sounds/Sweet_Resolution_notice.mp3',
    'js/vendor/three.module.js', 'js/vendor/tokenizer.LICENSE', 'LICENSE', 'NOTICE'
];

function dependency(parent, reference) {
    if (!reference.startsWith('./') && !reference.startsWith('../')) {
        throw new Error('Expected a relative import in ' + parent + ': ' + reference);
    }
    return posix.join(posix.dirname(parent), reference);
}

export function webResources() {
    const files = new Map();
    function read(name) {
        const path = join(root, name);
        if (realpathSync(path) !== path) throw new Error('Unexpected resource link: ' + name);
        return readFileSync(path, name.endsWith('.mp3') ? null : 'utf8');
    }
    function include(name) {
        if (files.has(name)) return;
        if (localOnly.has(name) || !(extras.includes(name) ||
            /^(?:js\/[\w/-]+\.js|js\/features\/model-api\/protocols\/[\w/-]+\.json|css\/[\w/-]+\.css)$/.test(name))) {
            throw new Error('Resource outside Web allowlist: ' + name);
        }
        let content = read(name);
        if (name === 'js/app/web-config.js') {
            content = content.replace("'./index.html'", "'./canvas.html'");
            if (!content.includes("'./canvas.html'")) throw new Error('Missing Web canvas template path');
        }
        files.set(name, content);
        if (name.endsWith('.js')) {
            const module = new vm.SourceTextModule(content, { identifier: name });
            for (const ref of module.dependencySpecifiers) include(dependency(name, ref));
            includeLazyImports(name, content);
        } else if (name.endsWith('.css')) {
            for (const [, ref] of content.matchAll(/@import\s+['"]([^'"]+)['"]/g)) include(dependency(name, ref));
        }
    }

    // The shared settings view also has lazy actions reserved for Local migration.
    function includeLazyImports(name, source) {
        for (const [, ref] of source.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]/g)) {
            const child = dependency(name, ref);
            if (!localOnly.has(child)) include(child);
        }
    }

    const entry = read('web.html');
    const canvas = read('index.html').replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '');
    if (/<script\b|\/api\/|__cainflowRuntime/i.test(canvas)) throw new Error('Local startup in canvas template');
    files.set('index.html', entry);
    files.set('canvas.html', canvas);
    includeLazyImports('web.html', entry);
    for (const [, href] of canvas.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)) include(href);
    extras.forEach(include);
    if (!files.has('js/app/web-config.js') || !files.has('js/app/web-bootstrap.js')) {
        throw new Error('Missing Web entry modules');
    }

    // Check the whole bundle, including lazy code that a browser smoke run might miss.
    for (const [name, content] of files) {
        if (typeof content === 'string' && /-----BEGIN [A-Z ]*PRIVATE KEY-----|\bsk-[\w-]{24,}|["'](?:api_?key|authorization|access_?token)["']\s*:\s*["'][^"']{16,}["']/i.test(content)) {
            throw new Error('Possible embedded credential in ' + name);
        }
    }
    // Keep open tabs on the same release, including workers and lazy imports.
    // A document-wide <base> would redirect SVG fragment references off-page.
    const digest = createHash('sha256');
    digest.update(readFileSync(script));
    for (const [name, content] of files) {
        digest.update(JSON.stringify([name, Buffer.byteLength(content)])).update(content);
    }
    const release = 'releases/' + digest.digest('hex').slice(0, 24) + '/';
    const entryPoint = entry.replace(/(\bimport\s*\(\s*['"]\.\/)js\//g, '$1' + release + 'js/');
    files.delete('index.html');
    files.set('canvas.html', canvas.replaceAll('<link rel="stylesheet" href="', '<link rel="stylesheet" href="./' + release));
    function qualify(name, path) {
        if (!files.has(name)) return;
        const token = "'" + path + "'";
        if (!files.get(name).includes(token)) throw new Error('Missing Web resource reference: ' + path);
        files.set(name, files.get(name).replaceAll(token, "'./" + release + path.replace(/^\.\//, '') + "'"));
    }
    qualify('js/app/web-config.js', './canvas.html');
    qualify('js/features/settings/general-settings.js', 'sounds/Sweet_Resolution_notice.mp3');
    qualify('js/services/system-notification-service.js', './js/services/notification-sw.js');
    const resources = new Map();
    for (const [name, content] of files) resources.set(release + name, content);
    resources.set('index.html', entryPoint);
    return resources;
}

function build(output) {
    const resources = webResources();
    mkdirSync(dirname(output), { recursive: true });
    mkdirSync(output); // Require a new directory. Never merge old releases or remove user files.
    for (const [name, content] of resources) {
        const destination = join(output, name);
        mkdirSync(dirname(destination), { recursive: true });
        writeFileSync(destination, content, { flag: 'wx' });
    }
    console.log('Created', resources.size, 'Web resources in', output);
}

if (process.argv[1] === script) {
    if (!process.argv[2]) throw new Error('Usage: node scripts/build-web.mjs <new-output-directory>');
    if (vm.SourceTextModule) {
        build(resolve(process.argv[2]));
    } else {
        // Parse imports without evaluating any application module.
        execFileSync(process.execPath, ['--experimental-vm-modules', script, process.argv[2]], { stdio: 'inherit' });
    }
}
