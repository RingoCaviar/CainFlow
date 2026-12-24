import ctypes
import os
import subprocess
import sys
import threading
import time
import urllib.parse
import webbrowser
from datetime import datetime

from backend import config, desktop_security
from backend.services.runtime_workspace import owned_workspace
from backend.browser_status_window import BrowserServiceStatus, show_browser_service_window
from backend.main import create_server, get_app_version_tag, initialize_runtime
from backend.native_dialogs import (
    PORT_CHOICE_RANDOM,
    WEBVIEW_CHOICE_BROWSER,
    WEBVIEW_CHOICE_INSTALL,
    choose_webview_missing_action,
    choose_random_port_action,
)
from backend.services.desktop_bridge import DesktopBridge
from backend.webview2_runtime import (
    WEBVIEW2_INIT_FAILED,
    WEBVIEW2_INIT_PENDING,
    WebView2InitializationResult,
    detect_webview2_runtime,
    install_webview2_initialization_hook,
)
from backend.window_geometry import load_window_bounds, save_window_bounds


WEBVIEW2_DOWNLOAD_URL = 'https://developer.microsoft.com/microsoft-edge/webview2/'


def wait_for_desktop_app_ready(
    window,
    timeout_seconds=20,
    monotonic=time.monotonic,
    sleep=time.sleep,
):
    deadline = monotonic() + timeout_seconds
    while monotonic() < deadline:
        try:
            error = window.evaluate_js("window.__cainflowBootstrapError || ''")
            if error:
                return False, str(error)
            if window.evaluate_js('window.__cainflowAppReady === true'):
                return True, ''
        except Exception:
            pass
        sleep(0.1)
    return False, 'Application bootstrap did not become ready before the timeout.'


def finish_desktop_smoke_test(
    window,
    marker_path,
    port,
    database_path,
    sleep=time.sleep,
):
    if not window.events.shown.wait(20):
        return
    ready, error = wait_for_desktop_app_ready(window)
    with open(marker_path, 'w', encoding='utf-8') as stream:
        if ready:
            stream.write(f'READY\n{port}\n{database_path}\n')
        else:
            stream.write(f'ERROR\n{error}\n')
    sleep(0.2)
    window.destroy()


class SingleInstanceLock:
    def __init__(self, path):
        self.path = path
        self.stream = None

    def acquire(self):
        os.makedirs(os.path.dirname(self.path), exist_ok=True)
        self.stream = open(self.path, 'a+b')
        try:
            if sys.platform == 'win32':
                import msvcrt
                self.stream.seek(0)
                if self.stream.tell() == 0:
                    self.stream.write(b'0')
                    self.stream.flush()
                self.stream.seek(0)
                msvcrt.locking(self.stream.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(self.stream.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            return True
        except (OSError, IOError):
            self.release()
            return False

    def release(self):
        if not self.stream:
            return
        try:
            if sys.platform == 'win32':
                import msvcrt
                self.stream.seek(0)
                msvcrt.locking(self.stream.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                import fcntl
                fcntl.flock(self.stream.fileno(), fcntl.LOCK_UN)
        except (OSError, IOError):
            pass
        self.stream.close()
        self.stream = None


def show_native_error(title, message):
    if sys.platform == 'win32':
        ctypes.windll.user32.MessageBoxW(None, message, title, 0x10)
    elif sys.platform == 'darwin':
        escape = lambda value: '"' + str(value).replace('\\', '\\\\').replace('"', '\\"') + '"'
        script = f'display alert {escape(title)} message {escape(message)} as critical'
        subprocess.run(['osascript', '-e', script], check=False)
    else:
        print(f'{title}: {message}', file=sys.stderr)


def _prepare_runtime_lock():
    instance_lock = SingleInstanceLock(os.path.join(config.DATA_DIR, '.desktop.lock'))
    try:
        os.makedirs(config.DATA_DIR, exist_ok=True)
    except Exception as error:
        show_native_error('CainFlow 数据目录不可用', str(error))
        return None, 1
    if not instance_lock.acquire():
        show_native_error('CainFlow 已在运行', '请先使用已经打开的 CainFlow 窗口。')
        return None, 2
    try:
        initialize_runtime()
    except Exception as error:
        instance_lock.release()
        show_native_error('CainFlow 数据初始化失败', str(error))
        return None, 1
    return instance_lock, 0


def _start_local_server(port=0):
    try:
        httpd = create_server(config.LOCAL_HOST, port)
    except OSError:
        if port == 0:
            raise
        httpd = create_server(config.LOCAL_HOST, 0)
    httpd.daemon_threads = True
    port = httpd.server_address[1]
    config.PORT = port
    config.publish_server_port(port)
    server_thread = threading.Thread(target=httpd.serve_forever, name='CainFlowHTTP', daemon=True)
    server_thread.start()
    return httpd, server_thread, port


def _stop_local_server(httpd, server_thread):
    if httpd:
        httpd.shutdown()
        httpd.server_close()
    config.clear_server_port()
    if server_thread and server_thread.is_alive():
        server_thread.join(timeout=5)


def _destroy_window_safely(window):
    if window is None:
        return
    try:
        window.destroy()
    except Exception:
        pass


def run_browser_fallback(
    browser_open=webbrowser.open,
    status_window=show_browser_service_window,
    port_dialog=choose_random_port_action,
    webview_reason='',
):
    instance_lock, result = _prepare_runtime_lock()
    if not instance_lock:
        return result

    httpd = None
    server_thread = None
    port_fallback_reason = ''
    random_port = False
    try:
        preferred_port = 8767
        try:
            httpd, server_thread, port = _start_local_server(preferred_port)
        except OSError as error:
            if port_dialog(preferred_port, str(error)) != PORT_CHOICE_RANDOM:
                return 0
            port_fallback_reason = str(error)
            random_port = True
            httpd, server_thread, port = _start_local_server(0)
        url = f'http://{config.LOCAL_HOST}:{port}'
        status = BrowserServiceStatus(
            version=get_app_version_tag(),
            url=url,
            host=config.LOCAL_HOST,
            port=port,
            started_at=datetime.now().astimezone(),
            data_dir=config.DATA_DIR,
            database_path=config.DATABASE_PATH,
            workflows_dir=config.WORKFLOWS_DIR,
            exports_dir=config.EXPORTS_DIR,
            log_dir=config.LOG_DIR,
            random_port=random_port,
            port_fallback_reason=port_fallback_reason,
            webview_reason=webview_reason,
        )
        status.add_event(f'HTTP 服务已启动：{url}')
        if random_port:
            status.add_event(f'端口 8767 不可用，已切换到随机端口 {port}')

        def reopen_browser():
            if browser_open(url):
                status.add_event('已请求系统浏览器打开 CainFlow')
                return True
            status.add_event(f'无法打开系统默认浏览器，请手动访问 {url}')
            return False

        def open_log_directory():
            if sys.platform == 'win32':
                os.startfile(config.LOG_DIR)
                return
            subprocess.Popen(['open', config.LOG_DIR])

        reopen_browser()
        status_window(status, reopen_browser, open_log_directory, lambda: status.add_event('用户请求停止服务'))
        return 0
    except Exception as error:
        show_native_error('CainFlow 浏览器模式启动失败', str(error))
        return 1
    finally:
        _stop_local_server(httpd, server_thread)
        instance_lock.release()


def _handle_missing_webview(reason=''):
    choice = choose_webview_missing_action()
    if choice == WEBVIEW_CHOICE_BROWSER:
        return run_browser_fallback(webview_reason=reason)
    if choice == WEBVIEW_CHOICE_INSTALL:
        if not webbrowser.open(WEBVIEW2_DOWNLOAD_URL):
            show_native_error('无法打开 WebView2 安装页面', WEBVIEW2_DOWNLOAD_URL)
            return 1
    return 0


def run_desktop():
    try:
        import webview
    except ImportError as error:
        show_native_error('CainFlow 启动失败', f'缺少 pywebview 运行组件：{error}')
        return 1

    runtime_status = detect_webview2_runtime(webview)
    if not runtime_status.available:
        return _handle_missing_webview(runtime_status.reason)

    instance_lock, result = _prepare_runtime_lock()
    if not instance_lock:
        return result

    httpd = None
    server_thread = None
    startup_error = None
    webview_error = None
    initialization_result = WebView2InitializationResult()
    restore_initialization_hook = None
    try:
        token = desktop_security.enable_desktop_session()
        httpd, server_thread, port = _start_local_server(8767)

        version = get_app_version_tag()
        bridge = DesktopBridge(version, webview)
        url = f'http://{config.LOCAL_HOST}:{port}{desktop_security.BOOTSTRAP_PATH}?token={urllib.parse.quote(token)}'
        bounds_path = os.path.join(config.DATA_DIR, 'window-bounds.json')
        try:
            screens = webview.screens
            if not isinstance(screens, (list, tuple)):
                screens = ()
        except Exception:
            screens = ()
        bounds = load_window_bounds(bounds_path, screens)
        window = webview.create_window(
            f'CainFlow {version}',
            url=url,
            js_api=bridge,
            **bounds,
            min_size=(1024, 700),
        )
        try:
            window.events.closing += lambda: save_window_bounds(bounds_path, window)
        except TypeError:
            # Test doubles and older event implementations may not expose +=.
            pass
        bridge.attach_window(window)
        smoke_marker = os.environ.get('CAINFLOW_DESKTOP_SMOKE_MARKER')
        smoke_worker = None
        if smoke_marker:
            smoke_worker = lambda target_window: finish_desktop_smoke_test(
                target_window,
                smoke_marker,
                port,
                config.DATABASE_PATH,
            )
        gui = 'edgechromium' if sys.platform == 'win32' else None
        try:
            if sys.platform == 'win32':
                from backend.services.file_import import file_imports

                restore_initialization_hook = install_webview2_initialization_hook(
                    initialization_result,
                    file_drop_origin=f'http://{config.LOCAL_HOST}:{port}',
                    register_file_drop=file_imports().register,
                )
            options = dict(func=smoke_worker, args=(window,) if smoke_worker else None, gui=gui, debug=False)
            if sys.platform == 'win32':
                with owned_workspace(os.path.join(config.DATA_DIR, 'temp', 'webview')) as run:
                    webview.start(**options, private_mode=True, storage_path=str(run / 'profile'))
            else:
                webview.start(**options)
        except Exception as error:
            webview_error = error
            _destroy_window_safely(window)
        finally:
            if restore_initialization_hook:
                restore_initialization_hook()
    except Exception as error:
        startup_error = error
    finally:
        _stop_local_server(httpd, server_thread)
        desktop_security.disable_desktop_session()
        instance_lock.release()

    webview_initialization_failed = initialization_result.status == WEBVIEW2_INIT_FAILED
    webview_start_failed_before_initialization = (
        webview_error is not None
        and initialization_result.status == WEBVIEW2_INIT_PENDING
    )
    if sys.platform == 'win32' and (webview_initialization_failed or webview_start_failed_before_initialization):
        reason = initialization_result.error or str(webview_error or 'WebView2 初始化失败')
        return _handle_missing_webview(reason)
    if webview_error is not None:
        show_native_error('CainFlow 启动失败', str(webview_error))
        return 1
    if startup_error is not None:
        show_native_error('CainFlow 启动失败', str(startup_error))
        return 1
    return 0
