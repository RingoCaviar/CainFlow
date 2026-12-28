import { chooseWebFiles, webKitOriginals } from '../features/workflow/web-original-files.js';

const shelf = 'asset-kit';
const newId = () => crypto.randomUUID().replaceAll('-', '');
const missing = () => new Error('素材不可用，请重新定位原文件或重新收入素材。');
const label = value => String(value || '').trim().slice(0, 200);

// The kit document is the durable owner. The media cleanup cursor reads it
// in the same object store as workflow references, snapshots and media keys.
export function createWebAssetKit(documents, media, history) {
    const originals = webKitOriginals();
    async function load() {
        const { value, updatedAt } = await documents.read(shelf);
        if (!updatedAt) return { entries: [], updatedAt };
        if (!Array.isArray(value) || value.some(e => !/^[a-f0-9]{32}$/.test(e?.id)
            || typeof e.name !== 'string' || typeof e.group !== 'string' || !Array.isArray(e.tags)
            || !['text', 'image', 'video', 'file'].includes(e.kind)
            || (e.reference ? e.assetKey || !/^[a-f0-9]{32}$/.test(e.reference.id)
                : !/^media:[a-f0-9]{64}$/.test(e.assetKey))) || new Set(value.map(e => e.id)).size !== value.length) {
            throw new Error('素材夹数据损坏，请恢复后重试。');
        }
        return { entries: value, updatedAt };
    }

    async function save({ entries, updatedAt }, assetKey) {
        if (!await documents.write(shelf, entries, {
            expectedUpdatedAt: updatedAt, isCurrent: () => true,
            stage: assetKey && (store => new Promise((resolve, reject) => {
                const request = store.getKey(assetKey);
                request.onsuccess = () => request.result ? resolve(true) : reject(missing());
                request.onerror = () => reject(request.error);
            }))
        })) throw new Error('素材夹已在其他页面更新，请重试。');
    }

    async function summary(entry) {
        const { id, name, tags, pinned, group, kind, mime } = entry;
        const info = entry.reference ? await originals.info(entry).catch(() => null) : null;
        return { id, name, tags, pinned, group, kind: info?.kind || kind, mime: info?.mime || mime,
            available: entry.reference ? !!info : true, external: !!entry.reference, version: info?.version };
    }

    async function addOriginal(source, group, replacing) {
        const kit = await load();
        const old = replacing && kit.entries.find(item => item.id === replacing);
        if (replacing && !old?.reference) throw missing();
        for (const entry of kit.entries) {
            if (entry !== old && entry.reference && await originals.matches(entry, source)) {
                if (old) throw new Error('该原文件已在素材夹中。');
                return { entry: await summary(entry), duplicate: true };
            }
        }
        const id = old?.id || newId();
        const reference = await originals.add(id, source);
        const entry = { id, name: reference.name, tags: [], group: label(group), pinned: false,
            ...old, reference, kind: reference.kind, mime: reference.mime };
        if (old) kit.entries[kit.entries.indexOf(old)] = entry;
        else kit.entries.unshift(entry);
        try { await save(kit); }
        catch (error) { await originals.remove(entry); throw error; }
        if (old) await originals.remove(old);
        return { entry: await summary(entry) };
    }

    async function add({ assetKey, historyId, fileVersion, source, name, group }) {
        if (source) return addOriginal(await originals.fromNode(source), group);
        const id = newId();
        const staging = !assetKey;
        if (staging) {
            const item = fileVersion && await history.getHistoryEntry(historyId, { fileVersion });
            if (!item?.image) throw missing();
            assetKey = (await media.putMediaAsset(item.image, 'asset-kit-import', id)).asset_key;
        }
        try {
            const blob = await media.getImageAssetBlob(assetKey);
            if (!blob || !/^(image|video)\//.test(blob.type)) throw missing();
            const kit = await load();
            const duplicate = kit.entries.find(entry => entry.assetKey === assetKey);
            if (duplicate) return { entry: await summary(duplicate), duplicate: true };
            const entry = { id, name: label(name) || '素材', tags: [], group: label(group), pinned: false,
                assetKey, kind: blob.type.split('/')[0], mime: blob.type };
            kit.entries.unshift(entry);
            await save(kit, assetKey);
            return { entry: await summary(entry) };
        } finally {
            if (staging) await media.removeMediaReference('asset-kit-import', id, assetKey);
        }
    }

    async function request(action, args = {}) {
        if (action === 'add') return add(args);
        const kit = await load();
        if (action === 'list') {
            const entries = kit.entries.filter(item => (args.group === undefined || item.group === args.group)
                && [item.name, ...item.tags].join(' ').toLowerCase().includes(label(args.query).toLowerCase()));
            return Promise.all(entries.sort((a, b) => Number(b.pinned) - Number(a.pinned)).map(summary));
        }
        const entry = kit.entries.find(item => item.id === args.id);
        if (!entry) throw missing();
        if (action === 'delete') {
            kit.entries.splice(kit.entries.indexOf(entry), 1);
            await save(kit);
            if (entry.reference) await originals.remove(entry);
        } else if (action === 'update') {
            if (typeof args.pinned === 'boolean') entry.pinned = args.pinned;
            if (args.name !== undefined) entry.name = label(args.name) || entry.name;
            if (args.group !== undefined) entry.group = label(args.group);
            if (args.tags) entry.tags = [...new Set(args.tags.map(label).filter(Boolean))];
            await save(kit);
        } else if (action === 'preview') {
            if (entry.reference) {
                const info = await originals.info(entry);
                if (info.kind !== 'image') throw missing();
                return originals.preview(entry, info.version);
            }
            const url = await media.getImageAsset(entry.assetKey);
            if (!url) throw missing();
            return url;
        } else if (action === 'prepare') {
            if (entry.reference) {
                return { fileImport: await originals.insert(entry, args.workflowId, args.nodeId) };
            }
            if (!await media.mediaAssetExists(entry.assetKey)) throw missing();
            return { managed: true, kind: entry.kind, assetKey: entry.assetKey };
        } else throw new Error('不支持的素材夹操作');
    }

    async function collect(sources, group, replacing) {
        const results = [];
        for (const source of await Promise.all(sources)) results.push(await addOriginal(source, group, replacing));
        return results;
    }
    return {
        request,
        choose: async (group, id) => collect(await chooseWebFiles(!id), group, id),
        drop: (transfer, group) => collect([...transfer.items].filter(item => item.kind === 'file').map(item => {
            const selection = item.getAsFile();
            return Promise.resolve(item.getAsFileSystemHandle?.()).then(handle => ({ handle, selection }));
        }), group)
    };
}
