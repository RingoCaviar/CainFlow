import { withAppBrowser as run } from './app-browser.mjs';
import { bindFixtureModels, fixtureGateway } from '../fixtures/model-api/consumer.mjs';
export * from './app-browser.mjs';

export function withAppBrowser(session, task, options = {}) {
    // Browser fixtures seed saved settings directly. Project legacy model rows through
    // the same cutover as an imported configuration before the app resolves models.
    if (session.models?.some(m => !m.providerModelId) && session.providers) {
        session = { ...session, models: structuredClone(session.models), providers: structuredClone(session.providers) };
        bindFixtureModels(session);
    }
    const seed = options.prepare ? baseUrl => options.prepare(baseUrl, session) : session;
    if (!session.models?.some(m => ['chat', 'image', 'video'].includes(m.taskType))) return run(seed, task, options);
    const initScript = `(() => {
        const original = window.fetch.bind(window);
        const mocked = new WeakSet();
        const bridge = (${fixtureGateway})([], (url, opts) => {
            mocked.add(opts);
            return window.fetch(url, opts);
        }, [], async () => {
            // The local credential store assigns a separate version to each target on import or edit.
            const response = await original('/api/storage/documents/session');
            if (!response.ok) throw Error('Cannot read fixture model grants');
            return (await response.json()).value;
        });
        window.fetch = (url, options) => {
            if (mocked.has(options)) throw Error('Missing upstream fixture');
            if (url === '/api/model/bridge' && ['open', 'read', 'cancel'].includes(JSON.parse(options.body).action)) {
                return bridge(url, options);
            }
            return original(url, options);
        };
    })();
    ${options.initScript ?? ''}`;
    return run(seed, task, { ...options, initScript });
}
