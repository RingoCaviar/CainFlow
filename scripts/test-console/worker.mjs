import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { diagnostic, redact } from './summary.mjs';

function argumentsFor(command, item) {
    if (!command.files) return command.args;
    if (item.tier === 'python') {
        const module = item.name.replace(/\.py$/, '').replaceAll('/', '.');
        return ['-m', 'scripts.timing_unittest', '--live', '-q', module];
    }
    // Each file already has its own process. No nested Node pool.
    return ['--test-reporter=spec', '--test-reporter-destination=stdout',
        '--test-reporter=./scripts/test-console/reporter.mjs', '--test-reporter-destination=stderr', item.name];
}

function endTree(child) {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    if (process.platform === 'win32') {
        const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        killer.on('error', () => child.kill());
        killer.on('exit', code => { if (code) child.kill(); });
    } else {
        try { process.kill(-child.pid, 'SIGKILL'); }
        catch (error) { if (error.code !== 'ESRCH') child.kill(); }
    }
}

export function runFile(root, command, item, signal, notify, output = process) {
    return new Promise(resolve => {
        const env = { ...process.env, CAINFLOW_TEST_CHILD: '1' };
        delete env.NODE_TEST_CONTEXT;
        const child = spawn(command.command, argumentsFor(command, item), {
            env,
            cwd: root, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe']
        });
        let tail = '', interrupted = false, spawnError;
        const stop = () => {
            if (child.exitCode !== null || child.signalCode) return;
            interrupted = true;
            endTree(child);
        };
        signal.addEventListener('abort', stop, { once: true });
        child.once('error', error => { spawnError = error.message; });
        const log = (line, output) => {
            output.write(line + '\n');
            tail = (tail + line + '\n').slice(-6000);
        };
        createInterface({ input: child.stdout }).on('line', line => log(line, output.stdout));
        createInterface({ input: child.stderr }).on('line', line => {
            if (command.files && line.startsWith('@@cainflow ')) {
                let record;
                try { record = JSON.parse(line.slice(11)); } catch { /* ordinary stderr */ }
                if (typeof record?.start === 'string') {
                    item.current = redact(record.start);
                    return notify();
                }
                if (typeof record?.name === 'string' && typeof record.ms === 'number') {
                    const { name, kind, status, ms, location, error } = record;
                    item.cases.push({ name: redact(name), kind, status, ms, location: redact(location),
                        error: item.tier === 'python' ? diagnostic(error) : redact(error) });
                    if (item.current === redact(name)) item.current = '';
                    return notify();
                }
            }
            log(line, output.stderr);
        });
        child.once('close', (exitCode, exitSignal) => {
            signal.removeEventListener('abort', stop);
            item.exitCode = exitCode;
            item.signal = exitSignal;
            item.status = interrupted ? 'interrupted' : !spawnError && exitCode === 0 ? 'passed' : 'failed';
            if (item.status === 'failed' && !item.cases.some(record => record.error)) {
                item.error = diagnostic(spawnError || tail.trim() || exitSignal || '没有错误输出');
            }
            item.ms = Date.now() - item.start;
            resolve();
        });
    });
}
