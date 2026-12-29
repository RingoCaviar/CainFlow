import { timing } from '../timing-reporter.mjs';
import { diagnostic } from './summary.mjs';

// Dedicated stderr records are consumed by the parent, independently of the spec output.
export default async function* live(events) {
    for await (const { type, data } of events) {
        if (type === 'test:dequeue') {
            yield '@@cainflow ' + JSON.stringify({ start: data.name }) + '\n';
        } else if (type === 'test:complete') {
            const row = JSON.parse(timing(data));
            const error = data.details.error?.cause ?? data.details.error;
            if (error) row.error = diagnostic(error.stack || error.message || error);
            if (data.line) row.location = row.file + ':' + data.line;
            yield '@@cainflow ' + JSON.stringify(row) + '\n';
        }
    }
}
