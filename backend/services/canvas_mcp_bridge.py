import base64
import binascii
import hashlib
import hmac
import re
import sqlite3
import threading
import time
import uuid
from collections import OrderedDict
from pathlib import Path
from contextlib import ExitStack

from backend.services.canvas_mcp_worker import CanvasWorker, CanvasWorkerError
from backend.services.svg_image import SVG_MIME, validate_static_svg

MAX_CALL_BYTES = 1024 * 1024
MAX_IMAGE_CHARS = 6_000_000
MAX_RUNS = 32
MAX_ACTIVE_RUNS = 4
MAX_UNDO = 20
PROTOCOL_VERSION = 1

REVISION_SCOPE = {'workflowId', 'revision'}
RUN_SCOPE = {'workflowId', 'runId'}
RUN_TARGETS = {'nodeIds', 'targetNodeId', 'targetNodeIds', 'groupId'}
METHOD_ARGUMENTS = {
    'get_server_info': set(),
    'list_workflows': {'offset', 'limit'},
    'get_cache_usage': {'workflowId'},
    'clear_unused_assets': set(),
    'clear_temporary_files': set(),
    'clear_canvas_undo': REVISION_SCOPE,
    'read_canvas': REVISION_SCOPE | {'nodeIds', 'offset', 'connectionOffset', 'textOffset', 'assetOffset'},
    'list_models': {'taskType'},
    'get_canvas_capabilities': {'nodeTypes'},
    'get_request_result': {'operation', 'requestId'},
    'create_workflow': {'name', 'requestId'},
    'list_history': {'id', 'offset', 'limit'},
    'annotate_history': {'id', 'fileVersion', 'note'},
    'import_history': REVISION_SCOPE | {'items', 'requestId'},
    'select_local_images': REVISION_SCOPE,
    'import_local_images': REVISION_SCOPE | {'selectionId', 'requestId'},
    'list_prompts': {'query', 'offset', 'limit'},
    'list_blueprints': {'query', 'tag', 'offset', 'limit'},
    'get_blueprint': {'blueprintId'},
    'insert_blueprint': REVISION_SCOPE | {'blueprintId'},
    'list_asset_kit': {'query', 'group', 'offset', 'limit'},
    'insert_asset_kit': REVISION_SCOPE | {'assetId', 'targetNodeId'},
    'save_blueprint': REVISION_SCOPE | {'nodeIds', 'groupId', 'name', 'description', 'tags'},
    'list_snapshots': REVISION_SCOPE | {'offset', 'limit', 'snapshotId'},
    'create_snapshot': REVISION_SCOPE | {'name', 'description', 'requestId'},
    'derive_snapshot': REVISION_SCOPE | {'snapshotId', 'name', 'requestId'},
    'save_prompt': {'name', 'content'},
    'apply_prompt': REVISION_SCOPE | {'nodeId', 'promptId', 'name', 'target'},
    'edit_canvas': REVISION_SCOPE | {'plan'},
    'generate_image_batch': REVISION_SCOPE | {'prompt', 'sourceNodeIds', 'parameters', 'modelId', 'providerId', 'run', 'requestId'},
    'preview_workflow_run': REVISION_SCOPE | RUN_TARGETS,
    'run_workflow': REVISION_SCOPE | RUN_TARGETS | {'requestId'},
    'stop_workflow': REVISION_SCOPE | {'nodeIds'},
    'undo_canvas': REVISION_SCOPE,
    'redo_canvas': REVISION_SCOPE,
    'get_workflow_run': RUN_SCOPE | {'offset'},
    'get_run_image': RUN_SCOPE | {'nodeId', 'index'},
    'read_visual_review': REVISION_SCOPE | {'targets'},
    'get_visual_review_image': REVISION_SCOPE | {'target'},
    'preview_visual_refinement': REVISION_SCOPE | {'targets', 'targetIndex', 'strategy', 'refinement', 'modelId', 'providerId'},
    'apply_visual_refinement': REVISION_SCOPE | {'targets', 'targetIndex', 'strategy', 'refinement', 'modelId', 'providerId'},
}
EDITS = {'edit_canvas', 'generate_image_batch', 'import_history', 'import_local_images', 'apply_prompt', 'insert_blueprint', 'insert_asset_kit', 'apply_visual_refinement'}
REQUIRE_REVISION = EDITS | {'clear_canvas_undo', 'save_blueprint', 'create_snapshot', 'derive_snapshot', 'preview_workflow_run', 'run_workflow', 'stop_workflow', 'undo_canvas', 'redo_canvas', 'read_visual_review', 'get_visual_review_image', 'preview_visual_refinement'}
REQUIRE_REVISION.add('select_local_images')
SCOPED = REQUIRE_REVISION | {'read_canvas', 'list_snapshots', 'get_workflow_run', 'get_run_image'}
OFFSET_KEYS = {'offset', 'textOffset', 'connectionOffset', 'assetOffset', 'index'}
IMAGE_PREFIX = re.compile(r'^data:(image/(?:png|jpeg|webp|gif|svg\+xml));base64,', re.IGNORECASE)
SAFE_CODE = re.compile(r'^[a-z][a-z0-9_]{0,63}$')
IMAGE_RECOVERY_ERRORS = {
    'unknown': '生图请求送达未知，可能计费。请先核对原供应商的任务和账单。',
    'response': '已收到生图响应，结果未知，可能计费。请先核对原供应商记录。',
    'rejected': '生图请求被拒绝，请在画布核对原模型配置。',
    'notSent': '生图请求确定未发送，请检查连接后在画布重试。',
    'task': '供应商已接单，请在画布恢复原任务。',
    'acquire': '图片已生成，请核对原结果，仅恢复下载。',
    'save': '图片已生成，本地保存失败。请检查磁盘，仅恢复保存。',
    'publish': '图片已保存，发布失败。请检查历史记录和保存目录，避免重复生图。'
}


class CanvasMcpError(Exception):
    def __init__(self, status, message, code=None):
        super().__init__(message)
        self.status = status
        self.code = code


def validate_canvas_mcp_token(token):
    if not isinstance(token, str) or len(token) < 32 or any(not '!' <= char <= '~' for char in token):
        raise ValueError('CAINFLOW_MCP_TOKEN must have at least 32 visible ASCII characters')
    return token


def _short_id(value):
    return isinstance(value, str) and 0 < len(value) <= 128 and not any(ord(char) < 32 for char in value)


def _validate(method, args):
    if (not isinstance(method, str) or method not in METHOD_ARGUMENTS or not isinstance(args, dict)
            or args.keys() - METHOD_ARGUMENTS[method]):
        raise CanvasMcpError(400, '未知的画布工具或参数。', 'invalid_arguments')
    if (method in SCOPED or 'workflowId' in args) and not _short_id(args.get('workflowId')):
        raise CanvasMcpError(400, '请提供 list_workflows 返回的工作流 ID。', 'invalid_arguments')
    if (method in REQUIRE_REVISION or 'revision' in args) and not _short_id(args.get('revision')):
        raise CanvasMcpError(400, '请提供 read_canvas 返回的工作流版本。', 'invalid_arguments')
    if method in ('get_workflow_run', 'get_run_image') and not _short_id(args.get('runId')):
        raise CanvasMcpError(400, '请提供运行 ID。', 'invalid_arguments')
    if any(type(args[key]) is not int or not 0 <= args[key] <= 2**53 - 1 for key in OFFSET_KEYS & args.keys()):
        raise CanvasMcpError(400, '分页偏移量和图片序号必须是非负整数。', 'invalid_arguments')
    for key in ('nodeIds', 'sourceNodeIds', 'targetNodeIds'):
        if key in args and (not isinstance(args[key], list) or len(args[key]) > 100 or not all(_short_id(item) for item in args[key])):
            raise CanvasMcpError(400, '节点列表格式无效。', 'invalid_arguments')
    if 'groupId' in args and not _short_id(args.get('groupId')):
        raise CanvasMcpError(400, '请提供有效的节点分组 ID。', 'invalid_arguments')
    if 'targetNodeIds' in args and (not args['targetNodeIds'] or len(set(args['targetNodeIds'])) != len(args['targetNodeIds'])):
        raise CanvasMcpError(400, '请指定不同的运行终点。', 'invalid_arguments')
    if method in ('run_workflow', 'preview_workflow_run'):
        if len(RUN_TARGETS & args.keys()) > 1:
            raise CanvasMcpError(400, '只能指定一种运行范围。', 'invalid_arguments')
        if 'targetNodeId' in args and not _short_id(args['targetNodeId']):
            raise CanvasMcpError(400, '请提供有效的运行终点。', 'invalid_arguments')
        if 'nodeIds' in args and (not args['nodeIds'] or len(set(args['nodeIds'])) != len(args['nodeIds'])):
            raise CanvasMcpError(400, '请指定不同的选中节点。', 'invalid_arguments')
    if method == 'get_canvas_capabilities' and 'nodeTypes' in args:
        types = args['nodeTypes']
        if not isinstance(types, list) or not 1 <= len(types) <= 100 or not all(_short_id(t) for t in types) or len(set(types)) != len(types):
            raise CanvasMcpError(400, '节点类型列表无效。', 'invalid_arguments')
    if method == 'list_models' and args.get('taskType', 'image') not in ('image', 'video', 'chat'):
        raise CanvasMcpError(400, '模型用途无效。', 'invalid_arguments')
    if method == 'generate_image_batch':
        if not args.get('sourceNodeIds') or type(args.get('run', False)) is not bool:
            raise CanvasMcpError(400, '请明确指定批处理原图节点和是否运行。', 'invalid_arguments')


def _result_status(run):
    return {key: run[key] for key in ('workflowId', 'runId', 'status', 'revision', 'errorCode', 'error', 'historySaved', 'historySaveFailures')
            if key in run}


def _scope(saved):
    return {key: saved[key] for key in ('workflowId', 'name', 'revision', 'ownershipPending') if key in saved}


def _run_image(source, limit):
    match = IMAGE_PREFIX.match(source) if isinstance(source, str) else None
    if not match or len(source) - match.end() > limit:
        return None
    mime_type, data = match[1].lower(), source[match.end():]
    if mime_type == SVG_MIME:
        try:
            validate_static_svg(base64.b64decode(data, validate=True))
        except ValueError:
            return None
    return {'mimeType': mime_type, 'data': data}


class CanvasMcpService:
    """Authorize and operate on saved workspaces within the local CainFlow service."""

    def __init__(self, token, private_directory=None, *, instance=None):
        from backend.services.canvas_mcp_requests import RequestJournal
        from backend.services.canvas_local_images import LocalImageSelections

        self.local_images = LocalImageSelections()

        self._token = validate_canvas_mcp_token(token).encode('ascii')
        self._instance_hint = instance[:12] if instance else None
        self._requests = RequestJournal(private_directory, self._token) if private_directory else None
        self._closed = threading.Event()
        self._lock = threading.RLock()
        self._edits = threading.Lock()
        self._runs = OrderedDict()
        self._history = OrderedDict()
        self._deferred_undo_releases = {}
        self._undo_session = uuid.uuid4().hex
        self._undo_used = threading.Event()

    def is_authorized(self, authorization):
        scheme, separator, value = authorization.partition(' ')
        return separator == ' ' and scheme.lower() == 'bearer' and hmac.compare_digest(value.encode('utf-8'), self._token)

    def _require_open(self):
        if self._closed.is_set():
            raise CanvasMcpError(503, '本地 Canvas MCP 服务已关闭。', 'service_closed')

    def close(self):
        from backend.services.canvas_mcp_storage import end_workflow_undo
        from backend.services.storage_service import StorageError
        self._closed.set()
        with self._lock:
            threads = [run['thread'] for run in self._runs.values() if run['thread'].is_alive()]
            for run in self._runs.values():
                if run['status'] == 'running':
                    run['worker'].stop()
        deadline = time.monotonic() + 5
        for thread in threads:
            thread.join(timeout=max(0, deadline - time.monotonic()))
        with self._edits:
            if self._undo_used.is_set():
                try:
                    end_workflow_undo(self._undo_session)
                except (StorageError, sqlite3.Error, OSError, ValueError):
                    # Media ownership recovery can release the session on restart.
                    pass

    def call(self, method, args):
        from backend.services.storage_service import StorageError

        self._require_open()
        _validate(method, args)
        try:
            if method == 'get_request_result' or 'requestId' in args:
                if self._requests is None:
                    raise CanvasMcpError(503, '请求记录不可用，请先核对结果。', 'request_unavailable')
                if method == 'get_request_result':
                    operation = args.get('operation')
                    if not isinstance(operation, str) or operation == method or 'requestId' not in METHOD_ARGUMENTS.get(operation, set()):
                        raise CanvasMcpError(400, '请提供支持 requestId 的操作名称。', 'invalid_arguments')
                    return {'result': self._requests.call(operation, args.get('requestId'))}
                params = args.copy()
                request_id = params.pop('requestId')
                return {'result': self._requests.call(method, request_id, params, self._dispatch)}
            return {'result': self._dispatch(method, args)}
        except CanvasWorkerError as error:
            code = error.code if SAFE_CODE.fullmatch(error.code or '') else 'runtime_failed'
            status = {'runtime_unavailable': 503, 'runtime_timeout': 504, 'invalid_arguments': 400,
                      'stale_revision': 409, 'result_too_large': 413}.get(code, 422)
            raise CanvasMcpError(status, str(error), code) from error
        except StorageError as error:
            raise CanvasMcpError(503, '本地存储暂时不可用，请稍后重试。', 'storage_unavailable') from error
        except (ValueError, TypeError, binascii.Error) as error:
            raise CanvasMcpError(400, '工具参数无效，或工作流数据格式不正确。', 'invalid_arguments') from error

    def _dispatch(self, method, args):
        from backend.services import canvas_mcp_app_data as app, canvas_mcp_storage as storage

        if method == 'get_server_info':
            from backend import config
            from backend.services.canvas_mcp_worker import resolve_node
            from backend.services.version_service import get_app_version_tag

            try:
                adapter = (Path(config.STATIC_ROOT) / 'canvas_mcp.py').read_bytes()
                version = hashlib.sha256(adapter).hexdigest()[:12]
            except OSError:
                version = None
            return {'instance': self._instance_hint, 'serviceVersion': get_app_version_tag(),
                    'adapterVersion': version, 'protocolVersion': PROTOCOL_VERSION,
                    'capabilities': sorted(METHOD_ARGUMENTS), 'runtimeAvailable': resolve_node() is not None}
        if method == 'list_workflows':
            return storage.list_saved_workflows(args.get('offset', 0), args.get('limit', 20))
        if method == 'get_cache_usage':
            with self._edits:
                self._require_open()
                usage = storage.cache_usage()
                if 'workflowId' in args:
                    saved = self._read(args['workflowId'])
                    entry = self._history.get(saved['workflowId'], {})
                    undo, redo = len(entry.get('undo', [])), len(entry.get('redo', []))
                    current = entry.get('revision') == saved['revision']
                    usage.update(_scope(saved), undoRecords=undo if current else 0, redoRecords=redo if current else 0,
                                 outdatedRecords=0 if current else undo + redo)
                return usage
        if method == 'clear_unused_assets':
            return storage.clear_unused_assets(self.release_obsolete_undo)
        if method == 'clear_temporary_files':
            return storage.clear_temporary_files()
        if method == 'get_canvas_capabilities':
            return self._worker(method, args, configuration={})['result']
        if method == 'create_workflow':
            return _scope(storage.create_saved_workflow(args.get('name')))
        if method == 'list_history':
            return app.list_history(args)
        if method == 'annotate_history':
            return app.annotate_history(args)
        if method == 'list_prompts':
            return app.list_prompts(args)
        if method == 'save_prompt':
            return app.save_prompt(args)
        if method in ('list_models', 'list_blueprints', 'get_blueprint', 'list_asset_kit'):
            return self._worker(method, args)['result']
        if method in ('get_workflow_run', 'get_run_image'):
            return self._run_result(method, args)
        workflow_id = args['workflowId']
        if method == 'select_local_images':
            saved = self._read(workflow_id, args['revision'])
            storage.require_closed(saved['editorStatus'])
            selection = self.local_images.choose(workflow_id, args['revision'],
                f"画布 MCP 请求导入到「{saved['name']}」\n工作流 ID：{workflow_id}")
            self._require_open()
            return {**_scope(saved), **selection}
        if method in ('list_snapshots', 'create_snapshot', 'derive_snapshot'):
            from backend.services.workflow_snapshot_service import snapshots
            with self._edits:
                self._require_open()
                saved = self._read(workflow_id, args.get('revision'))
                result = snapshots.automation(method, workflow_id, saved['document'], args)
                if method != 'derive_snapshot':
                    result.update(workflowId=saved['workflowId'], revision=saved['revision'])
                return result
        if method == 'preview_workflow_run':
            saved = self._read(workflow_id, args['revision'])
            result = self._worker('validate_run', args, saved, configuration={})['result']
            return {**_scope(saved), **result}
        if method in ('read_canvas', 'read_visual_review', 'get_visual_review_image', 'preview_visual_refinement'):
            saved = self._read(workflow_id, args.get('revision'))
            result = self._worker(method, args, saved)['result']
            if method == 'read_canvas':
                result['editorStatus'] = saved['editorStatus']
            return result

        with self._edits:
            self._require_open()
            revision = args['revision']
            if method == 'stop_workflow':
                with self._lock:
                    active = self._active_run(workflow_id)
                    if active and revision == active['launchRevision']:
                        revision = active['revision']
            saved = self._read(workflow_id, revision)
            if method == 'stop_workflow':
                return self._stop_run(workflow_id, args.get('nodeIds'))
            self._require_idle(workflow_id)
            if method == 'save_blueprint':
                # Creating a library item does not publish a new workflow revision.
                return self._worker(method, args, saved)['result']
            if method == 'run_workflow':
                return self._start_run(saved, args)
            storage.require_closed(saved['editorStatus'])
            if method == 'clear_canvas_undo':
                return {**_scope(saved), **self._discard_history([workflow_id])}
            if method in ('undo_canvas', 'redo_canvas'):
                return self._restore(saved, method)

            if method == 'import_local_images':
                local = self.local_images.claim(workflow_id, revision, args.get('selectionId'))
                try:
                    response = self._worker(method, args, saved, local_items=local.items)
                    current = self._commit(saved, response, prepare_media=local.publish)
                    return {**response['result'], **_scope(current)}
                finally:
                    local.rollback()

            imports = storage.PendingImports()
            try:
                worker_args = {**args, 'run': False} if method == 'generate_image_batch' else args
                response = self._worker(method, worker_args, saved, imports=imports)
                result = response['result']
                result.update(_scope(self._commit(saved, response, prepare_media=imports.publish)))
                imports.staged.difference_update(response.get('publishedOwnerIds', []))
            finally:
                for owner_id in imports.staged:
                    storage.cancel_workflow_media(owner_id)
            if method == 'generate_image_batch' and args.get('run'):
                try:
                    current = self._read(workflow_id, result['revision'])
                    result['run'] = self._start_run(current, {
                        'workflowId': workflow_id, 'revision': current['revision'], 'nodeIds': result['nodeIds'],
                        'imageBatch': True
                    })
                except (CanvasMcpError, CanvasWorkerError) as error:
                    result.update(runError=str(error), runErrorCode=error.code)
            return result

    def _read(self, workflow_id, revision=None):
        from backend.services.canvas_mcp_storage import read_saved_workflow
        saved = read_saved_workflow(workflow_id)
        if revision is not None and saved['revision'] != revision:
            raise CanvasMcpError(409, '已保存的工作流版本已变化，请重新调用 read_canvas。', 'stale_revision')
        return saved

    def _active_run(self, workflow_id):
        return next((run for run in self._runs.values() if run['workflowId'] == workflow_id
                     and run['status'] == 'running'), None)

    def _require_idle(self, workflow_id):
        with self._lock:
            if self._active_run(workflow_id):
                raise CanvasMcpError(409, '此工作流已有运行，请在运行结束后再修改或启动。', 'workflow_running')

    def _worker(self, method, args, saved=None, *, staged=None, worker=None, commit_generation=None, configuration=None,
                execution_ids=None, imports=None, local_items=None):
        from backend.services import canvas_mcp_app_data as app, canvas_mcp_storage as storage

        if configuration is None:
            configuration = app.get_runtime_configuration()
        command = {'method': method, 'args': args, **configuration}
        scope = set()
        media_keys = set()
        if saved:
            workflow_id = saved['document']['workflowId']
            with self._lock:
                active = self._active_run(workflow_id)
                running = list(active['nodeIds']) if active else []
            selected = args.get('nodeIds') if method == 'read_canvas' else None
            if method == 'execute':
                scope = app.input_scope(saved['document'], execution_ids or [])
                for node in saved['document']['nodes']:
                    if node['id'] not in scope:
                        continue
                    media_keys.update(storage._saved_media_keys(node))
                    for field in ('imageAssetKey', 'imageImportAssetKey'):
                        key = node.get(field) or (node.get('data') or {}).get(field)
                        if isinstance(key, str) and key.startswith('media:'):
                            media_keys.add(key)
            command.update(document=app.worker_document(saved['document'], node_ids=selected),
                           revision=saved['revision'], runningIds=running)

        def stage_media(parameters):
            self._require_open()
            if saved and imports is not None and method in ('import_history', 'apply_visual_refinement'):
                return imports.plan(workflow_id, parameters['nodeId'], parameters['dataUrl'])
            if staged is None or not saved or method != 'execute':
                raise ValueError('No media write context')
            owner = storage.stage_workflow_media(workflow_id, parameters['nodeId'], [parameters['dataUrl']])
            staged.append(owner['ownerId'])
            return owner

        def load_media(parameters):
            if not saved or method == 'execute' and parameters['assetKey'] not in media_keys:
                raise ValueError('No media read context')
            return storage.load_workflow_media(parameters['assetKey'])

        def load_file_text(parameters):
            from backend.services.file_import import FileImportError, file_imports

            if not saved or method != 'execute' or parameters['nodeId'] not in scope:
                raise ValueError('No file input context')
            try:
                return file_imports().read_value(workflow_id, parameters['nodeId'], parameters['referenceId'],
                                                 parameters.get('kind', 'text'), parameters.get('version'))
            except FileImportError as error:
                raise CanvasWorkerError(str(error), 'input') from error

        callbacks = {
            'hasMedia': lambda parameters: storage.workflow_media_exists(parameters['assetKey']),
            'loadFileText': load_file_text,
            'stageMedia': stage_media, 'listHistory': app.list_history,
            'getPrompt': app.get_prompt,
        }
        if method in ('execute', 'get_visual_review_image', 'preview_visual_refinement', 'apply_visual_refinement'):
            callbacks['loadMedia'] = load_media
            callbacks['historyMedia'] = app.history_media
        elif method == 'import_history':
            callbacks['historyMedia'] = app.history_media
        elif method == 'import_local_images':
            callbacks['selectedImages'] = lambda _: local_items
        if method in ('list_blueprints', 'get_blueprint', 'save_blueprint', 'insert_blueprint'):
            from backend.services import subflow_blueprint_service as blueprints
            if method == 'save_blueprint':
                callbacks['createBlueprint'] = blueprints.create_blueprint
            elif method == 'list_blueprints':
                callbacks['listBlueprints'] = lambda params: blueprints.list_blueprints(**params, public_ids=True)
            else:
                callbacks['getBlueprint'] = lambda params: blueprints.get_blueprint(params['blueprintId'], public_ids=True)
        if method in ('list_asset_kit', 'insert_asset_kit'):
            from backend.services.asset_kit_service import asset_kit
            kit = asset_kit()
            callbacks['listAssetKit'] = lambda params: kit.list(params.get('query', ''), params.get('group'))
            if method == 'insert_asset_kit':
                def prepare_asset_kit(params):
                    if not saved or params.get('workflowId') != saved['document']['workflowId']:
                        raise ValueError('工作流已变化。')
                    return kit.prepare(params['id'], params['workflowId'], params['nodeId'])
                callbacks['prepareAssetKit'] = prepare_asset_kit
        if commit_generation is not None:
            callbacks['commitGeneration'] = commit_generation
        if saved and method == 'execute':
            from backend.routes.model_routes import ModelChannel
            from backend.services.model_credentials import GatewayError

            def provider_scope(config, provider_id):
                return ([row for row in config['providers'] if row.get('id') == provider_id],
                        [row for row in config['models'] if row.get('providerId') == provider_id
                         or provider_id in (row.get('providerIds') or [])])

            def bridge(frame):
                if frame.get('action') == 'open':
                    self._require_open()
                    provider_id = frame['data'].get('providerId')
                    if provider_scope(configuration, provider_id) != provider_scope(app.get_runtime_configuration(), provider_id):
                        return {'error': GatewayError('revoked').facts}
                return channel(frame)

            channel = ModelChannel({p.get('id') for p in configuration.get('providers', []) if isinstance(p, dict)})
            callbacks['loadNodeMedia'] = app.read_node_media(saved['document'], scope)
            callbacks['modelBridge'] = bridge
            callbacks['requestProvider'] = lambda parameters: app.request_provider(parameters, configuration['providers'])
            try:
                response = (worker or CanvasWorker()).execute(command, callbacks)
            finally:
                channel.close()
        else:
            response = (worker or CanvasWorker()).execute(command, callbacks)
        return app.merge_worker_document(saved['document'], response) if saved else response

    def _commit(self, saved, response, *, record_history=True, restore_intent=None, prepare_media=None, run_output=False):
        from backend.services.canvas_mcp_storage import save_saved_workflow
        workflow_id = saved['document']['workflowId']
        self._require_open()
        snapshot = self._protect_undo(saved) if record_history else None
        try:
            current = save_saved_workflow(workflow_id, saved['revision'], response['document'],
                                          owner_lists=response.get('ownerLists'), restore_intent=restore_intent,
                                          prepare_media=prepare_media, run_output=run_output)
        except Exception:
            if snapshot:
                self._release_undo([snapshot])
            raise
        if record_history:
            entry = self._history_for(saved)
            entry['undo'].append(snapshot)
            self._release_undo(entry['undo'][:-MAX_UNDO] + entry['redo'])
            entry['undo'] = entry['undo'][-MAX_UNDO:]
            entry['redo'] = []
            entry['revision'] = current['revision']
        return current

    def _protect_undo(self, saved):
        from backend.services.canvas_mcp_storage import protect_workflow_undo
        record_id = uuid.uuid4().hex
        self._undo_used.set()
        protect_workflow_undo(self._undo_session, record_id, saved['document'])
        return {'recordId': record_id, 'document': saved['document']}

    def _release_undo(self, snapshots, *, required=False, retry_workflows=(), retry_all=False):
        from backend.services.canvas_mcp_storage import release_workflow_undo_records
        from backend.services.storage_service import StorageError

        records = {snapshot['recordId']: snapshot['document']['workflowId'] for snapshot in snapshots}
        records.update({record: workflow for record, workflow in self._deferred_undo_releases.items()
                        if retry_all or workflow in retry_workflows})
        if not records and not retry_workflows:
            return {'assetsDeleted': 0, 'filesPending': 0}
        try:
            result = release_workflow_undo_records(self._undo_session, list(records), retry_workflows=retry_workflows)
        except (StorageError, sqlite3.Error, OSError, ValueError) as error:
            if required:
                raise StorageError('撤销记录未能清理，请重试。') from error
            # The graph is already saved. Retry these retired IDs during the next explicit cleanup.
            self._deferred_undo_releases.update(records)
            return
        for record in records:
            self._deferred_undo_releases.pop(record, None)
        return {key: result[key] for key in ('assetsDeleted', 'filesPending')}

    def release_obsolete_undo(self):
        from backend.services.canvas_mcp_storage import workflows_at_revisions

        with self._edits:
            revisions = {key: entry['revision'] for key, entry in self._history.items()
                         if entry['undo'] or entry['redo']}
            if self._closed.is_set() or not (revisions or self._deferred_undo_releases):
                return 0
            obsolete = revisions.keys() - workflows_at_revisions(revisions) if revisions else set()
            return self._discard_history(obsolete, retry_all=True)['assetsDeleted']

    def _discard_history(self, workflow_ids, *, retry_all=False):
        # Keep the stacks usable if their storage transaction fails, so clearing can be retried.
        records = []
        for key in workflow_ids:
            entry = self._history.get(key)
            if entry:
                records.extend(entry['undo'] + entry['redo'])
        released = self._release_undo(records, required=True, retry_workflows=workflow_ids, retry_all=retry_all)
        for key in workflow_ids:
            self._history.pop(key, None)
        return {'recordsCleared': len(records), **released}

    def _history_for(self, saved):
        key = saved['document']['workflowId']
        previous = self._history.pop(key, None)
        if previous and previous['revision'] != saved['revision']:
            self._release_undo(previous['undo'] + previous['redo'])
            previous = None
        entry = previous or {'revision': saved['revision'], 'undo': [], 'redo': []}
        self._history[key] = entry
        while len(self._history) > 16:
            _, evicted = self._history.popitem(last=False)
            self._release_undo(evicted['undo'] + evicted['redo'])
        return entry

    def _restore(self, saved, method):
        source = 'undo' if method == 'undo_canvas' else 'redo'
        destination = 'redo' if source == 'undo' else 'undo'
        entry = self._history_for(saved)
        if not entry[source]:
            return {**_scope(saved), 'changed': False}
        snapshot = entry[source][-1]
        response = self._worker('owner_lists', {}, {**saved, 'document': snapshot['document']})
        current_snapshot = self._protect_undo(saved)
        try:
            current = self._commit(saved, response, record_history=False, restore_intent=source)
        except Exception:
            self._release_undo([current_snapshot])
            raise
        entry[source].pop()
        entry[destination].append(current_snapshot)
        entry['revision'] = current['revision']
        if not current.get('ownershipPending'):
            self._release_undo([snapshot])
        return {**_scope(current), 'changed': True}

    def _start_run(self, saved, args):
        from backend.services.canvas_mcp_app_data import get_runtime_configuration
        from backend.services.canvas_mcp_storage import require_runnable, reserve_run

        workflow_id = saved['document']['workflowId']
        batch = args.get('imageBatch', False)
        require_runnable(saved['editorStatus'], batch=batch)
        input_args = {key: args[key] for key in ('nodeIds', 'targetNodeId', 'targetNodeIds', 'groupId') if key in args}
        validation = self._worker('validate_run', {**input_args, 'imageBatch': args.get('imageBatch', False)},
                                  saved, configuration={})
        unsupported = validation['result']['unsupportedNodeIds']
        if unsupported:
            raise CanvasMcpError(400, f'当前运行范围含不支持后台执行的节点：{"、".join(unsupported[:10])}。', 'unsupported_node')
        configuration = get_runtime_configuration()
        worker = CanvasWorker()
        run_id = uuid.uuid4().hex
        node_ids = validation['result']['nodeIds']
        with self._lock, ExitStack() as reservation:
            self._require_open()
            if sum(run['status'] == 'running' for run in self._runs.values()) >= MAX_ACTIVE_RUNS:
                raise CanvasMcpError(429, '后台运行数量已达上限。', 'run_busy')
            reserve_run(saved, reservation, batch=batch)
            if len(self._runs) >= MAX_RUNS:
                old_id = next(key for key, run in self._runs.items() if run['status'] != 'running')
                del self._runs[old_id]
            run = {'workflowId': workflow_id, 'runId': run_id, 'status': 'running', 'revision': saved['revision'],
                   'worker': worker, 'launchRevision': saved['revision'], 'nodeIds': node_ids, 'nodeResults': [], 'images': {}}
            run['thread'] = threading.Thread(target=self._execute_run, args=(run, saved, args, configuration), daemon=True)
            self._runs[run_id] = run
            started = _result_status(run)
            try:
                run['thread'].start()
            except RuntimeError as error:
                del self._runs[run_id]
                raise CanvasMcpError(503, '无法启动后台运行。', 'run_busy') from error
            # The worker publishes its terminal status under this same lock.
            run['reservation'] = reservation.pop_all()
        return started

    def _execute_run(self, run, saved, args, configuration=None):
        from backend.services import workflow_service
        from backend.services.canvas_mcp_app_data import prepare_generated_history, worker_node, storage_service
        from backend.services.canvas_mcp_storage import cancel_workflow_media

        staged = []
        current = saved
        history_saved = 0
        history_failures = 0
        committed_results = []

        def commit(response, prepare_media=None):
            nonlocal current
            with self._edits:
                previous = current['revision']
                current = self._commit(current, response, record_history=False, prepare_media=prepare_media, run_output=True)
                entry = self._history.get(run['workflowId'])
                if entry and entry['revision'] == previous:
                    entry['revision'] = current['revision']
                with self._lock:
                    run['revision'] = current['revision']

        def commit_generation(parameters):
            nonlocal history_saved, history_failures
            node, result = parameters['node'], parameters['result']
            published = set(parameters['ownerIds'])
            nodes = list(current['document']['nodes'])
            index = next((i for i, item in enumerate(nodes) if item['id'] == node['id']), None)
            if (index is None or result['nodeId'] != node['id'] or nodes[index]['type'] != node['type']
                    or node['type'] not in ('ImageGenerate', 'VideoGenerate') or not published.issubset(staged)):
                raise CanvasMcpError(400, '生成结果与当前节点不匹配。', 'invalid_arguments')
            if result.get('taskCheckpoint') is True:
                if published or result.get('mediaAssetKeys') or result.get('succeeded'):
                    raise CanvasMcpError(400, '任务检查点不能提交生成结果。', 'invalid_arguments')
                # Keep the original output until delivery. Only persist the newly assigned remote identity.
                field = 'videoId' if node['type'] == 'VideoGenerate' else 'imageTaskId'
                task = node.get('mediaTaskBinding') or {}
                if not node.get(field) or task.get('remoteTaskId') != node[field]:
                    raise CanvasMcpError(400, '任务标识与生成节点不匹配。', 'invalid_arguments')
                nodes[index] = {**nodes[index], field: node[field], 'mediaTaskBinding': task}
                commit({'document': {**current['document'], 'nodes': nodes}})
                return
            nodes[index] = worker_node(node, nodes[index])
            document = {**current['document'], 'nodes': nodes}
            try:
                commit({'document': document}, lambda: prepare_generated_history(document, [result], published))
            except CanvasMcpError as error:
                if error.code == 'history_save_failed':
                    history_failures += error.failed_count
                raise
            staged[:] = [owner for owner in staged if owner not in published]
            history_saved += len(result['mediaAssetKeys'])
            image_count = len(result['mediaAssetKeys']) if node['type'] == 'ImageGenerate' else 0
            committed_results.append({**result, 'images': [None] * image_count})

        terminal = {'status': 'failed', 'errorCode': 'run_failed'}
        try:
            response = self._worker('execute', args, saved, staged=staged, worker=run['worker'],
                                    commit_generation=commit_generation, configuration=configuration, execution_ids=run.get('nodeIds'))
            result = response['result']
            document = response.get('document')
            if document:
                # The worker started at the launch revision. Carry forward the markers
                # written by this run before comparing its remaining node changes.
                for key in ('mediaOwnershipRevision', workflow_service.MCP_WRITE_REVISION):
                    if key in current['document']:
                        document[key] = current['document'][key]
                if document != current['document']:
                    commit(response)
                    published = set(response.get('publishedOwnerIds', []))
                    staged[:] = [owner for owner in staged if owner not in published]
            rows, images = self._project_results(result.get('nodeResults', []), include_images=True)
            deliveries = [row['modelDelivery'] for row in result.get('nodeResults', [])
                          if row.get('succeeded') is True and row.get('modelDelivery')]
            if configuration and deliveries:
                from backend.services.storage_service import StorageError
                try:
                    storage_service.record_model_deliveries(configuration, deliveries)
                except (StorageError, OSError, sqlite3.Error, ValueError):
                    # Already delivered. A settings write failure must not invite a second paid submission.
                    pass
            terminal = dict(status=result.get('outcome', 'completed'), nodeResults=rows, images=images,
                            historySaved=history_saved, historySaveFailures=history_failures)
            if history_failures:
                terminal.update(errorCode='history_save_failed', error='生成结果无法写入保存目录，请检查目录权限和剩余空间。')
        except Exception as error:
            code = getattr(error, 'code', None)
            message = str(error) if isinstance(error, CanvasMcpError) else '后台工作流运行失败，请检查模型配置与节点输入。'
            if code == 'stale_revision':
                message = '已保存的工作流版本已变化，请重新读取画布。'
            rows, _ = self._project_results(committed_results, include_images=False)
            terminal = dict(status='failed', errorCode=code if code and SAFE_CODE.fullmatch(code) else 'run_failed',
                            error=message, nodeResults=rows, historySaved=history_saved, historySaveFailures=history_failures)
        finally:
            try:
                for owner_id in staged:
                    cancel_workflow_media(owner_id)
            finally:
                with self._lock:
                    reservation = run.pop('reservation', None)
                    if reservation:
                        reservation.close()
                    run.update(terminal)

    def _stop_run(self, workflow_id, node_ids):
        with self._lock:
            run = self._active_run(workflow_id)
            if not run:
                return {'stopped': 0}
            if node_ids is not None and (not node_ids or len(set(node_ids)) != len(node_ids)
                                         or set(node_ids) - set(run['nodeIds'])):
                raise CanvasMcpError(400, '请提供此运行中的节点 ID。', 'invalid_arguments')
            accepted = run['worker'].stop(node_ids)
            return {'stopped': len(node_ids if node_ids is not None else run['nodeIds']) if accepted else 0}

    @staticmethod
    def _project_results(results, *, include_images):
        rows, images = [], {}
        retained_image_chars = 0
        for result in results:
            node_id = result['nodeId']
            node_images = result.get('images') or []
            row = {'nodeId': node_id, 'succeeded': result['succeeded'] is True, 'imageCount': len(node_images),
                   'mediaAssetKeys': [key for key in result.get('mediaAssetKeys', []) if key.startswith('media:')]}
            if result.get('executionMode') in ('freeze', 'bypass'):
                row['executionMode'] = result['executionMode']
            if isinstance(result.get('modelUsage'), list) and result['modelUsage']:
                keys = ('inputTokens', 'outputTokens', 'totalTokens', 'reasoningTokens', 'cacheReadTokens', 'cacheWriteTokens')
                row['modelUsage'] = [{k: item[k] for k in keys if type(item.get(k)) is int and 0 <= item[k] < 2**53}
                                     for item in result['modelUsage'] if isinstance(item, dict)]
            if result['succeeded']:
                texts = [value[:4000] for value in result.get('texts', [])[:5] if isinstance(value, str)]
                if texts:
                    row['texts'] = texts
            else:
                category = result.get('failureCategory')
                row['errorCode'] = 'node_' + category if category and SAFE_CODE.fullmatch(category) else 'node_execution_failed'
                row['error'] = ('此节点类型尚不能在后台执行。' if category == 'unsupported_node'
                                else '节点执行失败，请检查输入和模型设置。')
                # Only the bounded receipt stage crosses this boundary. Earlier
                # failures in a saved document may contain arbitrary text.
                stage = result.get('imageRecoveryStage')
                guidance = IMAGE_RECOVERY_ERRORS.get(stage) if isinstance(stage, str) else None
                if guidance:
                    prefix = '已阻止重复提交。' if category == 'image_recovery_required' else ''
                    row['error'] = prefix + guidance
                elif category == 'history_save_failed':
                    row['error'] = '生成结果无法写入保存目录，请检查目录权限和剩余空间。'
                elif category == 'frozen_output_missing':
                    row['error'] = '已锁定的结果缺失，请检查本地文件或解除锁定后重新运行。'
                elif category == 'submission_unknown':
                    row['error'] = '任务提交结果未知，远程可能已开始计费。请先在原供应商处核实，避免重复提交。'
                elif result.get('archiveDependency'):
                    row['error'] = '上游生成结果归档失败，此节点未执行。'
                if category == 'commerce_reference':
                    row['error'] = f"请检查电商套图节点 {str(result.get('commerceSourceId', ''))[:128]} 的商品参考图，确认后重新运行。"
            for index, source in enumerate(node_images if include_images else ()):
                image = _run_image(source, min(MAX_IMAGE_CHARS, 12_000_000 - retained_image_chars))
                if image:
                    images[(node_id, index)] = image
                    retained_image_chars += len(image['data'])
            rows.append(row)
        return rows, images

    def _run_result(self, method, args):
        offset = args.get('offset', 0)
        with self._lock:
            run = self._runs.get(args['runId'])
            if not run or run['workflowId'] != args['workflowId']:
                raise CanvasMcpError(404, '找不到此工作流的运行记录。', 'run_not_found')
            if method == 'get_run_image':
                return self._get_run_image(run, args)
            rows = run['nodeResults']
            page = rows[offset:offset + 5]
            end = offset + len(page)
            return {**_result_status(run), 'nodeResults': page, 'total': len(rows), 'offset': offset,
                    'nextOffset': end if end < len(rows) else None}

    @staticmethod
    def _get_run_image(run, args):
        from backend.services.canvas_mcp_storage import load_workflow_media
        node_id, index = args.get('nodeId'), args.get('index', 0)
        image = run['images'].get((node_id, index))
        if image:
            return image
        node = next((row for row in run['nodeResults'] if row['nodeId'] == node_id), {})
        keys = node.get('mediaAssetKeys', [])
        if index < len(keys):
            try:
                original = load_workflow_media(keys[index])
            except CanvasMcpError:
                original = ''
            image = _run_image(original, MAX_IMAGE_CHARS)
            if image:
                return image
        raise CanvasMcpError(404, '本次运行没有保留这张图片，或素材超过读取大小限制。', 'image_unavailable')
