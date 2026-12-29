import { SourceTextModule } from 'node:vm';
import { readdirSync, readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const root = fileURLToPath(new URL('../../../js/', import.meta.url));
const core = 'features/model-api/';
const caller = /^(?:nodes|features\/(?:execution|conversation|prompt-agent|visual-style|ecommerce-image-set|canvas-mcp))\//;
// Cap each existing host-side media read or legacy task operation, even inside an allowed file.
const hostCalls = new Map([
    ['features/execution/execution-core.js', { fetchRef: 7, getProxyHeaders: 2, resolveProviderUrl: 1 }],
    ['features/execution/async-media-execution.js', { resolveProviderUrl: 5 }],
    ['features/execution/media-task-runtime.js', { resolveProviderUrl: 1 }],
    ['features/execution/video-references.js', { fetchRef: 1 }],
    ['features/execution/protocols/index.js', { fetch: 1 }],
    ['features/prompt-agent/prompt-agent-controller.js', { fetch: 1 }],
    ['features/prompt-agent/prompt-agent-web-image.js', { fetchRef: 2 }],
    ['features/ecommerce-image-set/commerce-image-set-export-dialog.js', { fetch: 1 }],
    ['features/canvas-mcp/saved-canvas-provider-execution.js', { requestProvider: 3, resolveProviderUrl: 4 }],
    ['features/canvas-mcp/saved-canvas-worker.mjs', { requestProvider: 1 }]
]);
const directCalls = new Set(['fetchRef', 'getProxyHeaders', 'requestProvider', 'resolveProviderUrl',
    'fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource']);
const textClient = /^features\/(?:execution\/(?:chat-request-plan|model-runtime)|conversation\/conversation-execution-service|prompt-agent\/prompt-agent-(?:model|search|compaction|request|visual-review)|visual-style\/visual-style-analysis|ecommerce-image-set\/commerce-image-set-plan)\.js$/;

// Parse static imports and re-exports without linking or evaluating the source.
// Token checks cover common literal dynamic imports and prohibited calls in this small core.
function violations(path, source) {
    const inside = path.startsWith(core);
    const business = caller.test(path);
    const remaining = { ...hostCalls.get(path) };
    const text = textClient.test(path);
    const usesApi = inside || source.includes('model-api');
    const platform = name => name === core + 'index.js' || name === core + 'transport/legacy-ark.js' ||
        posix.basename(name).startsWith('web-');
    const standalone = inside && !platform(path);
    const adapter = path.startsWith(core + 'adapters/');
    const transport = path.startsWith(core + 'transport/');
    const deps = [...new SourceTextModule(source).dependencySpecifiers];
    const errors = new Set();
    const tokens = [...source.matchAll(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|[\w$]+|===|!==|[^\s]/g)]
        .map(m => m[0]).filter(s => !s.startsWith('//') && !s.startsWith('/*'));
    for (const [i, word] of tokens.entries()) {
        const next = tokens[i + 1];
        if (word === 'import' && next === '(') {
            const spec = tokens[i + 2];
            if (/^['"`]/.test(spec)) deps.push(spec.slice(1, -1));
            if (inside) errors.add('dynamic-core-import');
        }
        if (business) {
            const call = next === '(' || (next === '?' && tokens[i + 2] === '.' && tokens[i + 3] === '(');
            if (call && directCalls.has(word)) {
                if (remaining[word]) remaining[word]--;
                else errors.add('direct-request');
            }
            if (word === '.' && next === 'apikey' && path !== 'features/execution/workflow-runner.js' &&
                path !== 'features/prompt-agent/prompt-agent-provider.js') errors.add('wire-field');
            if (word === '.' && ['usageMetadata', 'groundingMetadata', 'output_text', 'finish_reason'].includes(next)) errors.add('wire-field');
            if (word === '.' && next === 'choices' && (tokens[i + 2] === '[' ||
                (tokens[i + 2] === '?' && tokens[i + 3] === '.' && tokens[i + 4] === '['))) errors.add('wire-field');
            if (text && ['protocol', 'protocolId', 'upstreamModelId'].includes(word) && ['===', '!=='].includes(next) &&
                /^['"]/.test(tokens[i + 2])) errors.add('protocol-branch');
        }
        if (!transport && /^(?:['"]?authorization['"]?|['"]x-api-key['"])$/i.test(word) &&
            next === ':' && tokens[i + 2]?.match(/^['"`]/)) errors.add('auth');
        if (!usesApi) continue;
        if (!transport && ['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource'].includes(word) && next === '(') errors.add('network');
        if (standalone && ['document', 'window', 'localStorage', 'sessionStorage', 'indexedDB'].includes(word) &&
            next === '.') errors.add('ui');
        if (inside && ['eval', 'Function'].includes(word) && next === '(') errors.add('code');
        if (!inside && ['providerId', 'modelId', 'upstreamModelId'].includes(word) &&
            ['===', '!=='].includes(next) && /^['"]/.test(tokens[i + 2])) errors.add('vendor-branch');
        if (!inside && word === '.' && ['choices', 'output_text', 'groundingMetadata'].includes(next)) errors.add('raw-response');
    }
    for (const spec of deps) {
        const target = spec.startsWith('.') ? posix.join(posix.dirname(path), spec) : spec.replace(/^\/?js\//, '');
        if (!inside && target.startsWith(core) && target !== core + 'index.js') errors.add('private-import');
        if (inside && !target.startsWith(core)) errors.add('external');
        if (standalone && platform(target)) errors.add('platform-dependency');
        if (adapter && !target.startsWith(core + 'adapters/') && !target.startsWith(core + 'contracts/')) errors.add('adapter-dependency');
        if (transport && !target.startsWith(core + 'transport/') && !target.startsWith(core + 'contracts/')) errors.add('transport-dependency');
        if (inside && !adapter && target.startsWith(core + 'adapters/') &&
            !(path === core + 'client.js' && target === core + 'adapters/catalog.js')) errors.add('family-dependency');
    }
    return [...errors];
}

const consumer = 'features/agent/use.js', family = core + 'adapters/example.js';
for (const [path, source, code] of [
    ['features/execution/image-request-plan.js', "fetchRef('/proxy')", 'direct-request'],
    ['features/canvas-mcp/saved-canvas-execution.js', "globalThis.fetch('/v1/images/generations')", 'direct-request'],
    ['features/prompt-agent/new-tool.js', 'result?.choices?.[0].message.content', 'wire-field'],
    ['features/conversation/new-action.js', 'fetchRef?.(url)', 'direct-request'],
    ['features/prompt-agent/prompt-agent-controller.js', "fetch(url); fetch('/v1/chat/completions')", 'direct-request'],
    ['nodes/new-node.js', "const headers = { Authorization: 'Bearer x' }", 'auth'],
    ['features/execution/new-operation.js', 'provider.apikey', 'wire-field'],
    ['features/prompt-agent/prompt-agent-search.js', "fetchRef('/proxy')", 'direct-request'],
    ['features/execution/chat-request-plan.js', 'response.choices[0].message.content', 'wire-field'],
    ['features/execution/model-runtime.js', "if (model.protocol === 'google') {}", 'protocol-branch'],
    ['features/prompt-agent/prompt-agent-model.js', 'const key = provider.apikey', 'wire-field'],
    [consumer, "export { chat } from '../model-api/adapters/chat.js'", 'private-import'],
    [consumer, "import('../model-api/resolution/plan.js')", 'private-import'],
    [consumer, "import '../model-api/index.js'; payload.choices[0]", 'raw-response'],
    [consumer, "import '../model-api/index.js'; if (d.providerId === 'vendor') {}", 'vendor-branch'],
    [consumer, "import '../model-api/core.js'", 'private-import'],
    [core + 'media/client.js', "import '../transport/web-media.js'", 'platform-dependency'],
    [core + 'core.js', "export * from './index.js'", 'platform-dependency'],
    [core + 'media/image-plan.js', "globalThis.indexedDB.open('store')", 'ui'],
    [family, "import '../../ui/view.js'", 'external'],
    [family, "import '../execution/execution.js'", 'adapter-dependency'],
    [family, "globalThis.fetch('/x')", 'network'],
    [family, "document.querySelector('x')", 'ui'],
    [family, "const headers = { Authorization: 'Bearer x' }", 'auth'],
    [core + 'profiles/config.js', "new Function('return true')", 'code'],
    [core + 'transport/client.js', "import '../profiles/registry.js'", 'transport-dependency'],
    [core + 'client.js', "import './adapters/google.js'", 'family-dependency']
]) assert.ok(violations(path, source).includes(code), code);
assert.deepEqual(violations(family, "/* fetch('x') */ const note = 'window.document';"), []);
assert.deepEqual(violations('features/prompt-agent/prompt-agent-controller.js', 'fetch(url)'), []);

for (const name of readdirSync(root, { recursive: true })) {
    const path = name.replaceAll('\\', '/');
    if (!/\.m?js$/.test(path) || path.startsWith('vendor/')) continue;
    const source = readFileSync(posix.join(root.replaceAll('\\', '/'), path), 'utf8');
    if (!caller.test(path) && !path.startsWith(core) && !source.includes('model-api')) continue;
    assert.deepEqual(violations(path, source), [], path);
}
