import { spawnSync } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../.scratch/test-runs', import.meta.url));
let current;

function alive(pid, marker) {
    try { process.kill(pid, 0); }
    catch (error) {
        if (error.code === 'ESRCH') return false;
        if (error.code !== 'EPERM') return true;
    }
    const recorded = statSync(marker).mtimeMs;
    if (Date.now() - recorded < 60000) return true;
    // A PID can already belong to another program after a crash or restart.
    const options = { encoding: 'utf8', windowsHide: true, timeout: 4000 };
    const result = process.platform === 'win32'
        ? spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
            `([DateTimeOffset](Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction Stop).CreationDate).ToUnixTimeMilliseconds()`], options)
        : spawnSync('ps', ['-p', String(pid), '-o', 'lstart='], { ...options, env: { ...process.env, LC_ALL: 'C' } });
    if (result.status !== 0 || !result.stdout?.trim()) return true;
    const started = process.platform === 'win32' ? Number(result.stdout.trim()) : Date.parse(result.stdout.trim());
    return !Number.isFinite(started) || started <= recorded + 1000;
}

function owned(dir) {
    if (dirname(dir) !== root || !/^run-\d+-[a-zA-Z0-9]{6}$/.test(basename(dir))) return false;
    try {
        const marker = join(dir, '.owner');
        return lstatSync(dir).isDirectory() && realpathSync(dir) === join(realpathSync(root), basename(dir))
            && lstatSync(marker).isFile() && readFileSync(marker, 'utf8') === basename(dir);
    } catch {
        return false;
    }
}

function retire(dir, own = false) {
    try {
        if (!owned(dir)) return;
        const owner = Number(basename(dir).split('-')[1]);
        if ((!own && alive(owner, join(dir, '.owner'))) || readdirSync(dir).some(name =>
            /^pid-\d+$/.test(name) && Number(name.slice(4)) !== process.pid && alive(Number(name.slice(4)), join(dir, name)))) return;
        for (const entry of readdirSync(dir)) {
            if (entry !== '.owner') rmSync(join(dir, entry), { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
        }
        const marker = join(dir, '.owner');
        rmSync(marker);
        try {
            rmdirSync(dir);
        } catch (error) {
            // Windows can keep the directory itself locked after all files are gone.
            // Preserve the proof of ownership without overwriting a competing marker.
            if (error.code !== 'ENOENT' && lstatSync(dir).isDirectory() &&
                realpathSync(dir) === join(realpathSync(root), basename(dir))) {
                writeFileSync(marker, basename(dir), { flag: 'wx' });
            }
        }
    } catch { /* An open handle or a competing collector can defer cleanup. */ }
}

export function testWorkspace() {
    if (current) return current;
    mkdirSync(root, { recursive: true });
    if (lstatSync(root).isSymbolicLink() || realpathSync(root) !== root) throw Error('测试运行目录不能是目录链接');
    const inherited = process.env.CAINFLOW_TEST_RUN;
    if (inherited && existsSync(inherited) && owned(inherited)) {
        current = inherited;
    } else {
        for (const entry of readdirSync(root)) retire(join(root, entry));
        current = mkdtempSync(join(root, `run-${process.pid}-`));
        writeFileSync(join(current, '.owner'), basename(current), { flag: 'wx' });
        process.once('exit', () => retire(current, true));
    }
    const remember = pid => writeFileSync(join(current, `pid-${pid}`), '');
    const forget = pid => rmSync(join(current, `pid-${pid}`), { force: true });
    remember(process.pid);
    process.once('exit', () => forget(process.pid));
    channel('child_process').subscribe(({ process: child }) => {
        child.once('spawn', () => {
            remember(child.pid);
            child.once('exit', () => forget(child.pid));
        });
    });
    Object.assign(process.env, { CAINFLOW_TEST_RUN: current, TMPDIR: current, TMP: current, TEMP: current,
        CAINFLOW_DATA_DIR: join(current, 'data'), CAINFLOW_WORKFLOWS_DIR: join(current, 'workflows'),
        CAINFLOW_EXPORTS_DIR: join(current, 'exports'), PYTHONDONTWRITEBYTECODE: '1', PYTHONPYCACHEPREFIX: join(current, 'pycache'), CAINFLOW_LOG_DIR: join(current, 'log') });
    return current;
}
