import os
import atexit
import csv
import json
import socket
import socketserver
import subprocess
import sys
import threading
import webbrowser

from backend import config
from backend.handler import ProxyHTTPRequestHandler
from backend.services.canvas_mcp_settings import CanvasMcpSettings
from backend.services.log_service import diagnostic_service
from backend.services.storage_service import CACHE_MAINTENANCE_INTERVAL_SECONDS, storage_service
from backend.services import workflow_service
from backend.services.update_service import cleanup_update_temp_files
from backend.services.version_service import get_app_version_tag

socket.setdefaulttimeout(300)
socketserver.TCPServer.allow_reuse_address = True
_storage_shutdown_registered = False
_storage_recovery_thread = None
_storage_recovery_stop = threading.Event()


class CainFlowHTTPServer(socketserver.ThreadingTCPServer):
    daemon_threads = True

    # Page reloads request the modular styles and scripts in a burst. Python
    # versions with the default backlog of five can refuse those connections.
    request_queue_size = 128

    def __init__(self, address, handler, *, canvas_mcp_settings):
        self.canvas_mcp_settings = canvas_mcp_settings
        super().__init__(address, handler)
        self.canvas_mcp_settings.publish(self.server_address[1])

    def server_close(self):
        self.canvas_mcp_settings.close()
        super().server_close()


def run_command(command):
    try:
        return subprocess.check_output(
            command,
            text=True,
            errors='replace',
            stderr=subprocess.DEVNULL,
        )
    except Exception:
        return ''


def address_has_port(address, port):
    return str(address).rsplit(':', 1)[-1] == str(port)


def get_process_name(pid):
    if os.name != 'nt' or not pid:
        return ''
    output = run_command(['tasklist', '/FI', f'PID eq {pid}', '/FO', 'CSV', '/NH'])
    rows = list(csv.reader(output.splitlines()))
    if rows and rows[0]:
        return rows[0][0]
    return ''


def get_process_command_line(pid):
    if os.name != 'nt' or not pid:
        return ''
    command = (
        f"$p = Get-CimInstance Win32_Process -Filter 'ProcessId = {pid}' "
        "-ErrorAction SilentlyContinue; "
        "if ($p -and $p.CommandLine) { $p.CommandLine }"
    )
    return run_command([
        'powershell',
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        command,
    ]).strip()


def get_windows_port_owner(port):
    output = run_command(['netstat', '-ano', '-p', 'tcp'])
    for line in output.splitlines():
        parts = line.split()
        if len(parts) < 5:
            continue
        proto, local_address, state, pid = parts[0], parts[1], parts[-2], parts[-1]
        if not proto.upper().startswith('TCP'):
            continue
        if state.upper() != 'LISTENING' or not address_has_port(local_address, port):
            continue
        return {
            'pid': pid,
            'name': get_process_name(pid) or 'Unknown',
            'command_line': get_process_command_line(pid),
        }

    return None


def get_lsof_port_owner(port):
    output = run_command(['lsof', '-nP', f'-iTCP:{port}', '-sTCP:LISTEN'])
    lines = [line for line in output.splitlines() if line.strip()]
    if len(lines) < 2:
        return None

    parts = lines[1].split()
    if len(parts) < 2:
        return None

    pid = parts[1]
    return {
        'pid': pid,
        'name': parts[0] or 'Unknown',
        'command_line': get_lsof_process_command_line(pid),
    }


def get_lsof_process_command_line(pid):
    if not pid:
        return ''
    if sys.platform == 'darwin':
        return run_command(['ps', '-p', str(pid), '-o', 'command=']).strip()
    return run_command(['ps', '-p', str(pid), '-o', 'args=']).strip()


def get_port_owner(port):
    if os.name == 'nt':
        return get_windows_port_owner(port)
    return get_lsof_port_owner(port)


def is_cainflow_process(owner):
    if not owner:
        return False

    name = (owner.get('name') or '').lower()
    command_line = os.path.normcase(owner.get('command_line') or '').lower()
    app_dir = os.path.normcase(config.EXE_DIR).lower()
    static_root = os.path.normcase(config.STATIC_ROOT).lower()

    if name in {'cainflow.exe', 'cainflow_launcher.exe'} or name.startswith('cainflow'):
        return True
    if 'cainflow.exe' in command_line or 'cainflow_launcher.exe' in command_line:
        return True
    if 'server.py' in command_line and any(path and path in command_line for path in (app_dir, static_root)):
        return True
    if 'server.py' in command_line and 'cainflow' in command_line:
        return True

    return False


def shorten_text(value, limit=220):
    value = str(value or '')
    if len(value) <= limit:
        return value
    return value[:limit - 3] + '...'


def wait_for_manual_close():
    if os.environ.get('CAINFLOW_SKIP_FATAL_PAUSE') == '1':
        return
    if os.environ.get('CAINFLOW_LAUNCHED_FROM_BAT') == '1':
        return
    if not sys.stdin or not sys.stdin.isatty():
        return

    try:
        input(' 请手动关闭此窗口，或按 Enter 退出。')
    except (EOFError, KeyboardInterrupt):
        pass


def print_port_error_and_exit():
    owner = get_port_owner(config.PORT)
    already_running = is_cainflow_process(owner)

    print('\n' + '=' * 50)
    if already_running:
        print(' 启动冲突：CainFlow 已在运行')
    else:
        print(f' 启动冲突：端口 {config.PORT} 已被占用')
    print('=' * 50)

    if already_running:
        print(f' 已检测到 CainFlow 正在监听 http://{config.LOCAL_HOST}:{config.PORT}')
        print(' 请不要重复启动；如需重启，请先关闭已运行的 CainFlow 窗口或进程。')
    else:
        print(f' CainFlow 需要使用端口 {config.PORT}，但该端口当前不可用。')
        print(' 可能原因: 其他程序占用了该端口，或系统保留/权限限制导致无法绑定。')

    if owner:
        print('\n 占用进程:')
        print(f" - PID: {owner.get('pid') or 'Unknown'}")
        print(f" - 名称: {owner.get('name') or 'Unknown'}")
        if owner.get('command_line'):
            print(f" - 命令行: {shorten_text(owner.get('command_line'))}")
    else:
        print('\n 占用进程: 未能识别。')

    print('\n 解决方法:')
    if already_running:
        print(' 直接使用已打开的 CainFlow，或关闭旧实例后再重新启动。')
    else:
        print(' 请关闭占用该端口的程序，释放端口后再重新启动 CainFlow。')
    print('=' * 50 + '\n')
    wait_for_manual_close()
    sys.exit(1)


def print_startup_error_and_exit(exc):
    print('\n' + '=' * 50)
    print(' 启动失败：服务未能启动')
    print('=' * 50)
    print(f' 原因类型: {exc.__class__.__name__}')
    print(f' 详细信息: {exc}')
    print('\n 解决方法:')
    print(' 请根据上方错误信息处理后再重新启动 CainFlow。')
    print('=' * 50 + '\n')
    wait_for_manual_close()
    sys.exit(1)


def print_banner(host=None, *, open_browser=True):
    cyan = '\033[1;36m'
    white = '\033[1;37m'
    gray = '\033[90m'
    reset = '\033[0m'
    banner = rf"""{cyan}
  ____      _      ___   _   _   _____   _        ___  __        __
 / ___|    / \    |_ _| | \ | | |  ___| | |      / _ \ \ \      / /
| |       / _ \    | |  |  \| | | |_    | |     | | | | \ \ /\ / / 
| |___   / ___ \   | |  | |\  | |  _|   | |___  | |_| |  \ V  V /  
 \____| /_/   \_\ |___| |_| \_| |_|     |_____|  \___/    \_/\_/   
{reset}"""
    print(banner)
    print(f' {white}> CainFlow {get_app_version_tag()} 已就绪{reset}')
    print(f' {white}> 正在监听: {cyan}http://{host or config.HOST}:{config.PORT}{reset}')
    print(f' {white}> 本机访问: {cyan}http://{config.LOCAL_HOST}:{config.PORT}{reset}')
    if open_browser:
        print(f'\n {gray}[提示] 如果浏览器未自动启动，请按住 {white}Ctrl{gray} 并点击上方链接即可。{reset}\n')


def _recover_media_transitions_initial():
    def load_current_workflows():
        workflows = []
        for name in workflow_service.list_workflows(config.WORKFLOWS_DIR).get('workflows', []):
            try:
                workflows.append(json.loads(workflow_service.load_workflow(name).decode('utf-8')))
            except (AttributeError, UnicodeDecodeError, json.JSONDecodeError):
                continue
        return workflows

    storage_service.release_legacy_undo_media_references()
    def recover_published():
        with workflow_service.lock_workflow_files():
            return storage_service.recover_workflow_operation_owners(load_current_workflows())

    storage_service.run_at_storage_epoch(None, recover_published)
    cursor = ''
    while not _storage_recovery_stop.is_set():
        try:
            result = storage_service.recover_media_owner_transitions(after_cursor=cursor)
        except Exception:
            # Never log workflow content or storage paths from an exception.
            print('Media ownership recovery paused; durable transition records are retained.')
            return False
        cursor = result['nextCursor']
        if not cursor:
            break
        _storage_recovery_stop.wait(0.05)
    while not _storage_recovery_stop.is_set():
        try:
            scan = storage_service.scan_saved_media_integrity_page(batch_size=100)
        except Exception:
            print('Media integrity scan paused; its safety latch and checkpoint are retained.')
            break
        if scan.get('complete'):
            break
        _storage_recovery_stop.wait(0.05)
    return True


def _recover_media_transitions():
    try:
        ready = _recover_media_transitions_initial()
    finally:
        storage_service.set_background_scan_pending(False)
    if ready:
        _maintain_runtime_cache()


def _maintain_runtime_cache():
    while not _storage_recovery_stop.is_set():
        try:
            storage_service.run_cache_maintenance()
            if storage_service.get_storage_safety_status()['reason'] == 'unregistered_files_removed':
                storage_service.set_background_scan_pending(True)
                try:
                    _recover_media_transitions_initial()
                finally:
                    storage_service.set_background_scan_pending(False)
        except Exception:
            # Never include local paths, workflow content or raw exceptions.
            print('Cache maintenance paused; protected media and recovery evidence are retained.')
        if _storage_recovery_stop.wait(CACHE_MAINTENANCE_INTERVAL_SECONDS):
            break


def _shutdown_storage():
    _storage_recovery_stop.set()
    if _storage_recovery_thread is not None:
        _storage_recovery_thread.join(timeout=2)
        if _storage_recovery_thread.is_alive():
            return
    try:
        storage_service.recover_undo_sessions(ending=True)
        storage_service.compact_database(background=True)
    except Exception:
        print('Undo cache cleanup deferred until next startup.')
    storage_service.mark_clean_shutdown()


def initialize_runtime():
    global _storage_shutdown_registered, _storage_recovery_thread
    os.chdir(config.STATIC_ROOT)
    config.ensure_runtime_dirs()
    storage_service.initialize()
    if not _storage_shutdown_registered:
        atexit.register(_shutdown_storage)
        _storage_shutdown_registered = True
    cleanup_update_temp_files()
    diagnostic_service.initialize()
    if _storage_recovery_thread is None:
        storage_service.set_background_scan_pending(True)
        try:
            _storage_recovery_thread = threading.Thread(
                target=_recover_media_transitions, name='media-owner-recovery', daemon=True)
            _storage_recovery_thread.start()
        except Exception:
            storage_service.set_background_scan_pending(False)
            _storage_recovery_thread = None
            raise


def create_server(host=None, port=None):
    token = os.environ.get('CAINFLOW_MCP_TOKEN')
    canvas_mcp_settings = CanvasMcpSettings(config.DATA_DIR, token)
    bind_host = host if host is not None else (config.LOCAL_HOST if token is not None else config.HOST)
    bind_port = config.PORT if port is None else port
    return CainFlowHTTPServer((bind_host, bind_port), ProxyHTTPRequestHandler, canvas_mcp_settings=canvas_mcp_settings)


def run_browser(port=None, *, open_browser=True):
    if port is not None:
        config.PORT = int(port)
    initialize_runtime()
    if 'CAINFLOW_MCP_TOKEN' not in os.environ and config.is_port_in_use(config.PORT):
        print_port_error_and_exit()

    try:
        with create_server(host=None if open_browser else config.LOCAL_HOST) as httpd:
            config.PORT = httpd.server_address[1]
            print_banner(httpd.server_address[0], open_browser=open_browser)
            if open_browser and os.environ.get('CAINFLOW_SKIP_BROWSER_AUTO_OPEN') != '1':
                webbrowser.open(f'http://{config.LOCAL_HOST}:{config.PORT}')
            httpd.serve_forever()
    except Exception as exc:
        print_startup_error_and_exit(exc)


def run():
    run_browser()


"""负责启动 CainFlow 本地 HTTP 服务并初始化运行环境。"""
