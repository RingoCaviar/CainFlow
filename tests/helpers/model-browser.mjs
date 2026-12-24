import { withAppBrowser as run } from './app-browser.mjs';
import { bindChat, fixtureGateway } from '../fixtures/model-api/consumer.mjs';
export * from './app-browser.mjs';

export function withAppBrowser(session, task, options = {}) {
    if (!session.models?.some(m => ['chat', 'image'].includes(m.taskType))) return run(session, task, options);
    const models = session.models.map(m => bindChat(m, session.providers || []));
    const catalogs = models.filter(m => m.modelApi).map(({ modelApi }) => ({ modelApi }));
    const initScript = `(() => {
        const original = window.fetch.bind(window);
        const mocked = new WeakSet();
        const bridge = (${fixtureGateway})(${JSON.stringify(catalogs)}, (url, opts) => {
            mocked.add(opts);
            return window.fetch(url, opts);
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
    const bound = { ...session, models };
    const seed = options.prepare ? baseUrl => options.prepare(baseUrl, bound) : bound;
    return run(seed, task, { ...options, initScript });
}
