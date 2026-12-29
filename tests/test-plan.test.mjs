import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { testWorkspace as tmpdir } from '../scripts/test-workspace.mjs';
import { join, resolve, sep } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { changedFiles, loadManifest, selectTests, validateManifest, discoverTests } from '../scripts/test-plan.mjs';
import { commandsFor, executeCommands, parseOptions, createReportWriter } from '../scripts/run-tests.mjs';
import { chromiumNetworkArgs } from './helpers/browser-theme-fixture.mjs';
import { startTiming, saveTiming } from '../scripts/full-timing.mjs';
import { readdirSync } from 'node:fs';

test('full timing records individual Node, browser and unittest cases without replaying commands', t => {
    const dir = mkdtempSync(join(tmpdir(), 'timing-'));
    t.after(() => removeTestDirectory(dir));
    const fixture = join(dir, 'sample.test.mjs');
    writeFileSync(fixture, "import test from 'node:test';test('safe </script>',()=>{});test.skip('skip',()=>{});");
    writeFileSync(join(dir, 'sample_timing.py'), 'import unittest\nclass Cases(unittest.TestCase):\n    def test_item(self): pass\n');
    const plan = { changed: [], effectiveMode: 'full', phases: { fast: [fixture], integration: [],
        browser: [fixture], python: ['sample_timing.py'] } };
    const commands = commandsFor(plan, parseOptions([])).slice(3);
    const finish = startTiming(commands, dir, dir);
    const env = { ...process.env, PYTHONPATH: dir };
    delete env.NODE_TEST_CONTEXT;
    for (const { command, args, input } of commands) {
        if (input) args[args.indexOf('--timings') + 1] = join(dir, 'cache.json');
        execFileSync(command, args, { env, input, stdio: 'pipe' });
    }
    const result = finish({ complete: true, notRun: [], results: [] });
    assert.deepEqual(result.missingTimings, []);
    const html = readFileSync(join(dir, 'full-timings', result.timingFile), 'utf8');
    assert.ok(!html.includes('safe </script>'));
    const rows = JSON.parse(html.match(/const data = (.+);/)[1]).rows;
    for (const phase of ['fast','browser','Python']) {
        assert.ok(rows.some(row => row.phase === phase && row.kind === '用例' && row.ms >= 0 && row.status === '通过'));
    }
    assert.equal(rows.filter(row => row.kind === '用例' && row.status === '跳过').length, 2);
    assert.ok(rows.some(row => row.kind === '文件' && row.file === 'sample_timing.py'));
});

test('timing cleanup bounds generated reports and preserves neighboring files', t => {
    const scratch = mkdtempSync(join(tmpdir(), 'timing-retention-'));
    t.after(() => removeTestDirectory(scratch));
    const standalone = join(scratch, 'full-timings');
    saveTiming(standalone, {});
    const other = join(standalone, 'full-1000000000000-' + 'a'.repeat(36) + '.html');
    writeFileSync(other, 'unrelated');
    const refreshed = [];
    const dirs = [standalone];
    for (const tag of ['v1.2.3','v1.2.3','v1.2.4',undefined]) {
        if (tag && !dirs.includes(join(scratch,'release-reports',tag,'timings'))) dirs.push(join(scratch,'release-reports',tag,'timings'));
        const finish = startTiming([],scratch,scratch,tag,old => refreshed.push(old));
        const {timingFile} = finish({ complete:true, notRun:[], results:[] });
        assert.deepEqual(dirs.flatMap(dir => readdirSync(dir)).filter(file => !other.endsWith(file)),[timingFile]);
        assert.equal(readFileSync(other,'utf8'),'unrelated');
    }
    assert.deepEqual(refreshed,['v1.2.3','v1.2.3','v1.2.4']);
});

function removeTestDirectory(directory) {
    const target = resolve(directory);
    assert.ok(target.startsWith(resolve(tmpdir()) + sep));
    rmSync(target, { recursive: true, force: true });
}

test('test workspaces isolate children and reclaim an interrupted run without touching neighbors', () => {
    const moduleUrl = new URL('../scripts/test-workspace.mjs', import.meta.url).href;
    const code = "import { testWorkspace } from " + JSON.stringify(moduleUrl) + "; const dir=testWorkspace();";
    const env = { ...process.env };
    delete env.CAINFLOW_TEST_RUN;
    const launch = extra => execFileSync(process.execPath, ['--input-type=module', '-e', code + extra], { env, encoding: 'utf8' });
    const interrupted = launch("process.removeAllListeners('exit'); process.stdout.write(dir);");
    assert.ok(existsSync(join(interrupted, '.owner')));
    const parent = resolve(interrupted, '..');
    const unknown = mkdtempSync(join(parent, 'unmarked-'));
    const reused = mkdtempSync(join(parent, `run-${process.pid}-`));
    const marker = join(reused, '.owner');
    writeFileSync(marker, reused.split(sep).pop());
    utimesSync(marker, 1, 1); // This live PID started long after the previous run.
    try {
        const clean = launch("process.stdout.write(JSON.stringify([dir,process.env.TEMP,process.env.CAINFLOW_LOG_DIR]));");
        const [dir, temp, log] = JSON.parse(clean);
        assert.equal(temp, dir);
        assert.equal(log, join(dir, 'log'));
        assert.equal(existsSync(interrupted), false);
        assert.equal(existsSync(dir), false);
        assert.ok(existsSync(unknown));
        assert.equal(existsSync(reused), false);
    } finally {
        rmSync(unknown, { recursive: true });
    }
});

test('an interrupted final directory removal keeps ownership for a later retry', () => {
    const moduleUrl = new URL('../scripts/test-workspace.mjs', import.meta.url).href;
    const env = { ...process.env };
    delete env.CAINFLOW_TEST_RUN;
    const launch = setup => execFileSync(process.execPath, ['--input-type=module', '-e', `
        import fs from 'node:fs';
        import { syncBuiltinESMExports } from 'node:module';
        import { testWorkspace } from ${JSON.stringify(moduleUrl)};
        const dir = testWorkspace();
        ${setup}
        process.stdout.write(dir);
    `], { env, encoding: 'utf8' });
    const dir = launch(`
        const remove = fs.rmdirSync;
        fs.rmdirSync = (path, ...args) => {
            if (path === dir) throw Object.assign(new Error('locked'), { code: 'EBUSY' });
            return remove(path, ...args);
        };
        syncBuiltinESMExports();
    `);
    assert.equal(resolve(dir, '..'), fileURLToPath(new URL('../.scratch/test-runs', import.meta.url)));
    assert.match(dir.split(sep).pop(), /^run-\d+-[A-Za-z0-9]{6}$/);
    try {
        assert.ok(existsSync(join(dir, '.owner')));
        const marker = join(dir, 'pid-' + process.pid);
        writeFileSync(marker, '');
        launch('');
        assert.ok(existsSync(dir), 'live worker still owns the workspace');
        rmSync(marker);
        launch('');
        assert.equal(existsSync(dir), false);
    } finally {
        if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    }
});

test('isolated Chromium launches use the upstream Windows loopback workaround only on Windows', () => {
    assert.deepEqual(chromiumNetworkArgs('win32'), ['--test-type', '--disable-features=TcpPortRandomizationWin']);
    assert.deepEqual(chromiumNetworkArgs('linux'), []);
    assert.deepEqual(chromiumNetworkArgs('darwin'), []);
    const expected = process.platform === 'win32' ? ['--test-type', '--disable-features=TcpPortRandomizationWin'] : [];
    assert.deepEqual(chromiumNetworkArgs(), expected);
});

const root = fileURLToPath(new URL('../', import.meta.url));
const fixture = () => ({ groups: ['ui', 'update', 'diagnostics'], rules: [
    { pattern: '^js/ui/', groups: ['ui'] },
    { pattern: '^js/update/', groups: ['update'] },
    { pattern: '^js/core/', tests: ['tests/logic.test.mjs'] },
    { pattern: '^docs/', ignore: true },
], tests: {
    'tests/logic.test.mjs': { tier: 'fast', groups: ['ui'], sources: ['js/ui/logic.js'] },
    'tests/dialog.test.mjs': { tier: 'browser', groups: ['ui'] },
    'tests/restart.test.mjs': { tier: 'integration', groups: ['update'] },
    'tests/test_restart.py': { tier: 'python', groups: ['update'] },
    'tests/diagnostics.test.mjs': { tier: 'browser', groups: ['diagnostics'], sources: ['js/update/diagnostics.js'], full: false, reason: 'Specialized diagnostics' },
} });

test('daily suggests candidate groups without scheduling unrelated module peers', () => {
    const plan = selectTests(fixture(), { changed: ['js/update/controller.js'] });
    assert.equal(plan.effectiveMode, 'daily');
    assert.deepEqual(Object.values(plan.phases).flat(), []);
    assert.deepEqual(plan.uncovered, ['js/update/controller.js']);
    assert.deepEqual(plan.suggestedGroups, ['update']);
    const manual = selectTests(fixture(), { changed: ['js/update/controller.js'], groups: ['update'] });
    assert.deepEqual(manual.phases.integration, ['tests/restart.test.mjs']);
    assert.deepEqual(manual.phases.python, ['tests/test_restart.py']);
    assert.deepEqual(manual.uncovered, ['js/update/controller.js']);
});

test('direct source coverage takes precedence over unrelated module peers', () => {
    const plan = selectTests(fixture(), { changed: ['.\\js\\ui\\logic.js', 'js/update/diagnostics.js'] });
    assert.deepEqual(plan.changed, ['js/ui/logic.js', 'js/update/diagnostics.js']);
    assert.deepEqual(plan.phases.fast, ['tests/logic.test.mjs']);
    assert.deepEqual(plan.phases.browser, ['tests/diagnostics.test.mjs']);
    assert.deepEqual(plan.phases.integration, []);
    assert.deepEqual(plan.phases.python, []);
});

test('manual groups add coverage and changed test files run without their module peers', () => {
    const plan = selectTests(fixture(), { changed: ['tests/restart.test.mjs'], groups: ['ui'] });
    assert.deepEqual(Object.values(plan.phases).flat().sort(), ['tests/dialog.test.mjs', 'tests/logic.test.mjs', 'tests/restart.test.mjs']);
    assert.throws(() => selectTests(fixture(), { groups: ['typo'] }), /Unknown group/);
});

test('shared changes select named tests and unknown changes identify missing coverage without escalating', () => {
    const plan = selectTests(fixture(), { changed: ['js/core/state.js', 'new-subsystem/source.js', 'constructor'] });
    assert.equal(plan.effectiveMode, 'daily');
    assert.deepEqual(Object.values(plan.phases).flat(), ['tests/logic.test.mjs']);
    assert.deepEqual(plan.uncovered, ['constructor', 'new-subsystem/source.js']);
});

test('unchanged or docs-only daily runs select no tests', () => {
    for (const changed of [[], ['docs/help.md']]) {
        const plan = selectTests(fixture(), { changed });
        assert.deepEqual(Object.values(plan.phases).flat(), []);
        assert.deepEqual(plan.uncovered, []);
    }
});

test('explicit full excludes specialized tests unless their group is requested', () => {
    const manifest = fixture();
    const changed = ['js/update/diagnostics.js'];
    const plan = selectTests(manifest, { mode: 'full', changed });
    assert.equal(plan.effectiveMode, 'full');
    assert.deepEqual(Object.values(plan.phases).flat().sort(), Object.keys(manifest.tests).filter(file => manifest.tests[file].full !== false).sort());
    const extended = selectTests(manifest, { mode: 'full', changed, groups: ['diagnostics'] });
    assert.deepEqual(Object.values(extended.phases).flat().sort(), Object.keys(manifest.tests).sort());
});

test('test inventory rejects unregistered, stale and incorrectly classified tests', () => {
    const manifest = fixture(), paths = Object.keys(manifest.tests);
    assert.throws(() => validateManifest(manifest, [...paths, 'tests/new.test.mjs']), /Unregistered: tests\/new/);
    assert.throws(() => validateManifest(manifest, paths.slice(1)), /Missing files: tests\/logic/);
    manifest.tests['tests/test_restart.py'].tier = 'fast';
    assert.throws(() => validateManifest(manifest, paths), /Invalid test registration/);
    const missingReason = fixture();
    delete missingReason.tests['tests/diagnostics.test.mjs'].reason;
    assert.throws(() => validateManifest(missingReason, paths), /Invalid test registration: tests\/diagnostics/);
    const missingTest = fixture();
    missingTest.rules[2].tests.push('tests/missing.test.mjs');
    assert.throws(() => validateManifest(missingTest, paths), /Unregistered test in rule/);
});

test('repository inventory is exhaustive and full commands schedule each included test exactly once', () => {
    const manifest = loadManifest(root), plan = selectTests(manifest, { mode: 'full' });
    const scheduled = Object.values(plan.phases).flat();
    const specialized = Object.keys(manifest.tests).filter(file => manifest.tests[file].full === false);
    assert.ok(specialized.length);
    assert.deepEqual([...scheduled, ...specialized].sort(), discoverTests(root));
    assert.equal(new Set(scheduled).size, scheduled.length);
    const commands = commandsFor(plan, parseOptions([]));
    assert.equal(commands.filter(command => command.label === 'Python tests').length, 1);
    const jsArgs = commands.flatMap(command => command.input ? JSON.parse(command.input) : command.args.filter(arg => arg.endsWith('.test.mjs')));
    assert.deepEqual(jsArgs.sort(), scheduled.filter(path => path.endsWith('.mjs')).sort());
    assert.ok(commands.find(command => command.label.startsWith('fast')).args.includes('--test-concurrency=4'));
    assert.ok(commands.find(command => command.label.startsWith('browser')).args.includes('--concurrency'));
    assert.equal(commands.find(command => command.label.startsWith('browser')).args.at(2), '2');
    const browserCommands = commands.filter(command => command.label.startsWith('browser'));
    assert.equal(browserCommands.length, 1, 'browser files share one continuous queue');
    assert.deepEqual(JSON.parse(browserCommands[0].input), plan.phases.browser);
    assert.ok(browserCommands[0].args.join(' ').length < 2000, 'file lists travel through stdin rather than the Windows command line');
});

test('theme and winter matrices follow their source changes and explicit full groups', () => {
    const manifest = loadManifest(root);
    const defaults = selectTests(manifest, { mode: 'full' }).phases.browser;
    for (const [group, path, representative, matrix] of [
        ['theme', 'css/themes/pink.css', 'node-parameter-style-browser', 'node-parameter-style-matrix-browser'],
        ['theme', 'css/themes/pink.css', 'theme-color-audit-browser', 'theme-live-color-audit-browser'],
        ['theme', 'tests/visual-baselines/settings-theme-surface/dark.png', 'settings-theme-surface-browser', 'settings-theme-visual'],
        ['ui', 'js/features/ui/winter-snow.js', 'winter-snow-browser', 'winter-snow-effects-browser']
    ]) {
        const file = 'tests/' + matrix + '.test.mjs';
        assert.ok(defaults.includes('tests/' + representative + '.test.mjs'));
        assert.ok(!defaults.includes(file), file);
        assert.ok(selectTests(manifest, { mode: 'full', groups: [group] }).phases.browser.includes(file), file);
        assert.ok(selectTests(manifest, { changed: [path] }).phases.browser.includes(file), path);
    }
});

test('only verified additions to private log fields may defer the browser diagnostics import', t => {
    const dir = mkdtempSync(join(tmpdir(), 'log-selection-'));
    t.after(() => removeTestDirectory(dir));
    const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
    for (const path of ['scripts', 'tests/helpers', 'js/services']) mkdirSync(join(dir, path), { recursive: true });
    const write = (file, text) => writeFileSync(join(dir, file), text);
    const api = 'js/services/api-client.js';
    const helper = 'tests/helpers/app-browser.mjs';
    const before = 'const PRIVATE_LOG_FIELDS = /^(?:prompt|enhanced[_-]?prompt|inline_?data|(?:image|video)s?)$/i;\n';
    const after = before.replace('enhanced', '(?:enhanced|negative)').replace('(?:image', 'image_tail|(?:image');
    write(api, before);
    for (const path of [helper, 'tests/helpers/browser-theme-fixture.mjs', 'tests/helpers/test-process.mjs']) {
        write(path, readFileSync(join(root, path)));
    }
    write('tests/helpers/other.mjs', "import './app-browser.mjs'; import '../../js/services/api-client.js';");
    const registration = JSON.parse(readFileSync(join(root, 'scripts/test-groups.json'), 'utf8'));
    const testPath = name => 'tests/' + name + '.test.mjs';
    const tests = {};
    const add = (name, extra = '', sources = []) => {
        write(testPath(name), "import './helpers/app-browser.mjs';\n" + extra);
        tests[testPath(name)] = { tier: 'browser', groups: ['ui'], sources };
    };
    add('layout');
    add('direct', "import '../js/services/api-client.js';");
    add('nested', "import './helpers/other.mjs';");
    add('registered', '', [api]);
    add('explicit');
    add('step-user', "await app.step('submit', run);");
    add('mixed', '', ['js/media.js']);
    add('not-browser');
    tests[testPath('not-browser')].tier = 'integration';
    const rules = registration.rules.filter(rule => new RegExp(rule.pattern).test(api) && rule.tests);
    for (const rule of rules) for (const path of rule.tests) {
        tests[path] = { tier: 'browser', groups: ['ui'] };
        write(path, "import './helpers/app-browser.mjs';");
    }
    rules.push({ pattern: '^js/services/api-client\\.js$', tests: [testPath('explicit')] });
    write('scripts/test-groups.json', JSON.stringify({ tests, groups: ['ui'], rules,
        helperReferences: registration.helperReferences }));
    git('init');
    git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'base');

    const plan = (changed = [api], base) => selectTests(loadManifest(dir, { changed, base }), { changed });
    const broad = selectTests(loadManifest(dir), { changed: [api] });
    const layout = testPath('layout');
    assert.deepEqual(broad.phases.integration, [testPath('not-browser')]);
    assert.ok(broad.phases.browser.includes(layout));
    write(api, after);
    const narrow = plan();
    assert.deepEqual(narrow.phases.integration, broad.phases.integration);
    assert.deepEqual(narrow.phases.browser, broad.phases.browser.filter(file => ![layout, testPath('mixed')].includes(file)));
    for (const name of ['direct', 'nested', 'registered', 'explicit', 'step-user', 'api-client-detail-sanitization',
        'startup-reload-app-browser', 'log-panel-app-browser', 'browser-operation-diagnostics', 'video-request-preview',
        'provider-video-app-browser', 'web-video-browser']) {
        assert.ok(narrow.phases.browser.includes(testPath(name)), 'missing ' + name);
    }
    assert.ok(plan([api, layout]).phases.browser.includes(layout));
    assert.ok(plan([api, 'js/media.js']).phases.browser.includes(testPath('mixed')));
    assert.deepEqual(plan([api, 'js/unknown.js']).uncovered, ['js/unknown.js']);
    for (const changed of [[helper], [api, helper]]) assert.ok(plan(changed).phases.browser.includes(layout));
    assert.deepEqual(plan([api], 'HEAD'), broad);
    const original = readFileSync(join(dir, helper), 'utf8');
    write(helper, original.replace('{ sanitizeDetails }', '{ sanitizeDetails, request }'));
    assert.deepEqual(plan(), broad);
    write(helper, original);
    assert.deepEqual(selectTests(loadManifest(dir, { changed: [api] }), { mode: 'full' }).phases,
        selectTests(loadManifest(dir), { mode: 'full' }).phases);
    assert.deepEqual(selectTests(loadManifest(dir, { changed: [api] }), { mode: 'custom', changed: [layout] }).phases.browser, [layout]);

    for (const source of [before, after.replace('prompt|', ''), after.replace('image_tail', 'image.*'),
        after.replace('image|video', 'audio|video'), before + 'fetch(url);', after + 'retry(request);']) {
        write(api, source);
        assert.deepEqual(plan(), broad);
    }
    write(api, after + 'authorize(request);');
    git('add', api);
    write(api, after);
    assert.deepEqual(plan(), broad, 'do not hide staged behavior changes');
    git('add', api);
    assert.deepEqual(plan(), narrow);
    git('mv', api, 'js/services/renamed.js');
    const renamed = plan(changedFiles(dir));
    assert.deepEqual(renamed.phases, broad.phases);
    assert.deepEqual(renamed.uncovered, ['js/services/renamed.js']);
    rmSync(join(dir, 'js/services/renamed.js'));
    assert.deepEqual(plan(), broad);
});

test('optional autosave references retain reload callers and shared storage coverage on both runtimes', () => {
    const manifest = loadManifest(root);
    const browser = path => selectTests(manifest, { changed: [path] }).phases.browser;
    const unrelated = 'tests/camera-slider-endpoints-app-browser.test.mjs';
    assert.ok(browser('tests/helpers/app-browser.mjs').includes(unrelated));
    const direct = 'tests/text-node-ux-app-browser.test.mjs';
    assert.ok(browser('js/app/bootstrap.js').includes(direct));
    assert.ok(!browser('js/services/storage-documents.js').includes(direct));
    for (const source of ['js/services/storage-documents.js', 'js/app/bootstrap.js']) {
        const selected = browser(source);
        assert.ok(!selected.includes(unrelated));
        for (const file of ['agent-image-first-workflow-app-browser', 'workflow-autosave-app-browser',
            'local-runtime-baseline-app-browser', 'web-workflows-browser', 'web-occupancy-browser']) {
            assert.ok(selected.includes(`tests/${file}.test.mjs`), file);
        }
    }
    assert.ok(browser('backend/services/download_service.py').includes('tests/static-http-connections.test.mjs'));
    assert.ok(browser('js/services/web-workflow-access.js').includes('tests/web-workflows-browser.test.mjs'));
});

test('model request changes exercise the wire, supplier cutover and caller boundaries without widening unrelated changes', () => {
    const manifest = loadManifest(root);
    const daily = path => selectTests(manifest, { changed: ['js/features/' + path] });
    const wire = 'tests/canvas-api-wire-browser.test.mjs';
    const cutover = 'tests/provider-protocol-cutover.test.mjs';
    for (const path of ['model-api/protocols/openai/images.json', 'model-api/protocols/google/copies.json',
        'model-api/protocols/new-supplier/chat.json', 'model-api/adapters/chat.js',
        'model-api/media/google-image.js', 'model-api/transport/web-media.js']) {
        const { phases } = daily(path);
        assert.ok(phases.browser.includes(wire), path);
        assert.ok(phases.integration.includes(cutover), path);
    }
    for (const path of ['execution/model-runtime.js', 'canvas-mcp/saved-canvas-provider-execution.js',
        'prompt-agent/prompt-agent-model.js']) {
        assert.ok(daily(path).phases.fast.includes('tests/model-api-boundaries.test.mjs'), path);
    }
    assert.equal(daily('execution/new-operation.js').uncovered.length, 1);
    assert.ok(!daily('prompt-agent/prompt-agent-layout.js').phases.browser.includes(wire));
});

test('real impact rules focus update safety, settings CSS and shared changes', () => {
    const manifest = loadManifest(root);
    const update = selectTests(manifest, { changed: ['js/features/update/update-manager.js'] });
    assert.equal(update.effectiveMode, 'daily');
    assert.ok(update.phases.browser.includes('tests/desktop-update-restart-app-browser.test.mjs'));
    assert.ok(update.phases.python.includes('tests/test_update_restart.py'));
    const agent = selectTests(manifest, { changed: ['js/features/prompt-agent/prompt-agent-controller.js'] });
    for (const file of ['agent-selection-actions-app-browser.test.mjs', 'prompt-agent-canvas-app-browser.test.mjs']) {
        assert.ok(agent.phases.browser.includes(`tests/${file}`), `Agent's indirect app chain must include ${file}`);
    }
    for (const path of ['js/features/persistence/desktop-exit.js', 'js/features/ui/theme-controller.js', 'js/features/ui/image-first-canvas.js', 'js/features/ui/global-interactions.js', 'js/features/ui/ui-controller.js', 'tests/helpers/app-browser.mjs', 'scripts/test-groups.json']) {
        const plan = selectTests(manifest, { changed: [path] });
        assert.equal(plan.effectiveMode, 'daily');
        assert.deepEqual(plan.uncovered, [], `${path} must have relevant coverage`);
    }
    const preview = selectTests(manifest, { changed: ['css/features/preview-controls.css'] });
    assert.ok(preview.phases.browser.includes('tests/preview-button-alignment-app-browser.test.mjs'));
    assert.ok(!preview.phases.browser.includes('tests/agent-image-first-workflow-app-browser.test.mjs'));
    assert.deepEqual(preview.phases.python, []);
    const tooling = selectTests(manifest, { changed: ['AGENTS.md', 'docs/testing.md', 'scripts/test-groups.json', 'scripts/test-plan.mjs', 'scripts/run-tests.mjs', 'tests/test-plan.test.mjs'] });
    assert.deepEqual(Object.values(tooling.phases).flat().sort(), [
        'tests/release-readiness-script.test.mjs', 'tests/test-console-browser.test.mjs', 'tests/test-console.test.mjs', 'tests/test-plan.test.mjs'
    ]);
    const camera = selectTests(manifest, { changed: ['js/features/camera/camera-control-node.js'] });
    assert.ok(camera.phases.browser.includes('tests/camera-image-first-app-browser.test.mjs'));
});

test('literal references select related tests across module boundaries', () => {
    const manifest = loadManifest(root);
    for (const [source, testFile] of [
        ['js/features/ui/image-first-canvas.js', 'image-first-mutation-budget-app-browser.test.mjs'],
        ['js/features/settings/general-settings.js', 'cache-usage-media-distribution.test.mjs'],
        ['js/features/prompt-agent/prompt-agent-canvas-ui.js', 'theme-live-color-audit-browser.test.mjs'],
        ['backend/services/database_compaction.py', 'test_database_compaction.py'],
    ]) {
        const plan = selectTests(manifest, { changed: [source] });
        assert.ok(Object.values(plan.phases).flat().includes(`tests/${testFile}`), `${source} must select ${testFile}`);
    }
});

test('Git scope combines branch commits, staged changes, unstaged changes and untracked files', () => {
    const directory = mkdtempSync(join(tmpdir(), 'cainflow-test-plan-'));
    const git = args => execFileSync('git', args, { cwd: directory, stdio: 'pipe' });
    try {
        git(['init']);
        for (const file of ['branch.js', 'staged.js', 'working.js']) writeFileSync(join(directory, file), 'initial\n');
        git(['add', '.']);
        git(['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'base']);
        writeFileSync(join(directory, 'branch.js'), 'committed\n');
        git(['add', '.']);
        git(['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'branch']);
        writeFileSync(join(directory, 'staged.js'), 'staged\n'); git(['add', 'staged.js']);
        writeFileSync(join(directory, 'working.js'), 'unstaged\n');
        writeFileSync(join(directory, 'new file.js'), 'untracked\n');
        assert.deepEqual(changedFiles(directory, 'HEAD~1'), ['branch.js', 'new file.js', 'staged.js', 'working.js']);
        // Staged content can differ even if the working tree returns to HEAD.
        writeFileSync(join(directory, 'staged.js'), 'initial\n');
        assert.ok(changedFiles(directory).includes('staged.js'));
        assert.throws(() => changedFiles(directory, 'missing-ref'));
    } finally { removeTestDirectory(directory); }
});

test('runner reports failed phases without masking them with later success', () => {
    let calls = 0;
    const messages = [], report = { log: message => messages.push(message), error: message => messages.push(message) };
    assert.equal(executeCommands([{ label: 'fails', command: 'test', args: [] }, { label: 'passes', command: 'test', args: [] }], () => ({ status: calls++ === 0 ? 1 : 0 }), report), 1);
    assert.equal(calls, 2);
    assert.ok(messages.some(message => message.startsWith('FAIL fails')));
    assert.ok(messages.some(message => message.startsWith('PASS passes')));
    assert.equal(executeCommands([{ label: 'missing executable', command: 'test', args: [] }], () => ({ error: new Error('not found'), status: null }), report), 1);
    assert.ok(messages.includes('not found'));
});

test('runner publishes original exit details and marks interrupted runs incomplete', () => {
    const commands=[{label:'first',command:'test',args:[]},{label:'second',command:'test',args:[]}];
    const report={log(){},error(){}};
    let summary;
    assert.equal(executeCommands(commands,()=>({status:null,signal:'SIGINT'}),report,{onComplete:value=>summary=value}),1);
    assert.equal(summary.complete,false);
    assert.deepEqual(summary.notRun,['second']);
    assert.equal(summary.results[0].signal,'SIGINT');
    assert.equal(summary.results[0].exitCode,null);
    let calls=0;
    assert.equal(executeCommands(commands,()=>({status:calls++===0?7:0}),report,{onComplete:value=>summary=value}),1);
    assert.equal(summary.complete,true);
    assert.equal(summary.results[0].exitCode,7);
    assert.equal(summary.results[0].passed,false);
    assert.equal(calls,2,'failure does not skip or retry another phase');
    assert.equal(executeCommands(commands.slice(0,1),()=>({status:null,signal:'SIGTERM'}),report,{onComplete:value=>summary=value}),1);
    assert.equal(summary.complete,false,'interruption of the last phase is still incomplete');
    const progress=[];
    executeCommands(commands,()=>({status:0}),report,{onProgress:value=>progress.push(value)});
    assert.equal(progress[0].complete,false);
    assert.equal(progress[0].active,'first');
    assert.deepEqual(progress[0].notRun,['second']);
    assert.equal(progress[1].results.length,1);
    assert.equal(progress[1].results[0].passed,true);
});

test('CLI validates arguments and dry-run only reports the selected plan', () => {
    assert.equal(parseOptions(['--report','results/full.json']).reportPath,'results/full.json');
    assert.throws(() => parseOptions(['--base', 'HEAD~1', '--changed', 'a.js']), /not both/);
    assert.throws(() => parseOptions(['--fast-concurrency', '0']), /positive integer/);
    assert.throws(() => parseOptions(['--group']), /Missing value/);
    assert.throws(() => parseOptions(['--unknown']), /Unknown option/);
    const output = execFileSync(process.execPath, ['scripts/run-tests.mjs', '--changed', 'docs/help.md', '--dry-run'], { cwd: root, encoding: 'utf8' });
    const plan = JSON.parse(output);
    assert.equal(plan.effectiveMode, 'daily');
    assert.deepEqual(Object.values(plan.phases).flat(), []);
    assert.ok(plan.commands.length > 0);
    const uncovered = JSON.parse(execFileSync(process.execPath, ['scripts/run-tests.mjs', '--changed', 'unknown/subsystem.js', '--dry-run'], { cwd: root, encoding: 'utf8' }));
    assert.deepEqual(uncovered.uncovered, ['unknown/subsystem.js']);
    assert.throws(() => execFileSync(process.execPath, ['scripts/run-tests.mjs', '--changed', 'unknown/subsystem.js'], { cwd: root, encoding: 'utf8', stdio: 'pipe' }), error =>
        error.status === 1 && /Missing test coverage for:\s+unknown\/subsystem\.js/.test(error.stderr));
});


test('browser queue fills a free slot before a slow file ends and preserves file isolation', () => {
    const directory = mkdtempSync(join(tmpdir(), 'cainflow-test-queue-'));
    try {
        const events = join(directory, 'events.jsonl');
        // Coordinate actual starts instead of assuming Windows can launch another Node process in 500 ms.
        const files = [0, 1, 2].map(index => {
            const file = join(directory, `case-${index}.test.mjs`);
            writeFileSync(file, `import test from 'node:test';
                import assert from 'node:assert/strict';
                import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
                import { setTimeout as delay } from 'node:timers/promises';
                assert.equal(globalThis.queueIsolation,undefined);globalThis.queueIsolation=true;
                const events = ${JSON.stringify(events)};
                const index = ${index};
                const event = kind => appendFileSync(events, JSON.stringify({kind, index}) + '\\n');
                test('case ${index}', { timeout: 30000 }, async t => {
                    event('start');
                    writeFileSync(events + '.' + index, '');
                    // Let case 1 free its slot only once case 0 is active. Case 2 must then start alongside case 0.
                    const waitFor = [2, 0, null][index];
                    while (waitFor !== null && !existsSync(events + '.' + waitFor)) {
                        await delay(10, undefined, { signal: t.signal });
                    }
                    event('end');
                });`);
            return file;
        });
        const progress = join(directory, 'progress.json');
        writeFileSync(progress, JSON.stringify({ complete: false, active: 'browser', results: [{ label: 'fast', passed: true }], notRun: ['Python tests'] }));
        execFileSync(process.execPath, ['scripts/run-browser-tests.mjs', '--concurrency', '2', '--progress-report', progress],
            { cwd: root, env: { ...process.env, NODE_TEST_CONTEXT: undefined }, input: JSON.stringify(files), encoding: 'utf8' });
        const records = readFileSync(events, 'utf8').trim().split('\n').map(line => JSON.parse(line));
        const position = (kind, index) => records.findIndex(event => event.kind === kind && event.index === index);
        assert.equal(records.length, 6);
        assert.ok(position('end', 1) < position('start', 2));
        assert.ok(position('start', 2) < position('end', 0));
        let active = 0, maximum = 0;
        for (const event of records) { active += event.kind === 'start' ? 1 : -1; maximum = Math.max(maximum, active); }
        assert.equal(maximum, 2);
        const report = JSON.parse(readFileSync(progress, 'utf8'));
        assert.equal(report.complete, false, 'a finished browser queue cannot complete the entire regression');
        assert.deepEqual(report.notRun, ['Python tests']);
        assert.equal(report.fileProgress.browser.complete, true);
        assert.equal(report.fileProgress.browser.results.length, 3);
        assert.ok(report.fileProgress.browser.results.every(item => item.passed));
    } finally { removeTestDirectory(directory); }
});

test('browser queue records original file exits and runs remaining files once after failure', () => {
    const directory = mkdtempSync(join(tmpdir(), 'cainflow-test-queue-errors-'));
    try {
        const progress = join(directory, 'progress.json'), marker = join(directory, 'marker.txt');
        const cache = join(directory, 'timings.json');
        const files = ['fail', 'exit', 'pass'].map(name => join(directory, `${name}.test.mjs`));
        writeFileSync(files[0], "import test from 'node:test';test('fails',()=>{throw new Error('original failure')});");
        writeFileSync(files[1], 'process.exit(7);');
        writeFileSync(cache, JSON.stringify({ version: 1, durations: { [files[1]]: 9999 } }));
        writeFileSync(files[2], `import{appendFileSync}from'node:fs';appendFileSync(${JSON.stringify(marker)},'once');`);
        let failure;
        try { execFileSync(process.execPath, ['scripts/run-browser-tests.mjs', '--concurrency', '2', '--progress-report', progress, '--timings', cache],
            { cwd: root, env: { ...process.env, NODE_TEST_CONTEXT: undefined }, input: JSON.stringify(files), encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }); }
        catch (error) { failure = error; }
        assert.equal(failure?.status, 1);
        assert.equal(readFileSync(marker, 'utf8'), 'once');
        const results = JSON.parse(readFileSync(progress, 'utf8')).fileProgress.browser.results;
        assert.equal(new Set(results.map(item => item.file)).size, 3);
        assert.equal(results.filter(item => !item.passed).length, 2);
        assert.equal(results.find(item => item.file === files[1]).exitCode, 7);
        assert.equal(JSON.parse(readFileSync(cache, 'utf8')).durations[files[1]], 9999, 'early exits do not replace successful timing history');
    } finally { removeTestDirectory(directory); }
});


test('duration cache changes ordering only and corrupt cache cannot remove coverage', () => {
    const directory = mkdtempSync(join(tmpdir(), 'cainflow-test-queue-cache-'));
    try {
        const events = join(directory, 'order.txt'), cache = join(directory, 'timings.json');
        const files = [0, 1, 2].map(index => {
            const file = join(directory, `case ${index}.test.mjs`);
            writeFileSync(file, `import{appendFileSync}from'node:fs';appendFileSync(${JSON.stringify(events)},'${index}');`);
            return file;
        });
        writeFileSync(cache, JSON.stringify({ version: 1, durations: { [files[2]]: 900, [files[1]]: 100 } }));
        const run = () => execFileSync(process.execPath, ['scripts/run-browser-tests.mjs', '--concurrency', '1', '--timings', cache],
            { cwd: root, env: { ...process.env, NODE_TEST_CONTEXT: undefined }, input: JSON.stringify(files), stdio: ['pipe', 'pipe', 'pipe'] });
        run();
        assert.equal(readFileSync(events, 'utf8'), '210');
        assert.equal(Object.keys(JSON.parse(readFileSync(cache, 'utf8')).durations).length, 3);
        for (const invalid of ['{broken', 'null']) {
            writeFileSync(events, ''); writeFileSync(cache, invalid);
            run();
            assert.equal(readFileSync(events, 'utf8'), '012');
        }
        writeFileSync(events, '');
        execFileSync(process.execPath, ['scripts/run-browser-tests.mjs', '--concurrency', '1', '--timings', join(events, 'cache.json')],
            { cwd: root, env: { ...process.env, NODE_TEST_CONTEXT: undefined }, input: JSON.stringify(files), stdio: ['pipe', 'pipe', 'pipe'] });
        assert.equal(readFileSync(events, 'utf8'), '012', 'an unwritable optional timing cache cannot stop tests');
    } finally { removeTestDirectory(directory); }
});

test('runner sends browser file lists through stdin and forwards checkpoint paths', () => {
    const commands = commandsFor({ effectiveMode: 'full', changed: [], phases: { fast: [], integration: [], browser: ['tests/one.test.mjs'], python: [] } },
        parseOptions(['--report', 'report.json']));
    const browser = commands.find(command => command.input);
    assert.ok(browser.args.includes('--progress-report'));
    let observed;
    assert.equal(executeCommands([browser], (command, args, options) => { observed = options; return { status: 0 }; }, { log() {}, error() {} }), 0);
    assert.deepEqual(JSON.parse(observed.input), ['tests/one.test.mjs']);
    assert.deepEqual(observed.stdio, ['pipe', 'inherit', 'inherit']);
});


test('main report resets stale runs and retains browser checkpoints across later phases', () => {
    const directory = mkdtempSync(join(tmpdir(), 'cainflow-test-checkpoint-'));
    try {
        const path = join(directory, 'report.json');
        writeFileSync(path, JSON.stringify({ fileProgress: { stale: true } }));
        const save = createReportWriter(path, { effectiveMode: 'full' });
        save({ complete: false, active: 'browser', results: [], notRun: ['Python tests'] });
        assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).fileProgress, {});
        const browser = { complete: true, results: [{ file: 'failed.test.mjs', passed: false, exitCode: 7 }] };
        writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), fileProgress: { browser } }));
        save({ complete: false, active: 'Python tests', results: [{ label: 'browser', passed: false }], notRun: [] });
        assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).fileProgress.browser, browser);
        save({ complete: true, active: null, results: [{ label: 'browser', passed: false }, { label: 'Python tests', passed: true }], notRun: [] });
        const final = JSON.parse(readFileSync(path, 'utf8'));
        assert.equal(final.results[0].passed, false);
        assert.equal(final.fileProgress.browser.results[0].exitCode, 7);
    } finally { removeTestDirectory(directory); }
});


test('interrupting the browser queue retains completed files and pending work', async () => {
    const { spawn } = await import('node:child_process');
    const directory = mkdtempSync(join(tmpdir(), 'cainflow-test-queue-interrupt-'));
    let child;
    try {
        const progress = join(directory, 'progress.json');
        const files = [0, 1000, 0].map((duration, index) => {
            const file = join(directory, `case-${index}.test.mjs`);
            writeFileSync(file, `import test from 'node:test';test('case',async()=>new Promise(r=>setTimeout(r,${duration})));`);
            return file;
        });
        child = spawn(process.execPath, ['scripts/run-browser-tests.mjs', '--concurrency', '1', '--progress-report', progress],
            { cwd: root, env: { ...process.env, NODE_TEST_CONTEXT: undefined }, stdio: ['pipe', 'ignore', 'ignore'] });
        child.stdin.end(JSON.stringify(files));
        let checkpoint;
        for (const deadline = Date.now() + 5000; Date.now() < deadline;) {
            try { checkpoint = JSON.parse(readFileSync(progress, 'utf8')); } catch {}
            if (checkpoint?.fileProgress?.browser.results.length === 1 && checkpoint.fileProgress.browser.activeFiles.length === 1) break;
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.equal(checkpoint.fileProgress.browser.results.length, 1);
        assert.deepEqual(checkpoint.fileProgress.browser.notRun, [files[2]]);
        const exited = new Promise(resolve => child.once('exit', resolve));
        child.kill('SIGTERM'); await exited;
        const report = JSON.parse(readFileSync(progress, 'utf8'));
        assert.equal(report.complete, false);
        assert.equal(report.fileProgress.browser.complete, false);
        assert.equal(report.fileProgress.browser.results[0].passed, true);
        assert.deepEqual(report.fileProgress.browser.notRun, [files[2]]);
    } finally { child?.kill(); removeTestDirectory(directory); }
});
