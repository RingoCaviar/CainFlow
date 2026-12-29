import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export function browserDurations(path) {
    let durations = {};
    try {
        const cached = JSON.parse(readFileSync(path, 'utf8'));
        if (cached.version === 1 && cached.durations && typeof cached.durations === 'object' && !Array.isArray(cached.durations)) {
            durations = cached.durations;
        }
    } catch { /* first run or invalid optional cache */ }
    const cost = file => Number.isFinite(durations[file]) && durations[file] > 0 ? durations[file] : 0;
    let warned = false;
    return {
        order(files) { return [...files].sort((a, b) => cost(b) - cost(a)); },
        record(file, ms) {
            if (!path || !Number.isFinite(ms)) return;
            durations[file] = ms;
            try {
                mkdirSync(dirname(path), { recursive: true });
                writeFileSync(path, JSON.stringify({ version: 1, durations }, null, 2) + '\n');
            } catch (error) {
                if (!warned) console.error('Browser timing cache unavailable:', error.message);
                warned = true;
            }
        }
    };
}
