import assert from 'node:assert/strict';
import test from 'node:test';
import { withAppBrowser } from './helpers/app-browser.mjs';

test('desktop MCP settings show adapter reload, dependency and repair instructions', { timeout: 30000 }, async () => {
    await withAppBrowser({ autoCheckUpdatesOnLoad: false }, async ({ evaluate, waitFor }) => {
        await evaluate(`document.getElementById('btn-settings').click();
            document.getElementById('settings-tab-button-general').click();
            document.getElementById('general-settings-category-canvas').click();`);
        const note = "document.getElementById('canvas-mcp-adapter-note')";
        const toggle = "document.getElementById('setting-canvas-mcp-enabled')";
        await waitFor(`${note}?.checkVisibility() && ${note}.textContent.includes('重载正在运行')`);
        for (const [state, hint] of [['dependencies_changed', '安装命令'], ['repair', '写入权限']]) {
            await evaluate(`${toggle}.click()`);
            await waitFor(`!${toggle}.disabled && ${note}.hidden`);
            await evaluate(`window.adapterState = '${state}'; ${toggle}.click()`);
            await waitFor(`${note}.checkVisibility() && ${note}.textContent.includes('${hint}')`);
        }
    }, { initScript: `
        const liveFetch = window.fetch.bind(window);
        window.fetch = (url, options) => url === '/api/canvas-mcp/settings'
            ? Promise.resolve(Response.json({ enabled: JSON.parse(options.body).enabled ?? true,
                adapterStatus: window.adapterState || 'updated', stdioAvailable: true, installCommand: 'pip install' }))
            : liveFetch(url, options);`
    });
});

test('an older backend shows MCP restart guidance and retry reads the updated status', { timeout: 30000 }, async () => {
    await withAppBrowser({ autoCheckUpdatesOnLoad: false }, async ({ evaluate, waitFor }) => {
        await evaluate(`document.getElementById('btn-settings').click();
            document.getElementById('settings-tab-button-general').click();
            document.getElementById('general-settings-category-canvas').click();`);
        await waitFor("document.getElementById('btn-retry-canvas-mcp-status')?.checkVisibility()");
        assert.match(await evaluate("document.getElementById('canvas-mcp-status').textContent"), /重启 CainFlow/);
        assert.equal(await evaluate("document.getElementById('setting-canvas-mcp-enabled').disabled"), true);

        await evaluate(`window.hasMcpSettingsEndpoint = true;
            document.getElementById('btn-retry-canvas-mcp-status').click();`);
        await waitFor("!document.getElementById('setting-canvas-mcp-enabled').disabled");
        assert.match(await evaluate("document.getElementById('canvas-mcp-status').textContent"), /^已(?:开启|关闭)$/);
        assert.equal(await evaluate("document.getElementById('btn-retry-canvas-mcp-status').hidden"), true);
    }, { initScript: `
        const liveFetch = window.fetch.bind(window);
        window.fetch = (url, options) => {
            if (url === '/api/canvas-mcp/settings' && !window.hasMcpSettingsEndpoint) {
                return Promise.resolve(Response.json({ success: false, error: 'Not Found' }, { status: 404 }));
            }
            return liveFetch(url, options);
        };`
    });
});

test('canvas settings explain the server runtime requirement when Node.js is unavailable', { timeout: 30000 }, async () => {
    await withAppBrowser({ autoCheckUpdatesOnLoad: false }, async ({ evaluate, waitFor }) => {
        await evaluate(`document.getElementById('btn-settings').click();
            document.getElementById('settings-tab-button-general').click();
            document.getElementById('general-settings-category-canvas').click();`);
        await waitFor("document.getElementById('canvas-mcp-status').textContent.includes('Node.js 22')");
        assert.equal(await evaluate("document.getElementById('setting-canvas-mcp-enabled').disabled"), true);
        assert.equal(await evaluate("document.getElementById('btn-copy-canvas-mcp-config').disabled"), true);
    }, { initScript: `
        const liveFetch = window.fetch.bind(window);
        window.fetch = (url, options) => url === '/api/canvas-mcp/settings'
            ? Promise.resolve(Response.json({ enabled: false, stdioAvailable: true, runtimeAvailable: false }))
            : liveFetch(url, options);`
    });
});

test('canvas settings enable MCP, copy the local client configuration and turn access off', { timeout: 30000 }, async () => {
    const previousToken = process.env.CAINFLOW_MCP_TOKEN;
    delete process.env.CAINFLOW_MCP_TOKEN;
    try {
        await withAppBrowser({ autoCheckUpdatesOnLoad: false }, async ({ server, evaluate, waitFor }) => {
            await evaluate(`document.getElementById('btn-settings').click();
                document.getElementById('settings-tab-button-general').click();
                document.getElementById('general-settings-category-canvas').click();`);
            await waitFor(`document.getElementById('setting-canvas-mcp-enabled')?.closest('.toggle-switch').checkVisibility()
                && !document.getElementById('setting-canvas-mcp-enabled').disabled`);
            assert.equal(await evaluate("document.getElementById('setting-canvas-mcp-enabled').checked"), false);
            assert.equal(await evaluate("document.getElementById('canvas-mcp-connection-guide').hidden"), true);
            assert.deepEqual(await evaluate('window.copiedMcpConfigs'), []);

            await evaluate("document.getElementById('setting-canvas-mcp-enabled').click()");
            await waitFor(`document.getElementById('setting-canvas-mcp-enabled').checked
                && !document.getElementById('canvas-mcp-connection-guide').hidden
                && !document.getElementById('btn-copy-canvas-mcp-config').disabled`);
            assert.match(await evaluate("document.getElementById('canvas-mcp-connection-guide').textContent"), /mcpServers/);
            assert.match(await evaluate("document.getElementById('canvas-mcp-adapter-note').textContent"), /自管安装/);
            assert.match(await evaluate("document.getElementById('canvas-mcp-connection-guide').textContent"), /列出 CainFlow 已保存的工作流/);
            assert.deepEqual(await evaluate('window.copiedMcpConfigs'), []);

            await evaluate("document.getElementById('btn-copy-canvas-mcp-config').click()");
            await waitFor('window.copiedMcpConfigs.length === 1');
            const [rawConfig] = await evaluate('window.copiedMcpConfigs');
            const entry = JSON.parse(rawConfig).mcpServers['cainflow-canvas'];
            const token = entry.env.CAINFLOW_MCP_TOKEN;
            assert.ok(token.length >= 32);
            assert.ok(entry.command);
            assert.equal(entry.args.at(-2), '--instance');
            assert.match(entry.args.at(-1), /^[0-9a-f]{64}$/);
            assert.equal(await evaluate(`document.getElementById('general-settings').innerHTML.includes(${JSON.stringify(token)})`), false);

            await evaluate("document.getElementById('setting-canvas-mcp-enabled').click()");
            await waitFor(`!document.getElementById('setting-canvas-mcp-enabled').checked
                && !document.getElementById('setting-canvas-mcp-enabled').disabled
                && document.getElementById('canvas-mcp-connection-guide').hidden`);
            assert.equal(await evaluate('window.canvasMcpEditorRequests'), 0, 'the editor never polls for MCP commands');
        }, { initScript: `window.copiedMcpConfigs = [];
            window.canvasMcpEditorRequests = 0;
            const fetchWithoutCapture = window.fetch.bind(window);
            window.fetch = (url, options) => {
                if (url === '/api/canvas-mcp/editor') window.canvasMcpEditorRequests++;
                return fetchWithoutCapture(url, options);
            };
            Object.defineProperty(navigator.clipboard, 'write', { value: async ([item]) => {
                window.copiedMcpConfigs.push(await (await item.getType('text/plain')).text());
            } });
            Object.defineProperty(navigator.clipboard, 'writeText', { value: async text => window.copiedMcpConfigs.push(text) });` });
    } finally {
        if (previousToken !== undefined) process.env.CAINFLOW_MCP_TOKEN = previousToken;
    }
});
