import { getSurfaceCoordinator } from '../ui/surface-coordinator.js';

let menuSequence = 0;

export function createUserMessageActions({ documentRef, text, onResend, disabled, onNativeClipboardWrite, resendTargets = [] }) {
    const actions = documentRef.createElement('div');
    actions.className = 'prompt-agent-message-actions';

    const trigger = documentRef.createElement('button');
    trigger.type = 'button';
    trigger.className = 'prompt-agent-message-actions-trigger';
    trigger.setAttribute('aria-label', '消息操作');
    trigger.setAttribute('aria-expanded', 'false');
    trigger.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/></svg>';

    const menu = documentRef.createElement('div');
    menu.id = `agent-message-actions-${++menuSequence}`;
    menu.className = 'prompt-agent-message-actions-menu';
    menu.hidden = true;
    menu.setAttribute('role', 'group');
    menu.setAttribute('aria-label', '消息操作');
    if (menu.showPopover) menu.setAttribute('popover', 'manual');
    trigger.setAttribute('aria-controls', menu.id);
    actions.appendChild(trigger);
    actions.appendChild(menu);

    const view = documentRef.defaultView;
    const surfaces = getSurfaceCoordinator(documentRef);
    const position = () => {
        const anchor = trigger.getBoundingClientRect();
        const transcript = trigger.closest('#prompt-agent-messages')?.getBoundingClientRect();
        if (transcript && (anchor.bottom <= transcript.top || anchor.top >= transcript.bottom)) {
            dismiss();
            return;
        }
        const width = menu.offsetWidth, height = menu.offsetHeight;
        const bubble = trigger.closest('.prompt-agent-message-user').getBoundingClientRect();
        const edge = 8, gap = 4;
        const left = anchor.left - gap - width;
        const right = bubble.right + gap;
        const below = bubble.bottom + gap, above = bubble.top - height - gap;
        let x = bubble.left, y = anchor.top;
        if (left >= edge) x = left;
        else if (right + width <= view.innerWidth - edge) x = right;
        else y = below + height <= view.innerHeight - edge || above < edge && view.innerHeight - bubble.bottom >= bubble.top ? below : above;
        menu.dataset.placement = x === left ? 'left' : x === right ? 'right' : y === above ? 'above' : 'below';
        menu.style.left = `${Math.max(edge, Math.min(x, view.innerWidth - width - edge))}px`;
        menu.style.top = `${Math.max(edge, Math.min(y, view.innerHeight - height - edge))}px`;
    };
    const dismiss = () => {
        if (menu.hidden) return;
        menu.hidePopover?.();
        menu.hidden = true;
        trigger.setAttribute('aria-expanded', 'false');
        documentRef.removeEventListener('scroll', position, true);
        view.removeEventListener('resize', position);
        surfaces?.forgetPopover(menu.id);
    };
    trigger.addEventListener('click', () => {
        if (!menu.hidden) { dismiss(); return; }
        const firstAction = menu.firstElementChild;
        delete firstAction.dataset.copyState;
        firstAction.textContent = firstAction.title = '复制文本';
        menu.hidden = false;
        menu.showPopover?.();
        position();
        if (menu.hidden) return;
        surfaces?.openPopover(menu.id, { element: menu, trigger, close: dismiss });
        if (menu.hidden) return;
        trigger.setAttribute('aria-expanded', 'true');
        documentRef.addEventListener('scroll', position, true);
        view.addEventListener('resize', position);
        firstAction.focus({ preventScroll: true });
    });
    actions.addEventListener('focusout', event => {
        if (event.relatedTarget && !actions.contains(event.relatedTarget)) dismiss();
    });

    let resendButton;
    for (const [action, label] of [['copy', '复制文本'], ['resend', '重新发送']]) {
        const button = documentRef.createElement('button');
        button.type = 'button';
        button.className = 'prompt-agent-message-action';
        button.dataset.messageAction = action;
        button.textContent = label;
        button.title = label;
        if (action === 'resend') {
            resendButton = button;
            button.disabled = disabled;
            button.addEventListener('click', () => {
                if (!menu.hidden) trigger.focus({ preventScroll: true });
                dismiss();
                onResend();
            });
        } else {
            button.addEventListener('click', async () => {
                try {
                    await documentRef.defaultView.navigator.clipboard.writeText(text);
                    onNativeClipboardWrite();
                    button.title = '已复制';
                    button.dataset.copyState = 'success';
                } catch {
                    button.title = '复制失败，请重试';
                    button.dataset.copyState = 'error';
                }
                button.textContent = button.title;
            });
        }
        menu.appendChild(button);
    }
    if (resendTargets.length) {
        const target = documentRef.createElement('div');
        target.className = 'prompt-agent-message-action-target';
        const names = resendTargets.slice(0, 2).map(item => item.name).join('、');
        target.textContent = `原目标 ${names}${resendTargets.length > 2 ? ` 等 ${resendTargets.length} 个节点` : ''}`;
        target.title = resendTargets.map(item => item.name).join('、');
        resendButton.setAttribute('aria-label', `重新发送，${target.textContent}`);
        menu.appendChild(target);
    }
    return actions;
}
