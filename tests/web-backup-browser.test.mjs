import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { withSite } from './helpers/web-site.mjs';

const png = 'data:image/png;base64,' + (await readFile(new URL('./fixtures/reference-red.png', import.meta.url))).toString('base64');
const setup = `(async () => {
    const { createWebWorkflows } = await import('./js/services/web-workflows.js');
    const { createWebHistory } = await import('./js/services/web-history.js');
    const { openWebDocuments, openOriginalsDirectory } = await import('./js/services/web-documents.js');
    const { siteId } = window.__cainflowRuntime;
    window.db = await openWebDocuments(siteId);
    window.folder = await openOriginalsDirectory(siteId);
    window.library = createWebHistory(folder, db);
    const api = createWebWorkflows(db);
    window.files = api.workflowServices;
    window.media = api.media;
    window.sample = '${png}';
    window.select = (selector, file) => {
        const input = document.querySelector(selector);
        const transfer = new DataTransfer();
        transfer.items.add(file);
        input.files = transfer.files;
        input.dispatchEvent(new Event('change'));
    };
    HTMLAnchorElement.prototype.click = function () {
        window.download = fetch(this.href).then(r => r.blob()).then(blob => new File([blob], this.download));
    };
})()`;

async function seed({ evaluate }) {
    await evaluate(setup);
    await evaluate(`(async () => {
        const { asset_key } = await media.saveWorkflowNodeMediaAsset(sample, 'first', 'image');
        window.asset = asset_key;
        const graph = { nodes: [{type:'ImageImport',id:'image',imageImportAssetKey:asset_key}],
            connections:[], canvas:{x:0,y:0,zoom:1} };
        await files.importWorkflows([{name:'Shelf/Alpha',data:graph},{name:'Beta',data:graph}], [], false);
        await library.saveHistoryEntry({image:sample, prompt:'Fixture',model:'Offline'});
    })()`);
}

test('Web configuration exports portable settings and batch workflows including media, appends without collisions', async () => {
    await withSite('/', async app => {
        const { evaluate, waitFor, click } = app;
        await seed(app);
        await click('#btn-settings');
        await click('#settings-tab-button-general');
        await evaluate(`const line=document.querySelector('#setting-connection-line-type');
            line.value='orthogonal';line.dispatchEvent(new Event('change'))`);
        await click('#btn-export-config');
        await click('#config-modal-action');
        await waitFor('!!window.download');
        assert.deepEqual(await evaluate(`(async () => {
            const {readConfigArchive, readJsonEntry, readWorkflowEntries} = await import('./js/features/settings/config-archive.js');
            const entries=await readConfigArchive(await download);
            const settings=readJsonEntry(entries,'settings/settings.json');
            return [settings.connectionLineType, 'proxy' in settings, readWorkflowEntries(entries).length,
                entries.has('media/' + asset.slice(6))];
        })()`), ['orthogonal', false, 2, true]);
        await evaluate(`line.value='bezier';line.dispatchEvent(new Event('change'))`);
        await click('#btn-import-config');
        await evaluate(`document.querySelector('#input-config-file').click = () => {}`);
        await click('#config-modal-action');
        await evaluate("download.then(file => select('#input-config-file',file))");
        await waitFor("files.fetchWorkflows().then(names => names.length === 4)");
        await waitFor("db.read('session').then(r=>r.value.connectionLineType==='orthogonal')");
        assert.deepEqual(await evaluate("files.fetchWorkflows().then(names=>names.sort())"),
            ['Beta','Beta (2)','Shelf/Alpha','Shelf/Alpha (2)']);
        assert.equal(await evaluate(`files.loadWorkflowFromFile('Beta (2)').then(g=>g.nodes[0].imageImportAssetKey===asset)`), true);
        await waitFor("document.body.innerText.includes('已导入 2 个工作流')");
        await click('#btn-import-config');
        await click('#config-import-mode-replace');
        await click('#config-modal-action');
        await evaluate("download.then(file => select('#input-config-file',file))");
        await waitFor("!!document.querySelector('#app-action-dialog:not(.hidden) [data-dialog-style-1-action=confirm]')");
        await click('#app-action-dialog [data-dialog-style-1-action=confirm]');
        await waitFor("files.fetchWorkflows().then(names => names.length === 2)");
        await waitFor("files.loadWorkflowFromFile('Beta').then(g=>g.workflowId)");
        assert.deepEqual(await evaluate('files.fetchWorkflows().then(names => names.sort())'), ['Beta', 'Shelf/Alpha']);
    });
});

test('Web backup validates before restore and recovers history originals, settings and workflow media across reload', async () => {
    await withSite('/preview/', async app => {
        const { evaluate, waitFor, click } = app;
        await seed(app);
        await evaluate(`import('./js/services/web-file-handles.js').then(m=>m.writeHandle('original:fixture',folder))`);
        await evaluate(`(async () => {
            const child = await folder.getDirectoryHandle('nested',{create:true});
            const writer = await (await child.getFileHandle('child.png',{create:true})).createWritable();
            await writer.write(await (await fetch(sample)).blob());
            await writer.close();
            const {cacheDirectory}=await import('./js/services/web-media.js');
            const cache=await cacheDirectory(db.siteId);
            await cache.getFileHandle('unknown',{create:true});
        })()`);
        await evaluate(`db.write('logs_state',{apiKey:'sentinel-only',headers:{authorization:'sentinel-only'}},{isCurrent:()=>true})`);
        await click('#btn-settings');
        await click('#btn-export-config');
        await click('#web-backup-action');
        await waitFor('!!window.download');
        assert.equal(await evaluate("download.then(f=>f.text()).then(s=>s.includes('sentinel-only'))"),false);
        await click('#btn-import-config');
        await evaluate(`(async()=>{
            const f=await download;
            select('#web-backup-file',new File([f.slice(0,-1)],'broken.cainflow'));
        })()`);
        await waitFor("document.body.innerText.includes('恢复失败')");
        assert.equal(await evaluate('files.fetchWorkflows().then(n=>n.length)'),2);
        await evaluate(`(async()=>{
            const item=(await library.getHistoryPage({includeThumbs:false})).items.find(row=>row.prompt==='Fixture');
            await folder.removeEntry(item.relativePath);
            await folder.removeEntry('nested',{recursive:true});
            const first=await files.loadWorkflowFromFile('Beta');
            await files.deleteWorkflowFile('Beta',first.workflowId);
            const { transferWebBackup } = await import('./js/services/web-backup.js');
            const stream = FileSystemWritableFileStream.prototype;
            const write = stream.write;
            try {
                stream.write = function(blob) { return write.call(this, new Uint8Array(blob.size)); };
                await transferWebBackup({ file: await download, documents: db, historyDirectory: folder,
                    confirm: async () => true });
                throw new Error('Restored corrupt original');
            } catch (error) {
                if (!error.message.includes('恢复原件校验失败')) throw error;
            } finally {
                stream.write = write;
            }
            for await (const entry of folder.values()) {
                if (entry.kind === 'file') throw new Error('Corrupt original survived rollback');
                for await (const child of entry.values()) throw new Error('Unexpected ' + child.name);
            }
            if ((await files.fetchWorkflows()).includes('Beta')) throw new Error('Published failed restore');
            select('#web-backup-file',await download);
        })()`);
        await waitFor("!!document.querySelector('#app-action-dialog:not(.hidden) [data-dialog-style-1-action=confirm]')");
        await click('#app-action-dialog [data-dialog-style-1-action=confirm]');
        await waitFor('!window.download && window.__cainflowAppReady');
        await evaluate(setup);
        assert.ok(await evaluate("import('./js/services/web-file-handles.js').then(async m=>!await m.readHandle('original:fixture'))"));
        assert.deepEqual(await evaluate(`(async()=>{
            const graph=await files.loadWorkflowFromFile('Beta');
            const key=graph.nodes[0].imageImportAssetKey;
            const {cacheDirectory}=await import('./js/services/web-media.js');
            const cache=await cacheDirectory(db.siteId), paths=[];
            for await (const path of cache.keys()) paths.push(path);
            const {items}=await library.getHistoryPage({includeThumbs:false});
            return [await files.fetchWorkflows(), (await media.getImageAsset(key))===sample,
                items.some(row=>row.prompt==='Fixture'),items.some(row=>row.relativePath==='nested/child.png'),paths];
        })()`),[['Shelf/Alpha','Beta'],true,true,true,['unknown']]);
    });
});

test('Web warns once per missing asset on export and restore, with cancellable source details', async () => {
    await withSite('/', async app => {
        const { evaluate, waitFor, click } = app;
        await seed(app);
        await evaluate(`(async () => {
            const { workflowId } = await files.loadWorkflowFromFile('Beta');
            const tx = db.openTransaction('readwrite');
            const store = tx.objectStore('documents');
            store.delete(asset);
            const unreadable = 'media:' + 'b'.repeat(64);
            store.put({version:1, key:unreadable, size:1, mime_type:'image/png', blob:new Blob(['x'])}, unreadable);
            store.put({version:1,records:[{name:'<初稿>',assetKeys:[asset,'media:'+'a'.repeat(64)]}]},
                'snapshots:' + workflowId);
            store.put({version:1,updatedAt:1,value:[
                {id:'1'.repeat(32),name:'参考',kind:'image',tags:[],group:'',assetKey:unreadable},
                {id:'2'.repeat(32),name:'外部',kind:'file',tags:[],group:'',reference:{id:'3'.repeat(32)}}
            ]}, 'asset-kit');
            await new Promise(resolve => tx.oncomplete = resolve);
        })()`);
        async function decide(restore, choice) {
            if (restore) await evaluate("download.then(file => select('#web-backup-file',file))");
            else await click('#web-backup-action');
            await waitFor("!!document.querySelector('#app-action-dialog:not(.hidden) details')");
            const message = await evaluate("document.querySelector('#app-action-dialog .dialog-style-1-message').innerText");
            assert.match(message, /3 个素材/);
            assert.equal(message.includes('替换当前'), restore);
            await click('#app-action-dialog summary');
            const details = await evaluate("document.querySelector('#app-action-dialog details').innerText");
            for (const text of ['Shelf/Alpha','Beta','<初稿>','参考']) assert.ok(details.includes(text), details);
            assert.ok(!details.includes('外部'));
            await click('#app-action-dialog [data-dialog-style-1-action=' + choice + ']');
            if (choice === 'cancel') await waitFor("!document.querySelector('#web-backup-action').disabled");
        }
        await click('#btn-settings');
        await click('#btn-export-config');
        await decide(false, 'cancel');
        assert.equal(await evaluate('!!window.download'), false);
        await decide(false, 'confirm');
        await waitFor('!!window.download');
        await evaluate("files.loadWorkflowFromFile('Beta').then(g=>files.deleteWorkflowFile('Beta',g.workflowId))");
        await click('#btn-import-config');
        await decide(true, 'cancel');
        assert.deepEqual(await evaluate('files.fetchWorkflows()'), ['Shelf/Alpha']);
        await decide(true, 'confirm');
        await waitFor('!window.download && window.__cainflowAppReady');
        await evaluate(setup);
        assert.deepEqual(await evaluate('files.fetchWorkflows()'), ['Shelf/Alpha','Beta']);
    });
});
