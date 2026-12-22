"""Single-attempt model gateway. Only backend grants determine network targets."""
import base64
import http.client
import json
import re
import socket
import threading
import time
from collections import OrderedDict
from urllib.parse import quote_plus, urlencode, urlsplit

from backend.services.model_credentials import GatewayError, require, text, OPERATIONS
from backend.services.model_diagnostics import diagnostics
from backend.services.security_service import resolve_upstream_proxy

CHUNK = 32768
MAX_BODY = 16 * 1024 * 1024
IDS = ('executionId', 'requestId', 'attemptId', 'deploymentId', 'providerId', 'endpointId', 'protocolId')


def validate(packet):
    require(isinstance(packet, dict) and set(packet) - {'idempotencyKey', 'firstByteTimeoutMs'} == set(IDS) | {
        'generation', 'authorizationVersion', 'method', 'body', 'responseMode', 'timeoutMs'})
    require(all(text(packet[key]) for key in IDS))
    require(all(type(packet[key]) is int and packet[key] > 0 for key in
                ('generation', 'authorizationVersion', 'timeoutMs')))
    require(isinstance(packet['body'], dict))
    if 'firstByteTimeoutMs' in packet:
        first = packet['firstByteTimeoutMs']
        require(packet['responseMode'] == 'bytes' and packet['body'].get('operation') == 'create'
                and type(first) is int and 0 < first <= 180_000)
    if packet['responseMode'] == 'bytes':
        require('idempotencyKey' not in packet)
        body = packet['body']
        operation = body.get('operation')
        require(text(operation) and operation != 'chat' and operation in OPERATIONS and packet['method'] == OPERATIONS[operation])
        if operation not in ('create', 'upload'):
            extra = {'models': {'pageToken'}, 'poll': {'taskId'}, 'download': {'taskId'}}.get(operation, set())
            require(body.keys() <= {'operation'} | extra)
            if 'pageToken' in body:
                require(text(body['pageToken']))
            if 'taskId' in body:
                require(text(body['taskId']) and re.fullmatch(r'[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,255}', body['taskId']))
            return None
        if 'multipart' in body:
            require(body.keys() == {'operation', 'multipart', 'contentType'})
            require(text(body['contentType']) and re.fullmatch(r'multipart/form-data; boundary=[a-zA-Z0-9_-]{1,100}', body['contentType']))
            require(isinstance(body['multipart'], str) and len(body['multipart']) <= MAX_BODY, 'body_limit')
            return base64.b64decode(body['multipart'], validate=True)
        require(body.keys() == {'operation', 'json'} and isinstance(body['json'], dict))
    else:
        require(packet['method'] == 'POST' and packet['responseMode'] in ('json', 'events'))
    if 'idempotencyKey' in packet:
        key = packet['idempotencyKey']
        require(text(key) and key.isascii() and len(key) <= 128 and key.replace('-', '').isalnum())
    value = packet['body']['json'] if packet['responseMode'] == 'bytes' else packet['body']
    data = json.dumps(value, ensure_ascii=False, allow_nan=False).encode()
    require(len(data) <= MAX_BODY, 'body_limit')
    return data


def _target(grant):
    url = grant['url']
    headers = {'Content-Type': 'application/json', **grant.get('headers', {})}
    auth = grant.get('auth', {'type': 'none'})
    secrets = list(grant.get('headers', {}).values())
    if auth['type'] != 'none':
        value = auth['value']
        secrets.extend((value, quote_plus(value)))
        if auth['type'] == 'bearer':
            headers['Authorization'] = 'Bearer ' + value
        elif auth['type'] == 'header':
            headers[auth['name']] = value
        else:
            url += '?' + urlencode({auth['name']: value})
    return url, headers, [s.encode() for s in set(secrets)]


def _connection(url, timeout):
    parsed = urlsplit(url)
    secure = parsed.scheme == 'https'
    enabled, proxy, port = resolve_upstream_proxy()
    host = proxy if enabled else parsed.hostname
    target_port = int(port) if enabled else parsed.port
    cls = http.client.HTTPSConnection if secure else http.client.HTTPConnection
    connection = cls(host, target_port, timeout=timeout)
    if enabled and secure:
        connection.set_tunnel(parsed.hostname, parsed.port or 443)
    path = parsed.path or '/'
    if parsed.query:
        path += '?' + parsed.query
    return connection, url if enabled and not secure else path


class Attempt:
    def __init__(self, store, packet, connect=15, first=None, idle=45):
        self.store = store
        self.packet = packet
        self.deadline = time.monotonic() + min(packet['timeoutMs'] / 1000, 1800)
        requested = packet.get('firstByteTimeoutMs', 60_000) / 1000
        self.limits = {'connect': connect, 'first_byte': requested if first is None else min(first, requested), 'idle': idle}
        self.delivery = 'not_sent'
        self.response = self.sock = self.connection = None
        self.cancelled = threading.Event()
        self.partial = False
        self.pending = b''
        self.received_bytes = 0
        self.read_lock = threading.Lock()
        self.phase = 'connect'
        self.diagnostic_id = None

    def trace(self, **changes):
        try:
            diagnostics.transition(self.diagnostic_id, self, **changes)
        except Exception:
            pass  # Observability must never change delivery or retry decisions.

    def failure(self, code):
        return GatewayError(code, self.delivery, self.response is not None, self.partial)

    def check(self):
        if self.cancelled.is_set():
            raise self.failure('cancelled')
        if time.monotonic() >= self.deadline:
            raise self.failure('total_timeout')
        self.store.authorize(self.packet)

    def _timeout(self, phase):
        self.phase = phase
        remaining = self.deadline - time.monotonic()
        if remaining <= 0:
            raise self.failure('total_timeout')
        self.timeout_code = 'total_timeout' if remaining <= self.limits[phase] else phase + '_timeout'
        return min(remaining, self.limits[phase])

    def open(self, data):
        grant = self.store.authorize(self.packet)
        args = self.packet['body'] if self.packet['responseMode'] == 'bytes' else {}
        require(grant.get('operation', 'chat') == args.get('operation', 'chat'), 'unauthorized')
        require(('{taskId}' in grant['url']) == ('taskId' in args), 'invalid_target')
        url, headers, self.secrets = _target(grant)
        if 'taskId' in args:
            url = url.replace('{taskId}', args['taskId'])
        if 'pageToken' in args:
            url += ('&' if '?' in url else '?') + urlencode({'pageToken': args['pageToken']})
        if 'multipart' in args:
            headers['Content-Type'] = args['contentType']
        if 'idempotencyKey' in self.packet:
            require(grant.get('idempotency'), 'unsupported_idempotency')
            headers['Idempotency-Key'] = self.packet['idempotencyKey']
        self.connection, path = _connection(url, self._timeout('connect'))
        self.connection.connect()
        self.sock = self.connection.sock
        self.check()
        self.sock.settimeout(self._timeout('first_byte'))
        self.delivery = 'possibly_sent'
        self.trace(phase='send')
        self.connection.request(self.packet['method'], path, body=data, headers=headers)
        self.trace(phase='headers')
        self.response = self.connection.getresponse()
        self.delivery = 'response_received'
        self.trace(phase='receive')
        self.check()
        if 300 <= self.response.status < 400:
            raise self.failure('redirect_denied')
        result = {}
        allowed = ('content-type', 'retry-after', 'date')
        if args.get('operation') == 'create':
            allowed += ('x-request-id', 'x-tt-logid')
        for key in allowed:
            value = self.response.getheader(key)
            if value and len(value) <= 256 and not any(s in value.encode() for s in self.secrets):
                result[key] = value
        opened = {'status': self.response.status, 'headers': result}
        if self.diagnostic_id:
            opened['diagnosticId'] = self.diagnostic_id
        return opened

    def read(self):
        require(self.read_lock.acquire(False), 'concurrent_read')
        try:
            while True:
                self.check()
                if self.response.isclosed():
                    block = b''
                else:
                    self.sock.settimeout(self._timeout('idle'))
                    block = self.response.read1(CHUNK)
                    self.received_bytes += len(block)
                self.check()
                if not block and self.response.length:
                    raise self.failure('disconnected')
                # Keep only a suffix that might be the beginning of an echoed credential.
                data = self.pending + block
                if any(s in data for s in self.secrets):
                    raise self.failure('sensitive_response')
                keep = 0
                if block:
                    for secret in self.secrets:
                        for n in range(min(len(secret) - 1, len(data)), keep, -1):
                            if data.endswith(secret[:n]):
                                keep = n
                                break
                length = min(len(data) - keep, CHUNK)
                self.pending = data[length:]
                if length:
                    self.partial = True
                    return {'chunk': base64.b64encode(data[:length]).decode('ascii')}
                if not block:
                    return {'done': True}
        finally:
            self.read_lock.release()

    def close(self):
        self.cancelled.set()
        if self.sock:
            try:
                self.sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
        if self.response:
            self.response.close()
        if self.connection:
            self.connection.close()


class ModelGateway:
    def __init__(self, store, *, scope=None, bridge='http', **limits):
        self.store = store
        self.scope = scope
        self.bridge = bridge
        self.limits = limits
        self.active = {}
        self.recent = OrderedDict()
        self.lock = threading.RLock()

    def _remember(self, key):
        # A cancellation can overtake an open on a separate HTTP connection or RPC thread.
        self.recent[key] = time.monotonic()
        self.recent.move_to_end(key)
        while len(self.recent) > 4096:
            self.recent.popitem(last=False)

    def _drop(self, key, attempt, code=None, exc=None):
        with self.lock:
            if self.active.get(key) is attempt:
                self.active.pop(key)
                self._remember(key)
                attempt.timer.cancel()
                attempt.trace(code=code, exc=exc)
        attempt.close()

    def cancel(self, key):
        with self.lock:
            self._remember(key)
            attempt = self.active.get(key)
        if attempt:
            self._drop(key, attempt, 'cancelled')
        return {'cancelled': True}

    def _run(self, key, attempt, fn):
        try:
            return fn()
        except Exception as exc:
            if isinstance(exc, GatewayError):
                code = exc.code
            elif attempt.cancelled.is_set():
                code = 'cancelled'
            elif isinstance(exc, socket.gaierror):
                code = 'dns_temporary' if exc.errno == socket.EAI_AGAIN else 'dns'
            elif isinstance(exc, ConnectionRefusedError):
                code = 'connection_refused'
            elif isinstance(exc, TimeoutError):
                code = attempt.timeout_code
            elif isinstance(exc, (http.client.RemoteDisconnected, http.client.IncompleteRead, OSError)):
                code = 'connection' if attempt.delivery == 'not_sent' else 'disconnected'
            else:
                code = 'invalid_response'
            if time.monotonic() >= attempt.deadline:
                code = 'total_timeout'
            self._drop(key, attempt, code, exc)
            raise attempt.failure(code) from None

    def open(self, packet):
        data = validate(packet)
        key = packet['attemptId']
        attempt = Attempt(self.store, packet, **self.limits)
        with self.lock:
            require(key not in self.recent or time.monotonic() - self.recent[key] > 60, 'closed')
            require(key not in self.active and len(self.active) < 64, 'attempt_busy')
            self.active[key] = attempt
            try:
                attempt.diagnostic_id = diagnostics.begin(self.scope, self.bridge, packet, attempt.limits)
            except Exception:
                pass
            attempt.timer = threading.Timer(max(0, attempt.deadline - time.monotonic()), self._drop,
                                            (key, attempt, 'total_timeout'))
            attempt.timer.daemon = True
            attempt.timer.start()
        return self._run(key, attempt, lambda: attempt.open(data))

    def read(self, key):
        with self.lock:
            attempt = self.active.get(key)
        if not attempt:
            raise GatewayError('closed', 'possibly_sent')
        result = self._run(key, attempt, attempt.read)
        if result.get('done'):
            self._drop(key, attempt)
        return result
