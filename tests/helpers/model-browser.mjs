import { withAppBrowser as run } from './app-browser.mjs';
import { bindFixtureModels, fixtureGateway } from '../fixtures/model-api/consumer.mjs';
export * from './app-browser.mjs';

export function withAppBrowser(session, task, options = {}) {
    // Browser fixtures seed saved settings directly. Project legacy model rows through
    // the same cutover as an imported configuration before the app resolves models.
    const legacyFixture = Boolean(session.models?.some(m => !m.providerModelId) && session.providers);
    if (legacyFixture) {
        session = { ...session, models: structuredClone(session.models), providers: structuredClone(session.providers) };
        bindFixtureModels(session);
        // Legacy fixtures relied on the first configured model per task being used by
        // default. Provider-owned models require explicit selection, so migrate those
        // fixtures to the equivalent remembered node defaults.
        const defaults = { ...(session.nodeDefaults || {}) };
        for (const [type, taskType] of [['ImageGenerate', 'image'], ['TextChat', 'chat'], ['VideoGenerate', 'video']]) {
            if (defaults[type]) continue;
            const model = session.models.find(item => item.providerModelId && item.providerId
                && (item.taskType === taskType || (taskType === 'chat' && !item.taskType)));
            if (model) defaults[type] = { apiConfigId: model.id, providerId: model.providerId };
        }
        if (Object.keys(defaults).length) session = { ...session, nodeDefaults: defaults };
        const nodeTasks = { ImageGenerate: 'image', TextChat: 'chat', VideoGenerate: 'video' };
        if (Array.isArray(session.nodes)) {
            const nodes = session.nodes.map(node => {
                const type = node.type;
                if (!nodeTasks[type] || node.apiConfigId !== undefined || node.data?.apiConfigId !== undefined) return node;
                const saved = defaults[type];
                if (!saved?.apiConfigId) return node;
                return { ...node, apiConfigId: saved.apiConfigId, providerId: saved.providerId };
            });
            session = { ...session, nodes };
        }
    }
    const preferredChat = legacyFixture ? session.models.find(item => item.providerModelId && item.providerId
        && (item.taskType === 'chat' || !item.taskType)) : null;
    const seed = options.prepare ? baseUrl => options.prepare(baseUrl, session) : session;
    if (!session.models?.some(m => ['chat', 'image', 'video'].includes(m.taskType))) return run(seed, task, options);
    const initScript = `(() => {
        ${preferredChat ? `try { if (!localStorage.getItem('cainflow_prompt_agent_model')) localStorage.setItem('cainflow_prompt_agent_model', ${JSON.stringify(preferredChat.id)}); } catch {}` : ''}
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
