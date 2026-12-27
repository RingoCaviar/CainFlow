/** The image action menu shown inside the history preview modal. */
import { prependMenuIcon } from '../ui/context-menu-icons.js';
import { getSurfaceCoordinator } from '../ui/surface-coordinator.js';
import { leaveMenu, positionMenuAt } from '../ui/menu-motion.js';
export function createHistoryImageContextMenu({ documentRef = document, windowRef = window } = {}) {
    const surfaces = getSurfaceCoordinator(documentRef);
    let menu = null;
    let closeHandler = null;

    function close() {
        surfaces?.forgetPopover('history-image');
        if (closeHandler) documentRef.removeEventListener('pointerdown', closeHandler, true);
        closeHandler = null;
        leaveMenu(menu);
        menu = null;
    }

    function open(event, copy, addToAssetKit) {
        close();
        if (!documentRef.body || (typeof copy !== 'function' && typeof addToAssetKit !== 'function')) return;
        menu = documentRef.createElement('div');
        menu.className = 'context-menu history-image-context-menu';
        menu.setAttribute('role', 'menu');
        menu.setAttribute('aria-label', '历史图片操作');
        menu.style.left = `${event.clientX}px`;
        menu.style.top = `${event.clientY}px`;

        const action = documentRef.createElement('button');
        action.type = 'button';
        action.className = 'context-menu-item';
        action.textContent = '复制图片';
        prependMenuIcon(action, 'copy');
        action.setAttribute('role', 'menuitem');
        let handledByPointer = false;
        const runCopy = (copyEvent) => {
            copyEvent.preventDefault();
            copyEvent.stopPropagation();
            void copy();
            close();
        };
        action.addEventListener('pointerdown', (copyEvent) => {
            handledByPointer = true;
            runCopy(copyEvent);
        });
        action.addEventListener('click', (copyEvent) => {
            if (handledByPointer) {
                handledByPointer = false;
                copyEvent.preventDefault();
                return;
            }
            runCopy(copyEvent);
        });
        if (typeof copy === 'function') menu.appendChild(action);
        if (typeof addToAssetKit === 'function') {
            const add = documentRef.createElement('button');
            add.type = 'button'; add.className = 'context-menu-item'; add.textContent = '收入素材夹';
            prependMenuIcon(add, 'folder');
            add.setAttribute('role', 'menuitem');
            add.addEventListener('click', event => { event.stopPropagation(); close(); void addToAssetKit(); });
            menu.appendChild(add);
        }
        menu.setAttribute('data-menu-positioning', '');
        documentRef.body.appendChild(menu);
        surfaces?.openPopover('history-image', { element: menu, trigger: event.target, close });

        const rect = menu.getBoundingClientRect();
        const left = Math.max(8, Math.min(event.clientX, windowRef.innerWidth - (menu.offsetWidth || rect.width) - 8));
        const top = Math.max(8, Math.min(event.clientY, windowRef.innerHeight - (menu.offsetHeight || rect.height) - 8));
        positionMenuAt(menu, left, top, top < event.clientY - 8 ? 'above' : 'below');
        closeHandler = (pointerEvent) => {
            if (!menu?.contains(pointerEvent.target)) close();
        };
        windowRef.setTimeout(() => documentRef.addEventListener('pointerdown', closeHandler, true), 0);
    }

    return { open, close };
}
