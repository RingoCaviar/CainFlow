import errno
import hashlib
import os
import shutil
import json
import tempfile
import threading
from contextlib import contextmanager

from backend import config
from backend.services.security_service import get_safe_folder_path, get_safe_path


_workflow_write_lock = threading.RLock()
MCP_WRITE_REVISION = 'canvasMcpWriteRevision'


class WorkflowIdentityConflict(RuntimeError):
    pass


@contextmanager
def lock_file(lock_path, *, blocking=True):
    os.makedirs(os.path.dirname(os.path.abspath(lock_path)), exist_ok=True)
    with open(lock_path, 'a+b') as lock_file:
        lock_file.seek(0, os.SEEK_END)
        if lock_file.tell() == 0:
            lock_file.write(b'0')
            lock_file.flush()
        lock_file.seek(0)
        try:
            if os.name == 'nt':
                import msvcrt
                msvcrt.locking(lock_file.fileno(), msvcrt.LK_LOCK if blocking else msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(lock_file.fileno(), fcntl.LOCK_EX | (0 if blocking else fcntl.LOCK_NB))
        except OSError as error:
            if not blocking and error.errno in (errno.EACCES, errno.EAGAIN, errno.EDEADLK):
                raise WorkflowIdentityConflict('工作流正在后台运行，请等待结束或停止后再操作。') from error
            raise
        try:
            yield
        finally:
            lock_file.seek(0)
            if os.name == 'nt':
                msvcrt.locking(lock_file.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                fcntl.flock(lock_file.fileno(), fcntl.LOCK_UN)


@contextmanager
def lock_workflow_files(workflows_dir=None):
    path = os.path.join(workflows_dir or config.WORKFLOWS_DIR, '.cainflow-workflow-write.lock')
    with _workflow_write_lock, lock_file(path):
        yield


def _run_lock_path(workflow_id, workflows_dir=None):
    key = hashlib.sha256(workflow_id.encode('utf-8')).hexdigest()
    return os.path.join(workflows_dir or config.WORKFLOWS_DIR, '.cainflow-run-' + key + '.lock')


def reserve_run_locked(workflow_id):
    # Acquire under lock_workflow_files. Keep only this non-blocking, per-ID
    # lock during execution. A process exit releases it even after a crash.
    return lock_file(_run_lock_path(workflow_id), blocking=False)


def require_idle_locked(workflow_id, workflows_dir=None):
    if not isinstance(workflow_id, str) or not workflow_id:
        return
    path = _run_lock_path(workflow_id, workflows_dir)
    if os.path.exists(path):
        with lock_file(path, blocking=False):
            pass


def list_workflows(workflows_dir, *, onerror=None):
    os.makedirs(workflows_dir, exist_ok=True)
    workflows = []
    folders = []
    for root, dirnames, filenames in os.walk(workflows_dir, onerror=onerror):
        dirnames.sort()
        filenames.sort()
        rel_root = os.path.relpath(root, workflows_dir)
        if rel_root != '.':
            folders.append(rel_root.replace(os.sep, '/'))
        for filename in filenames:
            if not filename.endswith('.json'):
                continue
            rel_path = os.path.join(rel_root, filename[:-5]) if rel_root != '.' else filename[:-5]
            workflows.append(rel_path.replace(os.sep, '/'))
    return {'workflows': sorted(workflows), 'folders': sorted(folders)}


def read_saved_workflows(workflows_dir):
    """Read every saved canvas, including closed canvases and nested folders."""
    def raise_walk_error(error):
        raise error

    for name in list_workflows(workflows_dir, onerror=raise_walk_error)['workflows']:
        with open(os.path.join(workflows_dir, name + '.json'), 'rb') as source:
            yield _workflow_document(source.read())


def _workflow_name_from_file(filepath):
    rel_path = os.path.relpath(filepath, config.WORKFLOWS_DIR)
    if not rel_path.endswith('.json'):
        return ''
    return rel_path[:-5].replace(os.sep, '/')


def _workflow_base_name(name):
    return str(name or '').split('/')[-1]


def _workflow_base_exists(base_name, exclude_names=None):
    exclude_names = set(exclude_names or [])
    workflows = list_workflows(config.WORKFLOWS_DIR).get('workflows', [])
    return any(
        workflow_name not in exclude_names
        and _workflow_base_name(workflow_name) == base_name
        for workflow_name in workflows
    )


def _collect_workflow_files_under(folderpath):
    workflows = []
    for root, _, filenames in os.walk(folderpath):
        for filename in sorted(filenames):
            if not filename.endswith('.json'):
                continue
            workflows.append(os.path.join(root, filename))
    return sorted(workflows, key=lambda filepath: _workflow_name_from_file(filepath))


def _get_unique_root_workflow_name(base_name, reserved_names=None, exclude_names=None):
    reserved_names = reserved_names or set()
    exclude_names = set(exclude_names or [])
    candidate = base_name
    index = 1
    while candidate in reserved_names or _workflow_base_exists(candidate, exclude_names=exclude_names):
        candidate = f'{base_name} {index}'
        index += 1
    return candidate


def load_workflow(name):
    filepath = get_safe_path(name)
    if not filepath or not os.path.exists(filepath):
        return None
    with open(filepath, 'rb') as file:
        return file.read()


def _workflow_document(body):
    try:
        document = json.loads(body.decode('utf-8-sig'))
        if isinstance(document, dict):
            return document
    except (UnicodeDecodeError, json.JSONDecodeError):
        pass
    raise ValueError('Invalid workflow payload')


def _media_ownership_revision(document):
    try:
        return int(document.get('mediaOwnershipRevision') or 0)
    except (TypeError, ValueError, OverflowError) as error:
        raise ValueError('Invalid workflow revision') from error


def _atomic_write_workflow(filepath, body):
    os.makedirs(os.path.dirname(filepath), exist_ok=True)
    descriptor, temporary_path = tempfile.mkstemp(prefix='.cainflow-workflow-', suffix='.tmp', dir=os.path.dirname(filepath))
    try:
        with os.fdopen(descriptor, 'wb') as file:
            file.write(body)
            file.flush()
            os.fsync(file.fileno())
        os.replace(temporary_path, filepath)
    finally:
        if os.path.exists(temporary_path):
            os.remove(temporary_path)


def save_workflow(name, body, expected_media_ownership_revision=None, *, create_only=False, strict_revision=False):
    filepath = get_safe_path(name)
    if not filepath:
        raise ValueError('Invalid workflow name')
    document = _workflow_document(body)
    next_revision = _media_ownership_revision(document)
    identity = document.get('workflowId')
    if strict_revision and (not isinstance(identity, str) or not identity or expected_media_ownership_revision is None):
        raise ValueError('Workflow identity and revision are required')
    expected = None if expected_media_ownership_revision is None else int(expected_media_ownership_revision)
    with lock_workflow_files():
        if create_only and os.path.lexists(filepath):
            raise FileExistsError('Workflow name already exists')
        require_idle_locked(identity)
        if _workflow_base_exists(_workflow_base_name(name), exclude_names={name}):
            raise FileExistsError('Workflow name already exists')
        current_revision = 0
        mcp_revision = None
        if os.path.exists(filepath):
            with open(filepath, 'rb') as file:
                previous = _workflow_document(file.read())
            if previous.get('workflowId') != identity:
                require_idle_locked(previous.get('workflowId'))
            current_revision = _media_ownership_revision(previous)
            if strict_revision and previous.get('workflowId') != identity:
                raise RuntimeError('Workflow identity conflict')
            mcp_revision = previous.get(MCP_WRITE_REVISION)
            if type(mcp_revision) is int and 0 < mcp_revision <= current_revision:
                if expected is None or expected < mcp_revision:
                    # The editor retries ordinary revision conflicts with its existing document.
                    # An MCP edit requires an explicit reload before that document can replace it.
                    raise RuntimeError('Workflow was changed by Canvas MCP; reload the saved workflow before saving')
            else:
                mcp_revision = None
        if expected is not None and (current_revision != expected or next_revision != expected + 1):
            raise RuntimeError('Workflow media ownership revision conflict')
        submitted_marker = document.pop(MCP_WRITE_REVISION, None)
        if type(submitted_marker) is not type(mcp_revision) or submitted_marker != mcp_revision:
            if mcp_revision is not None:
                document[MCP_WRITE_REVISION] = mcp_revision
            body = json.dumps(document, ensure_ascii=False).encode('utf-8')
        _atomic_write_workflow(filepath, body)
    return next_revision


def rename_workflow(old_name, new_name):
    old_path = get_safe_path(old_name)
    new_path = get_safe_path(new_name)
    if not old_path or not new_path:
        return False
    with lock_workflow_files():
        if not os.path.exists(old_path):
            return False
        if os.path.exists(new_path):
            raise FileExistsError('Workflow already exists')
        if _workflow_base_exists(_workflow_base_name(new_name), exclude_names={old_name}):
            raise FileExistsError('Workflow name already exists')
        os.makedirs(os.path.dirname(new_path), exist_ok=True)
        os.rename(old_path, new_path)
    return True


def delete_workflow(name, *, expected_workflow_id=None):
    filepath = get_safe_path(name)
    if not filepath:
        return False
    with lock_workflow_files():
        if not os.path.exists(filepath):
            return False
        workflow_id = _read_deleted_workflow_id(filepath, expected_workflow_id)
        require_idle_locked(workflow_id)
        os.remove(filepath)
    _clear_deleted_snapshots([workflow_id])
    return True


def _read_deleted_workflow_id(filepath, expected_id=None):
    try:
        with open(filepath, 'rb') as file:
            workflow_id = _workflow_document(file.read()).get('workflowId')
    except (OSError, ValueError):
        return None
    if expected_id and workflow_id and workflow_id != expected_id:
        raise WorkflowIdentityConflict('磁盘上的工作流已更换，请重新加载后再删除')
    return workflow_id


def _clear_deleted_snapshots(workflow_ids):
    from backend.services.workflow_snapshot_service import snapshots
    for workflow_id in set(workflow_ids):
        if isinstance(workflow_id, str) and workflow_id:
            snapshots.clear(workflow_id, deleted=True)


def create_workflow_folder(name):
    folderpath = get_safe_folder_path(name)
    if not folderpath:
        raise ValueError('Invalid workflow folder name')
    with lock_workflow_files():
        os.makedirs(folderpath, exist_ok=True)
    return True


def rename_workflow_folder(old_name, new_name):
    old_folderpath = get_safe_folder_path(old_name)
    new_folderpath = get_safe_folder_path(new_name)
    if not old_folderpath or not new_folderpath:
        return None
    with lock_workflow_files():
        if not os.path.isdir(old_folderpath):
            return None
        if os.path.exists(new_folderpath):
            raise FileExistsError('Workflow folder already exists')

        old_prefix = os.path.relpath(old_folderpath, config.WORKFLOWS_DIR).replace(os.sep, '/')
        new_prefix = os.path.relpath(new_folderpath, config.WORKFLOWS_DIR).replace(os.sep, '/')
        moved = []
        for filepath in _collect_workflow_files_under(old_folderpath):
            old_workflow_name = _workflow_name_from_file(filepath)
            suffix = old_workflow_name[len(old_prefix):].lstrip('/')
            moved.append({'old': old_workflow_name, 'new': f'{new_prefix}/{suffix}'})

        os.makedirs(os.path.dirname(new_folderpath), exist_ok=True)
        os.rename(old_folderpath, new_folderpath)
        return {'moved': moved}


def delete_workflow_folder(name, delete_contents=False, *, expected_workflow_ids=None):
    folderpath = get_safe_folder_path(name)
    if not folderpath:
        return None
    with lock_workflow_files():
        if not os.path.isdir(folderpath):
            return None
        workflow_files = _collect_workflow_files_under(folderpath)
        workflow_names = [_workflow_name_from_file(filepath) for filepath in workflow_files]
        if delete_contents:
            expected_ids = expected_workflow_ids or {}
            workflow_ids = [_read_deleted_workflow_id(filepath, expected_ids.get(workflow_name))
                            for filepath, workflow_name in zip(workflow_files, workflow_names)]
            for workflow_id in workflow_ids:
                require_idle_locked(workflow_id)
            shutil.rmtree(folderpath)
        else:
            moved = []
            reserved_names = set()
            for old_name in workflow_names:
                old_path = get_safe_path(old_name)
                base_name = old_name.split('/')[-1]
                new_name = _get_unique_root_workflow_name(base_name, reserved_names, exclude_names={old_name})
                new_path = get_safe_path(new_name)
                if not old_path or not new_path:
                    raise ValueError('Invalid workflow folder content')
                os.rename(old_path, new_path)
                reserved_names.add(new_name)
                moved.append({'old': old_name, 'new': new_name})
            shutil.rmtree(folderpath)
            return {'deleted': [], 'moved': moved}
    _clear_deleted_snapshots(workflow_ids)
    return {'deleted': workflow_names, 'moved': []}


def clear_workflows(workflows_dir):
    with lock_workflow_files(workflows_dir):
        files = []
        workflow_ids = []
        for root, _, filenames in os.walk(workflows_dir):
            for filename in filenames:
                if not filename.endswith('.json'):
                    continue
                filepath = os.path.join(root, filename)
                if not os.path.isfile(filepath):
                    continue
                workflow_id = _read_deleted_workflow_id(filepath)
                require_idle_locked(workflow_id, workflows_dir)
                workflow_ids.append(workflow_id)
                files.append(filepath)
        for filepath in files:
            os.remove(filepath)
    _clear_deleted_snapshots(workflow_ids)
    return len(files)


"""封装工作流文件的保存、读取、重命名和删除操作。"""
