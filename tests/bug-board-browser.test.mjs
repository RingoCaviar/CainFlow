import { stopChild } from './helpers/test-process.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { testWorkspace as tmpdir } from '../scripts/test-workspace.mjs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withAppBrowser } from './helpers/app-browser.mjs';

test('local bug board supports scoped handoff, agent updates, rejection, another fix and approval', { timeout: 50000 }, async () => {
    const root = await mkdtemp(join(tmpdir(), 'feedback-board-'));
    const python = process.env.CAINFLOW_PYTHON || 'python';
    const script = fileURLToPath(new URL('../.agents/skills/bug-board/scripts/board.py', import.meta.url));
    const args = ['-X', 'utf8', script, '--root', root];
    const server = spawn(python, [...args, 'serve'], { windowsHide: true });
    const closed = new Promise(resolve => server.once('close', resolve));
    const startup = new Promise((_, reject) => server.once('error', reject));
    const run = (...extra) => execFileSync(python, [...args, ...extra], { encoding:'utf8', windowsHide:true, timeout:5000 });
    try {
        const [line] = await Promise.race([startup, once(server.stdout, 'data', { signal: AbortSignal.timeout(5000) })]);
        const url = line.toString().trim().split(' ')[1];
        assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
        assert.equal(run('serve').trim(), 'READY ' + url);
        const badOrigin = await fetch(url + 'api', { method:'POST', headers:{ Origin:'https://example.test', 'Content-Type':'application/json' }, body:'{}' });
        assert.equal(badOrigin.status, 403);
        await withAppBrowser({ nodes:[], connections:[], autoCheckUpdatesOnLoad:false }, async app => {
            const { evaluate, send, waitFor } = app;
            await send('Page.navigate', { url });
            await waitFor("document.querySelector('#sync')?.textContent === '本地保存'");
            const create = async (title, description, count) => {
                await evaluate(`document.querySelector('[data-new]').click();
                    document.querySelector('[name=title]').value=${JSON.stringify(title)};
                    document.querySelector('[name=description]').value=${JSON.stringify(description)};
                    document.querySelector('#issueForm').requestSubmit()`);
                await waitFor(`document.querySelectorAll('#cards article').length===${count}`);
            };
            await create('素材拖到画布后没有显示', '多选三张图片，拖动到画布空白处，松开鼠标后画布没有更新。', 1);
            await create('调整分组大小时边框闪烁', '拖动分组右下角时，分组背景会闪烁。', 2);
            await create('工作流列表滚动位置丢失', '切换标签再返回后，滚动条回到顶部。', 3);
            await evaluate(`Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>window.copied=text}});
                document.querySelector('#cards article input').click();
                document.querySelector('#quickCopy').click()`);
            const summary = await evaluate('window.copied');
            assert.match(summary, /BUG-003/);
            assert.doesNotMatch(summary, /BUG-001/);
            const {board} = JSON.parse(run('list'));
            assert.ok(summary.includes(board));
            const change = (id, action, version, note) => JSON.parse(run(action, String(id), '--board', board,
                '--version', String(version), '--note', note));
            change(1,'start',1,'检查拖动事件');
            change(2,'start',1,'复现问题');
            change(2,'review',2,'已修正边框状态。请缩小分组后再放大。');
            await waitFor("document.querySelector('article:nth-child(2) .status')?.textContent==='待复审'");
            const second = "document.querySelector('article:nth-child(2)')";
            await evaluate(second + ".click();document.querySelector('[name=note]').value='快速拖动仍会闪烁';document.querySelector('#formButtons button').click()");
            await waitFor(second + ".querySelector('.status').textContent==='需修改'");
            await evaluate("document.querySelector('#clear').click();document.querySelector('#export').click()");
            const body = await evaluate("document.querySelector('#preview').value");
            assert.match(body, /快速拖动仍会闪烁/);
            assert.doesNotMatch(body, /BUG-001/);
            await evaluate("document.querySelector('#downloadBtn').click()");
            let file;
            for (let attempt = 0; attempt < 50 && !file; attempt++) {
                await delay(60);
                file = (await readdir(app.downloadDirectory)).find(name => name.endsWith('.md'));
            }
            assert.ok(file, 'expected a Markdown download');
            assert.equal(await readFile(join(app.downloadDirectory, file), 'utf8'), body);
            change(2,'start',4,'验证连续拖动');
            change(2,'review',5,'已增加连续拖动测试');
            await send('Page.reload',{});
            await waitFor(second + "?.querySelector('.status').textContent==='待复审'");
            await evaluate(second + ".click();document.querySelector('#formButtons .primary').click()");
            await waitFor(second + ".querySelector('.status').textContent==='已通过'");
            assert.equal(JSON.parse(run('show','2')).history.length,7);
            await send('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
            assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth'),true);
        });
    } finally {
        await stopChild(server, closed);
        await rm(root,{recursive:true,force:true,maxRetries:3});
    }
});
