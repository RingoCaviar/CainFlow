from backend import state
from backend.services.http_helpers import read_json_body, write_error, write_json, write_text
from backend.services.security_service import check_proxy_health, detect_available_proxy, probe_network_target


def handle_get(handler):
    if handler.path == '/api/proxy':
        write_json(handler, state.ACTIVE_PROXY)
        return True
    return False


def handle_post(handler):
    if handler.path == '/api/site-data/clear':
        write_json(handler, {'success': True}, headers={
            'Clear-Site-Data': '"cache", "cookies", "storage", "executionContexts"',
            'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
        })
        return True

    if handler.path == '/api/test_proxy':
        proxy_cfg = read_json_body(handler)
        success, result = check_proxy_health(proxy_cfg.get('ip', '127.0.0.1'), proxy_cfg.get('port', '7890'))
        if success:
            write_json(handler, {'success': True, 'latency': result if isinstance(result, int) else 0})
        else:
            write_error(handler, 500, 'Cannot connect via proxy', result)
        return True

    if handler.path == '/api/detect_proxy':
        detected = detect_available_proxy()
        detected_proxy = detected.get('proxy') if isinstance(detected, dict) else None
        attempts = detected.get('attempts', []) if isinstance(detected, dict) else []
        if detected_proxy:
            write_json(handler, {
                'success': True,
                'proxy': {
                    'enabled': True,
                    'ip': detected_proxy.get('ip', '127.0.0.1'),
                    'port': detected_proxy.get('port', ''),
                },
                'latency': detected_proxy.get('latency', 0),
                'source': detected_proxy.get('name', 'Local proxy'),
                'checkedTarget': detected_proxy.get('checkedTarget', ''),
                'attempts': attempts,
            })
        else:
            write_json(handler, {
                'success': False,
                'message': '未检测到可用代理，请确认代理软件已启动，或手动填写代理地址与端口。',
                'attempts': attempts,
            })
        return True

    if handler.path == '/api/probe_network_target':
        data = read_json_body(handler)
        write_json(handler, probe_network_target(
            url=data.get('url', ''),
            name=data.get('name', ''),
            method=data.get('method', 'HEAD'),
            request_timeout=3.0,
        ))
        return True

    if handler.path == '/api/proxy':
        new_state = read_json_body(handler)
        if 'enabled' in new_state:
            state.ACTIVE_PROXY['enabled'] = new_state['enabled']
        if 'ip' in new_state:
            state.ACTIVE_PROXY['ip'] = str(new_state['ip'])
        if 'port' in new_state:
            state.ACTIVE_PROXY['port'] = str(new_state['port'])
        write_text(handler, 'OK')
        return True

    return False


def handle_delete(handler):
    return False


"""Route handlers for proxy and settings-related APIs."""
