"""One-use native picker grants. Only the local desktop ever sees paths."""

import base64
import hashlib
from contextlib import contextmanager
import re
import secrets
import threading
import time
import uuid

from backend.services.canvas_mcp_bridge import CanvasMcpError
from backend.services.file_import import file_imports, FileImportError, MAX_IMAGE_BYTES, _open_original_bytes
from backend.services.search_image_service import validate_image_bytes


TTL = 300
GUIDE = '请在 CainFlow 桌面版选择本机原图并确认工作流，或在编辑器中拖入图片。'


class DesktopImagePicker:
    def __init__(self, window, webview):
        self.window = window
        self.webview = webview
        self.lock = threading.Lock()

    def __call__(self, target):
        if not self.lock.acquire(blocking=False):
            raise CanvasMcpError(409, '请先完成当前图片选择。', 'selection_busy')
        try:
            paths = self.window.create_file_dialog(self.webview.OPEN_DIALOG, allow_multiple=False,
                                                   file_types=('Images (*.png;*.jpeg;*.jpg;*.webp;*.gif)',))
            if not paths:
                raise CanvasMcpError(409, '已取消选择本机原图。', 'selection_cancelled')
            if len(paths) != 1:
                raise CanvasMcpError(400, '请选择一张本机原图。', 'invalid_arguments')
            selected = [file_imports().inspect(path) for path in paths]
            names = '\n'.join(f'{index}. {info["name"]}' for index, (_, info) in enumerate(selected, 1))
            if not self.window.create_confirmation_dialog('授权导入本机原图',
                    f'{target}\n{names}\n\n工作流将引用原文件，文件变化会同步至节点。确认导入？'):
                raise CanvasMcpError(409, '已取消授权。', 'selection_cancelled')
            for path, info in selected:
                with _open_original_bytes(path) as stream:
                    data = stream.read(MAX_IMAGE_BYTES + 1)
                if (len(data) > MAX_IMAGE_BYTES or validate_image_bytes(data) != info['mime']
                        or info['version'].rsplit('-', 1)[-1] != hashlib.sha256(data).hexdigest()):
                    raise ValueError()
                # Gate publication on the same WebView decoder used by the editor.
                done = threading.Event()
                result = []

                def decoded(ok):
                    result.append(ok)
                    done.set()

                encoded = base64.b64encode(data).decode('ascii')
                self.window.evaluate_js(
                    f'(()=>{{const img=new Image();img.src="data:{info["mime"]};base64,{encoded}";'
                    'return img.decode().then(()=>true,()=>false)})()', callback=decoded)
                if not done.wait(20) or result != [True]:
                    raise ValueError()
            return selected
        except (ValueError, OSError) as error:
            raise CanvasMcpError(422, '原图已变化、超限或无法解码，请重新选择。', 'invalid_image') from error
        finally:
            self.lock.release()


class LocalImageSelections:
    def __init__(self):
        self.picker = None
        self._lock = threading.Lock()
        self._selections = {}

    def choose(self, workflow, revision, target):
        if not self.picker:
            raise CanvasMcpError(409, GUIDE, 'selection_required')
        selected = self.picker(target)
        token = secrets.token_hex(24)
        with self._lock:
            now = time.monotonic()
            self._selections = {k: v for k, v in self._selections.items() if v[0] > now}
            self._selections[token] = (now + TTL, workflow, revision, selected)
        return {'selectionId': token, 'expiresInSeconds': TTL, 'count': len(selected)}

    def claim(self, workflow, revision, token):
        if not isinstance(token, str) or not re.fullmatch('[a-f0-9]{48}', token):
            raise CanvasMcpError(400, GUIDE, 'invalid_arguments')
        with self._lock:
            entry = self._selections.get(token)
            if not entry or entry[0] <= time.monotonic() or entry[1:3] != (workflow, revision):
                raise CanvasMcpError(409, '选择已失效或目标不同。' + GUIDE, 'selection_invalid')
            del self._selections[token]
        return LocalImport(workflow, entry[3])


class LocalImport:
    def __init__(self, workflow, selected):
        self.workflow = workflow
        self.registry = file_imports()
        self.items = []
        self.committed = False
        try:
            for path, expected in selected:
                node = 'node_' + str(uuid.uuid4())
                info = self.registry.register(workflow, node, path)
                self.items.append({'nodeId': node, 'fileImport': info})
                if info['version'] != expected['version'] or info['kind'] != 'image':
                    raise FileImportError('原图已变化。')
        except Exception as error:
            self.rollback()
            raise CanvasMcpError(409, '原图已变化或不可用，请重新选择。', 'stale_selection') from error

    def verify(self):
        for item in self.items:
            info = item['fileImport']
            try:
                self.registry.info(self.workflow, item['nodeId'], info['id'], info['version'])
            except (FileImportError, OSError) as error:
                raise CanvasMcpError(409, '原图已变化，请重新选择。', 'stale_selection') from error

    @contextmanager
    def publish(self):
        self.verify()
        yield
        self.committed = True

    def rollback(self):
        if not self.committed:
            for item in self.items:
                self.registry.release(self.workflow, item['nodeId'], item['fileImport']['id'])
