import { publicBlueprintLabel } from '../subflow-blueprints/subflow-blueprint-actions.js';
import { publicCanvasLabel } from '../canvas-mcp/public-canvas-label.js';

function unquote(value) {
    const text = (value || '').trim();
    const match = text.match(/^(?:「([\s\S]*)」|『([\s\S]*)』|“([\s\S]*)”|"([\s\S]*)")$/);
    return match ? match.slice(1).find(part => part !== undefined).trim() : text;
}

function parseSnapshotRequest(text) {
    const list = text.match(/^(?:查看|列出)(?:当前)?工作流快照(?:列表)?(?:\s*第\s*(\d+)\s*页)?$/);
    if (list) return { method: 'list_snapshots', args: { offset: (Number(list[1] || 1) - 1) * 10, limit: 10 } };
    const create = text.match(/^(?:创建|新建|保存)(?:当前)?工作流快照\s*(「[^」]+」|『[^』]+』|“[^”]+”|"[^"]+")$/);
    if (create) return { method: 'create_snapshot', args: { name: unquote(create[1]) } };
    const derive = text.match(/^基于(?:工作流)?快照\s*ID\s+([a-f\d]{32})\s*新建(?:工作流)?副本\s*(「[^」]+」|『[^』]+』|“[^”]+”|"[^"]+")$/i);
    if (derive) return { method: 'derive_snapshot', args: { snapshotId: derive[1], name: unquote(derive[2]) } };
    const recover = text.match(/^(?:预览|确认)?(?:原地)?恢复(?:工作流)?快照\s*ID\s+([a-f\d]{32})$/i);
    if (recover) return { method: 'prepare_restore_snapshot', args: { snapshotId: recover[1] } };
    const detail = text.match(/^查看(?:工作流)?快照\s*ID\s+([a-f\d]{32})$/i);
    if (detail) return { method: 'list_snapshots', args: { snapshotId: detail[1], limit: 10, offset: 0 } };
    return null;
}

function parseBlueprintRequest(text) {
    const list = text.match(/^(?:列出|查看|搜索)(?:工作流)?片段(?:库|列表)?(?:\s*(?:关键词|搜索)\s*(「[^」]+」|\S+))?(?:\s*标签\s*(「[^」]+」|\S+))?(?:\s*第\s*(\d+)\s*页)?$/);
    if (list) return { method: 'list_blueprints', args: {
        query: unquote(list[1]), tag: unquote(list[2]), offset: (Number(list[3] || 1) - 1) * 10, limit: 10
    } };
    const action = text.match(/^(查看|插入|添加|预览|试试|考虑|能否|可以|想看看|只预览|仅预览|先预览)?(?:插入)?(?:工作流)?片段\s*(?:ID\s+([\w-]+)|(「[^」]+」|『[^』]+』|“[^”]+”|"[^"]+"|bp_[\w-]+))(吗|[？?]|吗[？?])?$/i);
    if (action) {
        const [, verb, id, name, question] = action;
        return { method: verb === '查看' ? 'get_blueprint' : 'insert_blueprint',
            args: id || name.startsWith('bp_') ? { blueprintId: id || name } : { name: unquote(name) },
            preview: Boolean(question) || !['添加', '插入'].includes(verb) };
    }
    const save = text.match(/^(?:把|将)?(选中(?:的)?节点|(?:节点)?分组\s*.+?|节点\s*ID\s+[\w-]+(?:\s*[,，、]\s*[\w-]+)*)\s*(?:保存|存)为(?:新)?(?:工作流)?片段\s*(「[^」]+」|『[^』]+』|“[^”]+”|"[^"]+")$/);
    if (save) {
        const source = save[1].startsWith('选中') ? { selected: true }
            : save[1].includes('分组') ? { group: save[1].replace(/^(?:节点)?分组\s*/, '') }
                : { nodeIds: save[1].replace(/^节点\s*ID\s+/, '').split(/\s*[,，、]\s*/) };
        return { method: 'save_blueprint', args: { ...source, name: unquote(save[2]) } };
    }
    return null;
}

export function parseAgentAppRequest(value) {
    const text = String(value || '').trim().replace(/^(?:(?:请(?:帮我)?|帮我|麻烦(?:帮我)?|直接)\s*)+/, '');
    const actionText = text.replace(/[。！!]$/, '');
    const assetPage = actionText.match(/\s+第\s*(\d+)\s*页$/);
    const assetListText = assetPage ? actionText.slice(0, assetPage.index) : actionText;
    const assetList = assetListText.match(/^(?:列出|查看|搜索|检索)素材夹(?:\s*(?:分组\s*[:：]\s*(.+)|\s*[:：]?\s*(.+)))?$/);
    if (assetList) return { method: 'list_asset_kit', args: { ...(assetList[1] ? { group: unquote(assetList[1]) } : { query: unquote(assetList[2]) }),
        offset: (Number(assetPage?.[1] || 1) - 1) * 20, limit: 20 } };
    const assetInsert = actionText.match(/^(?:插入|添加)素材夹(?:条目|素材)?\s*(?:ID\s*)?([a-f0-9]{32})(?:\s*(?:并)?(?:连接到|连入)\s*(?:节点\s*)?([\w-]+))?$/i);
    if (assetInsert) return { method: 'insert_asset_kit', args: { assetId: assetInsert[1], ...(assetInsert[2] ? { targetNodeId: assetInsert[2] } : {}) }, preview: true };
    const snapshot = parseSnapshotRequest(actionText);
    if (snapshot) return snapshot;
    const blueprint = parseBlueprintRequest(actionText);
    if (blueprint) return blueprint;
    const experiment = actionText.match(/^(继续实验|重试实验)\s*(「[^」]+」|『[^』]+』|“[^”]+”|"[^"]+"|@[^@\[\]\r\n]+\[[^\]\r\n]+\])(?:\s+组合\s+(.+))?$/);
    if (experiment) return { method: 'run_canvas', args: { experiment: experiment[2], retryFailed: experiment[1] === '重试实验', combinationId: experiment[3] } };
    if (/^(?:运行|执行|启动)\s*(?:当前)?工作流$/.test(actionText)) return { method: 'run_canvas', args: {} };
    if (/^(?:运行|执行)\s*(?:我)?选中(?:的)?节点$/.test(actionText)) return { method: 'run_canvas', args: { selected: true } };
    const runGroup = actionText.match(/^(?:仅|只)?(?:运行|执行)\s*(?:节点)?分组\s*(.+)$/);
    if (runGroup && !/[？?]$/.test(runGroup[1])) return { method: 'run_canvas', args: { group: unquote(runGroup[1]) } };
    const runTo = actionText.match(/^运行到\s*(.+)$/);
    if (runTo && !/[？?]$/.test(runTo[1])) return { method: 'run_canvas', args: { target: runTo[1] } };
    const namedNodeCommand = actionText.match(/^(运行|执行|停止|中止)\s*(?:节点\s*)?(「[^」]+」|『[^』]+』|“[^”]+”|"[^"]+"|@[^@\[\]\r\n]+\[[^\]\r\n]+\])(?:\s*节点)?$/);
    if (namedNodeCommand) return { method: /运行|执行/.test(namedNodeCommand[1]) ? 'run_canvas' : 'stop_workflow', args: { node: namedNodeCommand[2] } };
    if (/^(?:停止|中止)\s*(?:当前)?工作流(?:运行)?$/.test(actionText)) return { method: 'stop_workflow', args: {} };
    if (/^(?:停止|中止)\s*(?:我)?选中(?:的)?节点(?:运行)?$/.test(actionText)) return { method: 'stop_workflow', args: { selected: true } };
    if (/^(?:撤销|撤回)(?:画布)?(?:上一步(?:操作)?)?$/.test(actionText)) return { method: 'undo_canvas', args: {} };
    if (/^(?:重做(?:画布)?(?:上一步(?:操作)?)?|恢复(?:刚才|刚刚)撤销的操作)$/.test(actionText)) return { method: 'redo_canvas', args: {} };
    const create = text.match(/^(?:新建|创建)(?:一个|一份)?\s*(?:空白|空)\s*工作流(?:[，,\s]*(?:名字是|名称为|命名为|名为|叫做?|[：:])\s*(.+?))?[。！!]?$/);
    if (create) return { method: 'create_workflow', args: create[1] ? { name: unquote(create[1]) } : {} };
    const namedWorkflow = text.match(/^(?:新建|创建)(?:一个|一份)?\s*(?:名为|叫做?)\s*(「[^」]+」|『[^』]+』|“[^”]+”|"[^"]+")\s*的(?:空白|空)工作流[。！!]?$/);
    if (namedWorkflow) return { method: 'create_workflow', args: { name: unquote(namedWorkflow[1]) } };
    if (/^(?:查看|列出|打开)(?:最近的?|最新的?)?历史(?:图片|图像|图)列表[。！!]?$/.test(text)
        || /^(?:查看|列出)(?:最近的?|最新的?)?历史(?:图片|图像|图)[。！!]?$/.test(text)) return { method: 'list_history', args: { limit: 10 } };
    const note = text.match(/^(?:给|把|为)\s*(?:最新(?:的|一张)?\s*历史(?:图片|图像|图)|历史(?:图片|图像|图)\s*(?:ID\s*)?(-?\d+))\s*(?:加(?:个|上)?备注|备注(?:为)?|添加备注|修改备注(?:为)?|的备注(?:改为|设为))\s*[：:]?\s*(.+)$/i);
    if (note) return { method: 'annotate_history', args: { ...(note[1] ? { id: Number(note[1]) } : {}), note: unquote(note[2]) } };
    const clear = text.match(/^(?:清空|删除)\s*(?:最新(?:的|一张)?\s*历史(?:图片|图像|图)|历史(?:图片|图像|图)\s*(?:ID\s*)?(-?\d+))\s*(?:的)?备注[。！!]?$/i);
    if (clear) return { method: 'annotate_history', args: { ...(clear[1] ? { id: Number(clear[1]) } : {}), note: '' } };
    const historyImport = text.match(/^导入\s*历史(?:图片|图像|图)\s*(?:ID\s*)?(-?\d+(?:\s*[,，、]\s*-?\d+)*)(?:\s*(?:到|进|至)\s*(?:当前)?画布)?[。！!]?$/i)
        || text.match(/^(?:把|将)\s*历史(?:图片|图像|图)\s*(?:ID\s*)?(-?\d+(?:\s*[,，、]\s*-?\d+)*)\s*(?:导入|加入)\s*(?:(?:到|进|至)\s*)?(?:当前)?画布[。！!]?$/i);
    if (historyImport) return { method: 'import_history', args: { ids: historyImport[1].split(/[,，、]/).map(Number) } };
    if (/^(?:查看|列出)(?:已保存的?提示词|提示词库)[。！!]?$/.test(text)) return { method: 'list_prompts', args: { limit: 10 } };
    const preset = text.match(/^(?:把|将)\s*(?:(?:提示词库|库)(?:里(?:的)?|中(?:的)?|的)?\s*)?(?:提示词\s*)?(「[^」]+」|『[^』]+』|“[^”]+”|"[^"]+")\s*(?:套用|应用)(?:到|至)\s*(.+?)\s*的\s*(普通|系统)?提示词[。！!]?$/);
    if (preset) return { method: 'apply_prompt', args: { name: unquote(preset[1]), selector: preset[2].trim(),
        target: preset[3] === '系统' ? 'system' : 'prompt' } };
    const prompt = text.match(/^(?:保存|收藏)(?:到提示词库的?)?\s*提示词\s*(「[^」]+」|『[^』]+』|“[^”]+”|"[^"]+"|[^：:\r\n]+?)\s*[：:]\s*([\s\S]+)$/);
    if (prompt) return { method: 'save_prompt', args: { name: unquote(prompt[1]), content: unquote(prompt[2]) } };
    const promptToLibrary = text.match(/^把(?:提示词)?\s*(「[\s\S]*?」|『[\s\S]*?』|“[\s\S]*?”|"[\s\S]*?")\s*(?:保存|存|加入)(?:到|进)?提示词库[，,\s]*(?:命名为|名称为|名为|叫做?)\s*(.+?)[。！!]?$/);
    if (promptToLibrary) return { method: 'save_prompt', args: { name: unquote(promptToLibrary[2]), content: unquote(promptToLibrary[1]) } };
    return null;
}

function findTargetNode(context, selector) {
    if (!context?.workflowId) throw new Error('请先打开要编辑的 CainFlow 工作流。');
    if (/^(?:我)?选中(?:的)?节点$/.test(selector)) {
        const selected = context.summary.selectedIds;
        if (selected.length !== 1) throw new Error('请只选中一个目标节点，或使用 @节点 指定目标。');
        return selected[0];
    }
    const mention = selector.match(/^@[^@\[\]\r\n]+\[([^\]\r\n]+)\]$/);
    const explicitId = mention?.[1] || selector.match(/^节点\s*ID\s+(\S+)$/i)?.[1];
    const quotedName = selector.match(/^节点\s*(「[^」]+」|『[^』]+』|“[^”]+”|"[^"]+")$/)?.[1];
    const name = unquote(quotedName || selector);
    const matches = context.nodes.filter(node => explicitId ? node.id === explicitId : node.name === name);
    if (matches.length > 1) throw new Error('画布中有同名节点，请使用 @节点 或节点 ID 指定目标。');
    if (!matches.length) throw new Error('当前画布找不到指定节点。');
    return matches[0].id;
}

function findTargetGroup(context, selector) {
    if (!context?.workflowId) throw new Error('请先打开要编辑的 CainFlow 工作流。');
    const explicitId = selector.match(/^ID\s+(\S+)$/i)?.[1];
    const name = unquote(selector);
    const groups = context.groups || [];
    const matches = groups.filter(group => explicitId ? group.id === explicitId : (group.id === name || group.title === name));
    if (matches.length > 1) throw new Error('画布中有同名分组，请使用分组 ID 指定目标。');
    if (!matches.length) throw new Error('当前画布找不到指定节点分组。');
    return matches[0].id;
}

function canvasSource(args, context) {
    if (args.experiment) {
        const targetNodeId = findTargetNode(context, args.experiment);
        const node = context.nodes.find(item => item.id === targetNodeId);
        const round = node?.batchSweepRound;
        if (!round) throw new Error('该节点没有可继续的实验轮次。');
        const combinationIds = args.combinationId ? [args.combinationId] : args.retryFailed ? round.combinations.filter(item => item.status === 'failed').map(item => item.id) : undefined;
        return { targetNodeId, batchSweepRetry: { roundId: round.id, ...(combinationIds ? { combinationIds } : {}) } };
    }
    if (args.selected) return { nodeIds: context?.summary.selectedIds || [] };
    if (args.group) return { groupId: findTargetGroup(context, args.group) };
    if (args.target) return { targetNodeId: findTargetNode(context, args.target) };
    if (args.node) return { nodeIds: [findTargetNode(context, args.node)] };
    return args.nodeIds ? { nodeIds: args.nodeIds } : {};
}

function insertedMessage(result) {
    const warnings = [];
    if (result.degradedNodes.length) warnings.push('模型已降级或待重选 ' + result.degradedNodes.map(item => item.nodeId).join('、'));
    if (result.unboundFileNodeIds.length) warnings.push('待定位原文件 ' + result.unboundFileNodeIds.join('、'));
    return ['已插入工作流片段「' + result.name + '」，新增 ' + result.nodeIds.length + ' 个节点。', ...warnings].join('\n');
}

export async function runAgentAppRequest({ method, args, preview }, actions, options) {
    if (method === 'list_asset_kit') {
        const page = await actions.dispatch(method, args, options);
        const lines = page.entries.map(entry => [entry.name, entry.id, entry.group || '未分组', ...entry.tags,
            entry.kind, entry.available ? '可用' : '缺失'].join(' · '));
        if (page.nextOffset !== null) {
            const filter = args.group !== undefined ? ` 分组：${publicCanvasLabel(args.group)}` : ` ${publicCanvasLabel(args.query)}`;
            lines.push(`下一页可输入「列出素材夹${filter} 第 ${page.nextOffset / 20 + 1} 页」。`);
        }
        return lines.join('\n') || '没有匹配的素材。';
    }
    if (method === 'insert_asset_kit') {
        const result = await actions.dispatch(method, args, { ...options, preview: true });
        return { message: `素材夹「${result.entry.name}」插入方案`, assetKitPreview: {
            entry: result.entry, targetNodeId: result.targetNodeId,
            apply: async current => { await result.insert(current); return '已插入素材夹文件，可撤销。'; }
        } };
    }
    if (method === 'list_snapshots') {
        const page = await actions.dispatch(method, args, options);
        const rows = page.snapshots.map(item => {
            const { summary, diff } = item;
            const date = item.createdAt ? new Date(item.createdAt).toLocaleString() : '';
            const details = [item.name, item.id, item.kind === 'auto_safety' ? '自动保护' : '手动里程碑',
                date, item.description, `${summary.nodeCount} 个节点`, `${summary.groupCount} 个分组`,
                `${summary.resultCount} 个结果`, `当前新增 ${diff.added}、删除 ${diff.removed}、变更 ${diff.changed}`];
            return details.filter(Boolean).join(' · ');
        });
        if (page.nextOffset !== null) rows.push('下一页可输入「列出工作流快照 第 ' + (page.nextOffset / args.limit + 1) + ' 页」。');
        return rows.join('\n') || '当前工作流暂无快照。';
    }
    if (method === 'create_snapshot') {
        const result = await actions.dispatch(method, args, options);
        return '已创建工作流快照「' + result.name + '」 · ' + result.id;
    }
    if (method === 'derive_snapshot') {
        const result = await actions.dispatch(method, args, options);
        return '已新建工作流「' + result.name + '」。';
    }
    if (method === 'prepare_restore_snapshot') {
        const result = await actions.dispatch(method, args, options);
        return { message: '工作流快照「' + result.name + '」恢复方案', snapshotPreview: {
            diff: result.diff, summary: result.summary,
            apply: async current => {
                const restored = await result.apply(current);
                return restored.missingCount ? '已恢复工作流快照，部分媒体缺失。' : '已恢复工作流快照。';
            }
        } };
    }
    if (method === 'list_blueprints') {
        const page = await actions.dispatch(method, args, options);
        const lines = page.blueprints.map(({ id, name, summary, tags }) =>
            [name, id, summary.nodeCount + ' 个节点', ...tags].join(' · '));
        if (page.nextOffset !== null) {
            const query = publicBlueprintLabel(args.query), tag = publicBlueprintLabel(args.tag);
            const filters = (query ? ' 关键词「' + query + '」' : '') + (tag ? ' 标签「' + tag + '」' : '');
            lines.push('下一页可输入「列出工作流片段' + filters + ' 第 ' + (page.nextOffset / args.limit + 1) + ' 页」。');
        }
        return lines.join('\n') || '未找到工作流片段。';
    }
    if (method === 'save_blueprint') {
        const source = canvasSource(args, options.context);
        const result = await actions.dispatch(method, { name: args.name, ...source }, options);
        return '已新建工作流片段「' + result.name + '」 · ' + result.id;
    }
    if (method === 'get_blueprint' || method === 'insert_blueprint') {
        let { blueprintId } = args;
        if (!blueprintId) {
            const page = await actions.dispatch('list_blueprints', { query: args.name, limit: 50 }, options);
            const matches = page.blueprints.filter(item => item.name === args.name);
            if (matches.length !== 1 || page.nextOffset !== null) throw new Error('无法确定唯一片段，请列出工作流片段并指定 ID。');
            blueprintId = matches[0].id;
        }
        const result = await actions.dispatch(method, { blueprintId }, { ...options, preview });
        if (method === 'get_blueprint') {
            const { nodes, connections, groups, noteCount } = result.graph;
            return [result.name + ' · ' + groups.length + ' 个分组 · ' + noteCount + ' 张便签',
                ...nodes.map(node => [node.id, node.type, node.executionMode].join(' · ')),
                ...connections.map(({ from, to }) => from.nodeId + '.' + from.port + ' → ' + to.nodeId + '.' + to.port)
            ].join('\n');
        }
        if (preview) return {
            message: '工作流片段「' + result.name + '」', blueprintPreview: {
                summary: result.summary, apply: async current => insertedMessage(await result.insert(current))
            }
        };
        return { message: insertedMessage(result), ...result };
    }
    if (method === 'run_canvas' || method === 'stop_workflow') {
        const scope = canvasSource(args, options?.context);
        const result = await actions.dispatch(method, scope, options);
        if (method === 'run_canvas') return result.started ? '已启动指定范围的运行。' : '该运行未启动，请检查画布中的节点状态。';
        return result.stopped ? '已请求停止指定范围内的运行。' : '指定范围内没有可停止的运行。';
    }
    if (method === 'undo_canvas' || method === 'redo_canvas') {
        const { changed } = await actions.dispatch(method, args, options);
        const verb = method === 'undo_canvas' ? '撤销' : '重做';
        return changed ? '已' + verb + '上一步画布操作。' : '当前无法' + verb + '画布操作，请查看画布状态。';
    }
    if (method === 'annotate_history') {
        const { items } = await actions.dispatch('list_history', { ...(args.id !== undefined ? { id: args.id } : {}), limit: 1 }, options);
        const item = args.id !== undefined ? items.find(candidate => candidate.id === args.id) : items[0];
        if (!item) throw new Error('当前保存目录里找不到这张历史图片。');
        const result = await actions.dispatch(method, { id: item.id, fileVersion: item.fileVersion, note: args.note }, options);
        return result.note ? '已保存历史图片备注「' + result.note + '」。' : '已清空历史图片备注。';
    }
    if (method === 'import_history') {
        if (args.ids.length > 20 || new Set(args.ids).size !== args.ids.length
            || args.ids.some(id => !Number.isSafeInteger(id) || id === 0)) throw new Error('请输入 1 至 20 个不同的历史图片 ID。');
        const items = [];
        for (const id of args.ids) {
            const { items: candidates } = await actions.dispatch('list_history', { id, limit: 1 }, options);
            const item = candidates.find(candidate => candidate.id === id);
            if (!item) throw new Error('当前保存目录里找不到历史图片 ' + id + '。');
            items.push({ id, fileVersion: item.fileVersion });
        }
        const result = await actions.dispatch(method, { items }, options);
        return '已导入 ' + result.imported.length + ' 张历史原图。';
    }
    if (method === 'apply_prompt') {
        const nodeId = findTargetNode(options?.context, args.selector);
        const result = await actions.dispatch(method, { nodeId, name: args.name, target: args.target }, { ...options, preview: true });
        return { message: '已找到提示词「' + result.promptName + '」，请确认后应用。', canvasPlan: result.plan };
    }
    const result = await actions.dispatch(method, args, options);
    if (method === 'create_workflow') return '已新建空白工作流「' + result.name + '」。';
    if (method === 'save_prompt') return '已保存到提示词库「' + result.name + '」。';
    if (method === 'list_history') {
        const lines = result.items.map(item => '- ' + item.id + ' · ' + (item.note || item.filename || '历史图片'));
        return lines.length ? ['当前目录最近的历史图片', ...lines].join('\n') : '当前保存目录还没有历史图片。';
    }
    const lines = result.prompts.map(prompt => '- ' + prompt.name);
    return lines.length ? ['提示词库', ...lines].join('\n') : '提示词库还没有内容。';
}
