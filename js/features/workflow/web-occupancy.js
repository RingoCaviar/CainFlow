// A native modal makes all canvas surfaces inert, including floating editors.
// It leaves the actual graph visible and keeps an independent copy action.
function createNotice() {
    const dialog = document.createElement('dialog');
    dialog.id = 'web-workflow-notice';
    dialog.setAttribute('aria-labelledby', 'web-workflow-message');
    dialog.innerHTML = `<p id="web-workflow-message" role="status"></p>
        <div><button class="btn" data-action="retry">尝试接管</button>
        <button class="btn" data-action="reload">重新打开</button>
        <button class="btn" data-action="later">稍后恢复</button>
        <button class="btn btn-primary" data-action="copy">另存副本</button></div>`;
    document.body.append(dialog);
    const message = dialog.querySelector('p');
    const button = key => dialog.querySelector('[data-action="' + key + '"]');
    let current;
    dialog.addEventListener('cancel', event => event.preventDefault());
    window.addEventListener('keydown', event => {
        if (dialog.open) event.stopImmediatePropagation();
    }, true);
    return (item, actions, text) => {
        if (item === current) return;
        current = item;
        if (!item) return dialog.close();
        message.textContent = text;
        for (const key of ['retry', 'reload', 'copy', 'later']) {
            const control = button(key);
            control.hidden = !actions[key];
            control.onclick = async () => {
                control.disabled = true;
                try {
                    const status = await actions[key]();
                    if (item === current && status) message.textContent = status;
                } catch (error) {
                    message.textContent = '操作未完成，修改仍保留。' + error.message;
                } finally {
                    control.disabled = false;
                }
            };
        }
        if (!dialog.open) dialog.showModal();
    };
}

export function createWebOccupancy(access, files) {
    return (win, getTabs, verify, { active, copied, flush }) => {
        const notice = createNotice();
        const opening = new Set();
        let drafts = [];
        let pending = access.observe();
        let suspended = false;
        let signature;

        async function copy(source) {
            const names = await files.fetchWorkflows();
            if (!names) throw new Error('读取目录失败，请重试');
            const base = source.name.split('/').at(-1) + ' 副本';
            let name = base;
            for (let i = 2; names.some(path => path.split('/').at(-1) === name); i++) name = base + ' ' + i;
            const data = { ...source.data, workflowId: crypto.randomUUID(), mediaOwnershipRevision: 1 };
            const result = await files.saveWorkflowToFile(name, data, {
                createOnly: true, expectedMediaOwnershipRevision: 0,
                expectedStorageEpoch: data.mediaOwnershipStorageEpoch
            });
            if (result !== true) throw new Error(result.message);
            const message = '已保存「' + name + '」，可从工作流列表打开。';
            copied(message);
            return message;
        }

        function showState() {
            const tab = active();
            const draft = drafts[0];
            if (draft) {
                notice(draft, {
                    later() { drafts.shift(); showState(); },
                    async copy() {
                        const status = await copy(draft);
                        await access.discard(draft);
                        drafts.shift();
                        showState();
                        return status;
                    }
                }, '「' + draft.name + '」有未提交的草稿。当前打开的是已保存版本，草稿可恢复为独立副本。');
            } else if (tab?.workflowId && !access.canEdit(tab.workflowId)) {
                notice(tab, {
                    async retry() {
                        await sync(true);
                        if (!access.canEdit(tab.workflowId)) return '其他页面仍在编辑或版本已变化，请稍后再试或重新打开。';
                    },
                    reload: () => win.location.reload(),
                    copy: () => copy(tab)
                }, '「' + tab.name + '」只读。其他页面正在编辑，或此页的编辑资格已过期。');
            } else {
                notice(null);
            }
        }

        access.onChange(showState);
        function sync(claim = false, renew = false) {
            // Dirty events arrive on each keystroke. Renew on a timer, not
            // every time an unchanged group of tabs queues an autosave.
            const next = JSON.stringify([active()?.workflowId, ...getTabs().map(tab => tab.workflowId)]);
            if (!claim && !renew && next === signature && !opening.size) return pending;
            signature = next;
            pending = pending.then(async () => {
                if (suspended) return true;
                await access.sync([...getTabs(), ...opening], claim);
                return true;
            }).catch(error => {
                signature = undefined;
                access.suspend();
                console.warn('无法确认网页编辑资格', error);
                return false;
            });
            return pending;
        }

        async function duringOpen(action) {
            const reservations = [];
            try {
                return await action(async tabs => {
                    for (const tab of tabs) {
                        reservations.push(tab);
                        opening.add(tab);
                    }
                    return sync(true);
                });
            } finally {
                reservations.forEach(tab => opening.delete(tab));
                await sync(false, true);
            }
        }

        win.setInterval(() => { if (!suspended && getTabs().length) void sync(false, true); }, 20000);
        win.document.addEventListener('visibilitychange', () => {
            if (win.document.hidden) void flush().catch(error => console.warn('后台保存失败', error));
            else void sync(false, true);
        });
        win.addEventListener('pagehide', () => {
            suspended = true;
            access.stop();
        });
        win.addEventListener('pageshow', async event => {
            if (!event.persisted) return;
            suspended = false;
            await access.observe();
            if (await sync(false, true)) await verify(getTabs());
        });
        void access.availableDrafts().then(items => {
            drafts = items;
            if (items.length) showState();
        }).catch(error => console.warn('无法读取可恢复草稿', error));
        return { sync, duringOpen, beforeSave: () => !suspended };
    };
}
