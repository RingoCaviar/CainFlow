"""Bounded process-local model traces. Never retain request/response objects."""
import hashlib
import http.client
import os
import re
import ssl
import threading
import time
import uuid
from collections import OrderedDict
from datetime import datetime, timezone

from backend.services.model_credentials import require

_SALT = os.urandom(32)
_UPSTREAM = re.compile(r'(?:req(?:uest)?[-_][A-Za-z0-9_-]{6,96}|[0-9a-fA-F]{16,64}|'
                       r'[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}|[0-9]{14}[A-Za-z0-9]{8,64})')
_NETWORK_ERRORS = frozenset('dns dns_temporary connection_refused connection connect_timeout first_byte_timeout '
                            'idle_timeout total_timeout disconnected invalid_response'.split())
_GATEWAY_ERRORS = frozenset('redirect_denied sensitive_response unauthorized revoked invalid_target '
                            'unsupported_idempotency protection_failed protection_unavailable'.split())
_ERRORS = _NETWORK_ERRORS | _GATEWAY_ERRORS | {'cancelled'}
_PARSE_ERRORS = frozenset('missing_terminal incomplete_event invalid_json invalid_response stream_required '
                          'provider_error unknown_format'.split())


def _error_source(row):
    result = row['result']
    if result in ('rate_limited', 'http_error'):
        return 'upstream'
    if result == 'parse_failed':
        return 'upstream' if row['parse'].get('code') == 'provider_error' else 'parse'
    if result == 'save_failed':
        return 'save'
    if result in _GATEWAY_ERRORS:
        return 'gateway'
    if result in _NETWORK_ERRORS:
        return 'transport'
    return None


def _alias(value):
    return hashlib.blake2s(value.encode(), key=_SALT, digest_size=10).hexdigest()


def _reason(exc):
    for kind, name in ((http.client.RemoteDisconnected, 'remote_eof'),
                       (http.client.IncompleteRead, 'incomplete_read'),
                       (ConnectionResetError, 'reset'), (ssl.SSLError, 'tls'),
                       (BrokenPipeError, 'broken_pipe')):
        if isinstance(exc, kind):
            return name
    return None


def _upstream(response, secrets):
    for key in ('x-request-id', 'x-tt-logid'):
        value = response.getheader(key)
        if (value and len(value) <= 110 and _UPSTREAM.fullmatch(value)
                and not re.search('bearer|token|secret|api[-_]?key|sk[-_]', value, re.I)
                and not any(s in value.encode() for s in secrets)):
            return value
    return None


class RequestDiagnostics:
    def __init__(self, capacity=100):
        self.capacity = capacity
        self.rows = OrderedDict()
        self.lock = threading.Lock()

    def begin(self, scope, bridge, packet, limits):
        key = uuid.uuid4().hex
        fields = ('executionId', 'requestId', 'attemptId', 'providerId', 'deploymentId', 'endpointId', 'protocolId')
        row = {name: _alias(packet[name]) for name in fields}
        if packet['responseMode'] == 'bytes' and packet['body'].get('taskId'):
            row['taskId'] = _alias(row['providerId'] + row['deploymentId'] + row['protocolId'] + packet['body']['taskId'])
        row.update(startedAt=datetime.now(timezone.utc).isoformat(), bridge=bridge,
                   operation=packet['body']['operation'] if packet['responseMode'] == 'bytes' else 'chat',
                   mode=packet['responseMode'], phase='connect', transport='pending', status=None,
                   upstreamId=None, delivery='not_sent', partial=False, receivedBytes=None, parse=None, save=None,
                   limitsMs={'connect': round(limits['connect'] * 1000), 'headers': round(limits['first_byte'] * 1000),
                             'idle': round(limits['idle'] * 1000), 'total': min(packet['timeoutMs'], 1800000)},
                   durationsMs=dict.fromkeys(('connect', 'send', 'headers', 'receive')))
        with self.lock:
            # Count only attempts observed for this request in the bounded trace.
            row['attemptNumber'] = 1 + next((other['attemptNumber'] for _, other, _ in reversed(self.rows.values())
                                            if other['executionId'] == row['executionId']
                                            and other['requestId'] == row['requestId']), 0)
            self.rows[key] = (scope, row, time.monotonic())
            if len(self.rows) > self.capacity:
                self.rows.popitem(last=False)
        return key

    def transition(self, key, attempt, phase=None, code=None, exc=None):
        with self.lock:
            if key not in self.rows:
                return
            scope, row, started = self.rows[key]
            if row['transport'] != 'pending':
                return
            now = time.monotonic()
            row['durationsMs'][row['phase']] = round((now - started) * 1000)
            row.update(delivery=attempt.delivery, partial=attempt.partial)
            if row['phase'] == 'receive':
                row['receivedBytes'] = attempt.received_bytes
            if phase:
                self.rows[key] = (scope, row, now)
                row['phase'] = phase
                if phase == 'receive':
                    row['status'] = attempt.response.status
                    row['upstreamId'] = _upstream(attempt.response, attempt.secrets)
                return
            row['transport'] = code if code in _ERRORS else ('failed' if code else 'ok')
            row['reason'] = _reason(exc)
            number = getattr(exc, 'winerror', None) or getattr(exc, 'errno', None)
            if type(number) is int:
                row['osError'] = number

    def mark(self, scope, data):
        require(set(data) - {'code'} == {'diagnosticId', 'stage', 'ms', 'outcome'})
        key, stage, ms, outcome = (data[k] for k in ('diagnosticId', 'stage', 'ms', 'outcome'))
        code = data.get('code')
        if 'code' in data:
            require(stage == 'parse' and outcome == 'failed' and isinstance(code, str) and code in _PARSE_ERRORS)
        require(isinstance(key, str) and stage in ('parse', 'save') and type(ms) is int and 0 <= ms <= 3600000
                and outcome in ('ok', 'failed', 'cancelled'))
        with self.lock:
            if key not in self.rows:
                return False
            owner, row, _ = self.rows[key]
            require(owner is scope, 'unauthorized')
            # One request may deliver multiple images. Preserve any earlier failure.
            previous = row[stage]
            if previous:
                ms += previous['ms']
                if previous['outcome'] == 'failed' or outcome == 'ok':
                    outcome = previous['outcome']
                    code = previous.get('code')
            row[stage] = {'ms': ms, 'outcome': outcome}
            if code:
                row[stage]['code'] = code
            return True

    def report(self):
        with self.lock:
            rows = [dict(row, durationsMs=row['durationsMs'].copy()) for _, row, _ in self.rows.values()]
        for row in rows:
            status = row['status']
            result = row['transport']
            if status and status >= 400:
                result = 'rate_limited' if status == 429 else 'http_error'
            elif result in ('ok', 'cancelled'):
                # A saved partial member cannot prove that its stream ended normally.
                for stage in ('parse', 'save'):
                    if row[stage]:
                        outcome = row[stage]['outcome']
                        if result == 'cancelled' and stage == 'save' and outcome == 'ok':
                            continue
                        result = stage + '_failed' if outcome == 'failed' else outcome
                        if result != 'ok':
                            break
                # A terminal stream frame can close the reader before HTTP EOF.
                if row['transport'] == 'cancelled' and row['parse'] and result != 'cancelled':
                    row['transport'] = 'reader_closed'
            row['result'] = result
            row['errorSource'] = _error_source(row)
            row['billingRisk'] = ('not_sent' if row['delivery'] == 'not_sent' else
                                  'possible' if row['operation'] in ('chat', 'create') else 'unknown')
        return {'version': 1, 'capacity': self.capacity, 'attempts': rows}

    def clear(self):
        with self.lock:
            self.rows.clear()


diagnostics = RequestDiagnostics()
