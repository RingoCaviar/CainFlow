import os
import socket
import sys
from datetime import datetime

HOST = '0.0.0.0'
LOCAL_HOST = '127.0.0.1'
PORT = 8767
GITHUB_REPO = 'RingoCaviar/CainFlow'
UPDATE_MAIN_EXE_NAME = 'CainFlow.exe' if sys.platform != 'darwin' else 'CainFlow'
PROXY_STREAM_CHUNK_SIZE = 64 * 1024
LOG_FILE_PREFIX = 'backend'
LOG_BODY_PREVIEW_BYTES = 4096
LOG_TEXT_PREVIEW_LIMIT = 2000
LOG_STACK_PREVIEW_LIMIT = 4000
LOG_BINARY_SNIFF_BYTES = 256
DIAGNOSTIC_RETENTION_DAYS = 14
DIAGNOSTIC_BACKEND_BUDGET_BYTES = 27 * 1024 * 1024
DIAGNOSTIC_CANVAS_BUDGET_BYTES = 3 * 1024 * 1024
DIAGNOSTIC_SEGMENT_BYTES = 1 * 1024 * 1024
DIAGNOSTIC_RECORD_BYTES = 16 * 1024
PROJECT_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))


def get_resource_path():
    if hasattr(sys, '_MEIPASS'):
        return sys._MEIPASS
    return PROJECT_ROOT


def get_exe_dir():
    if hasattr(sys, 'frozen'):
        if sys.platform == 'darwin':
            return os.path.join(os.path.expanduser('~'), 'Library', 'Application Support', 'CainFlow')
        return os.path.dirname(sys.executable)
    return PROJECT_ROOT


STATIC_ROOT = get_resource_path()
EXE_DIR = get_exe_dir()
MAIN_EXE_PATH = sys.executable if hasattr(sys, 'frozen') else os.path.join(EXE_DIR, UPDATE_MAIN_EXE_NAME)
WORKFLOWS_DIR = os.path.abspath(os.environ.get('CAINFLOW_WORKFLOWS_DIR') or os.path.join(EXE_DIR, 'workflows'))
LOG_DIR = os.path.abspath(os.environ.get('CAINFLOW_LOG_DIR') or os.path.join(EXE_DIR, 'log'))
PROTOCOLS_DIR = os.path.join(EXE_DIR, 'protocols')
DATA_DIR = os.path.abspath(os.environ.get('CAINFLOW_DATA_DIR') or os.path.join(EXE_DIR, 'data'))
SERVER_PORT_FILE = os.path.join(DATA_DIR, 'server-port.txt')
ASSETS_DIR = os.path.join(DATA_DIR, 'assets')
DATA_TEMP_DIR = os.path.join(DATA_DIR, 'temp')
DATABASE_PATH = os.path.join(DATA_DIR, 'cainflow.db')
EXPORTS_DIR = os.path.abspath(os.environ.get('CAINFLOW_EXPORTS_DIR') or os.path.join(EXE_DIR, 'exports'))


def ensure_runtime_dirs():
    os.makedirs(WORKFLOWS_DIR, exist_ok=True)
    os.makedirs(LOG_DIR, exist_ok=True)
    os.makedirs(ASSETS_DIR, exist_ok=True)
    os.makedirs(DATA_TEMP_DIR, exist_ok=True)
    os.makedirs(EXPORTS_DIR, exist_ok=True)
    if hasattr(sys, 'frozen'):
        os.makedirs(PROTOCOLS_DIR, exist_ok=True)


def get_log_file_path(now=None):
    timestamp = now or datetime.now()
    return os.path.join(LOG_DIR, f'{LOG_FILE_PREFIX}-{timestamp:%Y-%m-%d}.jsonl')


def is_port_in_use(port):
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        try:
            sock.bind((HOST, port))
        except socket.error:
            return True
        return False


def publish_server_port(port, directory=None):
    """Record the port this process actually bound, including a random fallback."""
    target_dir = DATA_DIR if directory is None else directory
    os.makedirs(target_dir, exist_ok=True)
    path = os.path.join(target_dir, 'server-port.txt')
    temporary = path + '.tmp'
    with open(temporary, 'w', encoding='ascii', newline='\n') as handle:
        handle.write(str(int(port)))
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(temporary, path)


def clear_server_port(directory=None):
    path = SERVER_PORT_FILE if directory is None else os.path.join(directory, 'server-port.txt')
    try:
        os.remove(path)
    except FileNotFoundError:
        pass


"""Central backend runtime configuration for CainFlow."""
