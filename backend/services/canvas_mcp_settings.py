import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import secrets
import shlex
import sys
import tempfile
import threading

from backend import config
from backend.services.canvas_mcp_bridge import CanvasMcpService, CanvasMcpError, PROTOCOL_VERSION, validate_canvas_mcp_token
from backend.services.canvas_mcp_worker import resolve_node


PRIVATE_DIRECTORY_NAME = '.canvas-mcp'


def _lease(path):
    # The OS releases the boot lease even when a desktop process crashes.
    handle = path.open('a+b')
    try:
        handle.seek(0)
        if os.name == 'nt':
            import msvcrt
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return handle
    except OSError:
        handle.close()
        raise


def _write_atomic(path, content):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    descriptor, temporary = tempfile.mkstemp(dir=path.parent, prefix='.write-')
    try:
        with os.fdopen(descriptor, 'wb') as file:
            file.write(content)
            file.flush()
            os.fsync(file.fileno())
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)


def _install_command(python, requirements):
    if os.name == 'nt':
        quoted_python = "'" + python.replace("'", "''") + "'"
        quoted_requirements = "'" + str(requirements).replace("'", "''") + "'"
        return f'& {quoted_python} -m pip install -r {quoted_requirements}'
    return shlex.join([python, '-m', 'pip', 'install', '-r', str(requirements)])


def _update_managed_files(adapter, requirements, directory):
    # Only the two stable paths provisioned by the desktop bundle belong to us.
    script, pins = directory / adapter.name, directory / requirements.name
    if script.is_symlink() or pins.is_symlink():
        raise OSError('Cannot replace linked client files.')
    new_script, new_pins = adapter.read_bytes(), requirements.read_bytes()
    old_script = script.read_bytes() if script.exists() else None
    old_pins = pins.read_bytes() if pins.exists() else None
    if old_script == new_script and old_pins == new_pins:
        return 'current'
    if not new_script.strip() or not re.search(rb'(?m)^mcp==[0-9]+\.[0-9]+\.[0-9]+\s*$', new_pins):
        raise ValueError('Invalid bundled adapter or missing MCP version pin.')
    compile(new_script, adapter.name, 'exec')
    # Publish the executable last. The running client keeps its in-memory tools.
    if old_pins != new_pins:
        _write_atomic(pins, new_pins)
    try:
        if old_script != new_script:
            _write_atomic(script, new_script)
    except OSError:
        if old_pins != new_pins:
            if old_pins is None:
                pins.unlink(missing_ok=True)
            else:
                _write_atomic(pins, old_pins)
        raise
    if old_script is None and old_pins is None:
        return 'current'
    return 'dependencies_changed' if old_pins != new_pins else 'updated'


class CanvasMcpSettings:
    def __init__(self, data_dir, startup_token=None):
        self.private_directory = (Path(data_dir) / PRIVATE_DIRECTORY_NAME).resolve()
        self.instance = hashlib.sha256(os.path.normcase(str(self.private_directory)).encode()).hexdigest()
        self.record = None
        self._lease = None
        self._image_picker = None
        self._settings_path = self.private_directory / 'settings.state'
        self._lock = threading.Lock()
        self._closed = False
        enabled, self._token = self._load(startup_token)
        self._service = CanvasMcpService(self._token, self.private_directory, instance=self.instance) if enabled else None
        self._adapter_status = None
        if enabled:
            self._refresh_adapter(self._client_files())

    def publish(self, port):
        boot = secrets.token_hex(16)
        self.record = dict(instance=self.instance, boot=boot, pid=os.getpid(), port=port, protocol=PROTOCOL_VERSION)
        try:
            directory = Path.home() / PRIVATE_DIRECTORY_NAME / self.instance
            directory.parent.mkdir(mode=0o700, exist_ok=True)
            directory.mkdir(mode=0o700, exist_ok=True)
            for old in directory.glob('*.json'):
                if not re.fullmatch('[0-9a-f]{32}', old.stem):
                    continue
                try:
                    with _lease(old.with_suffix('.lock')):
                        old.unlink(missing_ok=True)
                    old.with_suffix('.lock').unlink(missing_ok=True)
                except OSError:
                    continue  # Another server is using this data directory.
            self._publication = directory / (boot + '.json')
            self._lease = _lease(self._publication.with_suffix('.lock'))
            _write_atomic(self._publication, json.dumps(self.record).encode('ascii'))
        except (OSError, RuntimeError):
            # Explicit ports can still use the in-memory connection proof.
            self._unpublish()

    def _unpublish(self):
        if self._lease:
            self._lease.close()
            self._lease = None
            try:
                self._publication.unlink(missing_ok=True)
                self._publication.with_suffix('.lock').unlink(missing_ok=True)
                self._publication.parent.rmdir()
            except OSError:
                pass

    def proof(self, nonce, peer_port):
        with self._lock:
            if not self._token or not self.record:
                raise CanvasMcpError(404, 'Canvas MCP is disabled.')
            # Bind to the TCP endpoints as observed here, never supplied by the caller.
            data = {**self.record, 'peer': peer_port, 'nonce': nonce, 'enabled': self._service is not None}
            message = b'CainFlow MCP handshake v1\n' + json.dumps(data, sort_keys=True).encode('ascii')
            return {'data': data, 'proof': hmac.digest(self._token.encode('ascii'), message, 'sha256').hex()}

    def _load(self, startup_token):
        try:
            with self._settings_path.open('rb') as file:
                settings = json.load(file)
            if not isinstance(settings, dict) or type(settings.get('enabled')) is not bool:
                return False, None
            return settings['enabled'], validate_canvas_mcp_token(settings.get('token'))
        except FileNotFoundError:
            if startup_token is not None:
                return True, validate_canvas_mcp_token(startup_token)
        except (OSError, ValueError, RecursionError):
            # A malformed or unreadable saved preference cannot activate MCP.
            pass
        return False, None

    def attach_image_picker(self, picker):
        with self._lock:
            self._image_picker = picker
            if self._service:
                self._service.local_images.picker = picker

    @property
    def service(self):
        with self._lock:
            return self._service

    def is_private_static_path(self, path):
        candidate = Path(path)
        resolved = candidate.resolve()
        return (resolved.is_relative_to(self.private_directory) or any(
            component.casefold() == PRIVATE_DIRECTORY_NAME for component in (*candidate.parts, *resolved.parts)
        ))

    def set_enabled(self, enabled):
        with self._lock:
            if self._closed:
                raise CanvasMcpError(503, 'CainFlow Canvas MCP is shutting down.')
            if enabled == (self._service is not None):
                return
            token = self._token or secrets.token_urlsafe(32)
            # Save the desired state before changing the running service.
            try:
                _write_atomic(self._settings_path, json.dumps({'enabled': enabled, 'token': token}).encode('ascii'))
            except OSError as error:
                raise CanvasMcpError(500, 'Could not save the CainFlow Canvas MCP setting.') from error
            self._token = token
            if enabled:
                self._service = CanvasMcpService(token, self.private_directory, instance=self.instance)
                self._service.local_images.picker = self._image_picker
                self._refresh_adapter(self._client_files())
            else:
                self._service.close()
                self._service = None

    def _client_files(self):
        frozen = getattr(sys, 'frozen', False)
        source = Path(config.STATIC_ROOT if frozen else config.PROJECT_ROOT)
        adapter = source / 'canvas_mcp.py'
        requirements = source / 'requirements-mcp.txt'
        try:
            if not adapter.is_file() or not requirements.is_file():
                return None
        except OSError:
            return None
        if frozen:
            python = 'python' if os.name == 'nt' else 'python3'
            return python, adapter, requirements, self.private_directory
        return sys.executable, adapter, requirements, source

    def _refresh_adapter(self, files):
        if files is None:
            self._adapter_status = 'unavailable'
            return
        _, adapter, requirements, directory = files
        if directory != self.private_directory:
            self._adapter_status = 'self_managed'
            return
        try:
            result = _update_managed_files(adapter, requirements, directory)
        except (OSError, SyntaxError, ValueError):
            self._adapter_status = 'repair'
            return
        # Copying the config again should not dismiss an outstanding reload notice.
        if result != 'current' or self._adapter_status not in ('updated', 'dependencies_changed'):
            self._adapter_status = result

    def status(self, port):
        client_files = self._client_files()
        install_command = None
        if client_files is not None:
            python, _, requirements, directory = client_files
            install_command = _install_command(python, directory / requirements.name)
        with self._lock:
            enabled = self._service is not None
            adapter_status = self._adapter_status if enabled else None
        return {
            'enabled': enabled,
            'adapterStatus': adapter_status,
            'port': port,
            'stdioAvailable': client_files is not None,
            'runtimeAvailable': resolve_node() is not None,
            'installCommand': install_command,
        }

    def client_configuration(self, port):
        with self._lock:
            if self._service is None:
                raise CanvasMcpError(409, 'Enable CainFlow Canvas MCP to get a client configuration.')
            client_files = self._client_files()
            if client_files is None:
                raise CanvasMcpError(409, 'The CainFlow MCP client files are unavailable.')
            python, adapter, requirements, directory = client_files
            self._refresh_adapter(client_files)
            if self._adapter_status == 'repair':
                raise CanvasMcpError(500, 'Could not update the MCP adapter. Check permissions and retry.')
            return {
                'config': {'mcpServers': {'cainflow-canvas': {
                    'command': python,
                    'args': [str(directory / adapter.name), '--instance', self.instance,
                             *([] if self._lease else ['--port', str(port)])],
                    'env': {'CAINFLOW_MCP_TOKEN': self._token},
                }}},
                'installCommand': _install_command(python, directory / requirements.name),
            }

    def close(self):
        with self._lock:
            self._closed = True
            self._unpublish()
            if self._service is not None:
                self._service.close()
                self._service = None
