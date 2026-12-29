import base64
import json
import os
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from backend.services.model_credentials import CredentialStore, GatewayError
from backend.services.model_gateway import ModelGateway
from backend.services.model_diagnostics import diagnostics


class Upstream(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, *_):
        pass

    def do_POST(self):
        self.close_connection = True
        self.server.last_body = self.rfile.read(int(self.headers.get('content-length', '0')))
        self.server.last_method = self.command
        self.server.seen.append((self.path, self.headers))
        path = self.path.split('?')[0]
        if path == '/slow':
            time.sleep(.3)
            return
        if path == '/disconnect':
            self.close_connection = True
            return
        body = b'{"ok":true}'
        if path == '/chat':
            body = b'{"choices":[{"message":{"content":"done"},"finish_reason":"stop"}],"usage":{"total_tokens":7}}'
        if path == '/echo':
            body = b'prefix-demo-private-key'
        if path == '/large':
            body = b'x' * 100000
        self.send_response({'/redirect': 302, '/limited': 429}.get(path, 200))
        if path == '/limited':
            self.send_header('X-Request-Id', 'req_0123456789')
        if path == '/ok':
            self.send_header('X-Request-Id', 'req_demo-private-key')
            self.send_header('X-Tt-Logid', 'https://example.invalid/private')
        self.send_header('Location', '/other')
        self.send_header('Connection', 'close')
        self.send_header('Content-Type', 'application/json')
        self.send_header('Set-Cookie', 'demo-private-key')
        if path == '/upload':
            self.send_header('X-Request-Id', 'upstream-42')
            self.send_header('X-Tt-Logid', 'echo-demo-private-key')
        self.send_header('Content-Length', str(len(body) + (4 if path == '/short' else 0)))
        self.end_headers()
        if path == '/idle':
            time.sleep(.4)
            self.close_connection = True
            return
        if path == '/echo':
            self.wfile.write(body[:12])
            self.wfile.flush()
            time.sleep(.03)
            body = body[12:]
        self.wfile.write(body)
        if path == '/short':
            self.close_connection = True


    do_GET = do_POST
    do_OPTIONS = do_POST


class GatewayTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(('127.0.0.1', 0), Upstream)
        cls.server.seen = []
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()
        cls.addClassCleanup(cls.server.server_close)
        cls.addClassCleanup(cls.server.shutdown)

    def setUp(self):
        diagnostics.clear()
        self.addCleanup(diagnostics.clear)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / 'test.db'
        self.store = CredentialStore(self.path)
        self.gateway = ModelGateway(self.store, first=.12, idle=.12)
        self.addCleanup(lambda: [self.gateway.cancel(k) for k in list(self.gateway.active)])
        self.enterContext(patch('backend.services.model_gateway.resolve_upstream_proxy', return_value=(False, '', '')))
        if sys.platform == 'darwin':
            from backend.services import mac_credentials
            import ctypes as ct
            service = b'CainFlow.test.' + os.urandom(16).hex().encode()
            self.enterContext(patch.object(mac_credentials, 'SERVICE', service))
            def cleanup():
                security = ct.CDLL('/System/Library/Frameworks/Security.framework/Security')
                item = ct.c_void_p()
                account = mac_credentials.ACCOUNT
                status = security.SecKeychainFindGenericPassword(
                    None, len(service), service, len(account), account, None, None, ct.byref(item))
                if status == 0:
                    self.assertEqual(security.SecKeychainItemDelete(item), 0)
                    ct.CDLL('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation').CFRelease(item)
            self.addCleanup(cleanup)
        elif os.name != 'nt':
            # Simulate an OS keystore on non-Windows test hosts.
            values = {}
            def protect(value, decrypt=False):
                if decrypt:
                    return values[value]
                key = os.urandom(24)
                values[key] = value
                return key
            self.enterContext(patch('backend.services.model_credentials._protect', protect))
        self.base = 'http://127.0.0.1:' + str(self.server.server_port)
        self.target = dict(deploymentId='d', providerId='p', endpointId='e', protocolId='chat')
        self.packet = dict(self.target, attemptId='a', executionId='x', requestId='r', generation=1,
                           method='POST', timeoutMs=2000, body={}, responseMode='json')
        self.server.seen.clear()

    def grant(self, path='/ok', kind='bearer', **kwargs):
        self.packet['attemptId'] = 'a-' + str(self.packet.get('authorizationVersion', 0))
        auth = {'type': kind}
        if kind != 'none':
            auth['value'] = 'demo-private-key'
        if kind in ('header', 'query'):
            auth['name'] = 'X-Key'
        target = dict(self.target, url=self.base + path, auth=auth, **kwargs)
        self.packet['authorizationVersion'] = self.store.prepare(target, self.packet.get('authorizationVersion', 0))

    def consume(self):
        data = b''
        while True:
            result = self.gateway.read(self.packet['attemptId'])
            if result.get('done'):
                return data
            data += base64.b64decode(result['chunk'])

    @unittest.skipUnless(sys.platform == 'darwin', 'macOS Keychain')
    def test_keychain_integrity_and_unavailable(self):
        from backend.services.model_credentials import _protect
        payload = _protect(b'private')
        self.assertNotIn(b'private', payload)
        self.assertEqual(_protect(payload, True), b'private')
        with self.assertRaisesRegex(GatewayError, 'protection_failed'):
            _protect(payload[1:], True)
        with patch('backend.services.mac_credentials._key', side_effect=OSError):
            with self.assertRaisesRegex(GatewayError, 'protection_unavailable'):
                self.store.stage_migration('p', [], 'private')
        self.assertNotIn(b'private', self.path.read_bytes())

    def test_cutover_replay_isolated_errors_and_protected_recovery(self):
        target = dict(self.target, url=self.base + '/ok', operation='chat', authMethod='bearer')
        del target['providerId']
        targets = [target, dict(target, endpointId='bad', url='file:///invalid')]
        staged = self.store.stage_migration('p', targets, 'secret-key')
        self.assertEqual(staged[1], {'error': 'invalid_target'})
        reopened = CredentialStore(self.path)
        self.assertEqual(reopened.stage_migration('p', targets, ''), staged)
        self.assertNotIn(b'secret-key', self.path.read_bytes())
        with self.assertRaises(GatewayError):
            reopened.stage_migration('p', [dict(target, url=self.base + '/other')], '')
        self.assertEqual(reopened.status('d', 'e')['version'], staged[0]['version'])
        self.assertFalse(self.server.seen)

    def test_object_storage_persists_without_returning_secrets_and_limits_signed_urls(self):
        from backend.routes.model_routes import ModelChannel
        from backend.services.object_storage_credentials import _presign
        from datetime import datetime, timezone
        from urllib.parse import parse_qs, urlsplit

        def request(channel, operation, **kwargs):
            return channel(dict(action='objectStorage', data=dict(providerId='p', site='https://model.invalid',
                                                                  operation=operation, **kwargs)))

        channel = ModelChannel(store=self.store)
        config = dict(endpoint='https://s3.amazonaws.com', region='us-east-1', bucket='examplebucket',
                      prefix='', virtual=True, files=True, ttl=1440)
        secret = dict(accessKey='AKIAIOSFODNN7EXAMPLE', secretKey='wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', token='')
        now = datetime(2013, 5, 24, tzinfo=timezone.utc)
        signature = parse_qs(urlsplit(_presign(config, secret, 'GET', 'test.txt', now)).query)['X-Amz-Signature'][0]
        self.assertEqual(signature, 'aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404')
        saved = request(channel, 'save', config=config, secret=secret)['result']
        self.assertNotIn('secret', saved)
        self.assertNotIn(secret['secretKey'].encode(), self.path.read_bytes())
        restored = ModelChannel(store=CredentialStore(self.path))
        self.assertEqual(request(restored, 'read')['result'], saved)
        self.assertIn('error', request(ModelChannel(providers={'p'}, store=self.store), 'read'))
        version = saved['version']
        self.assertIn('error', request(restored, 'save', config={**config, 'endpoint': 'https://other.invalid'}, version=version))
        name = 'f' * 64 + '.mp4'
        for method, path in [('DELETE', name), ('GET', '../secret')]:
            self.assertIn('error', request(restored, 'sign', version=version, method=method, name=path))
        signed = request(restored, 'sign', version=version, method='PUT', name=name)['result']
        self.assertTrue(signed.startswith('https://examplebucket.s3.amazonaws.com/' + name + '?'))
        self.assertNotIn(secret['secretKey'], signed)
        updated = request(restored, 'save', config=config, secret={**secret, 'token': 'temporary'})['result']
        self.assertTrue(updated['temporary'])
        self.assertIn('error', request(channel, 'sign', version=version, method='GET', name=name))
        self.assertIn('error', request(channel, 'forget', version=version))
        forgotten = request(channel, 'forget', version=updated['version'])['result']
        self.assertFalse(forgotten['ready'])
        self.assertEqual(forgotten['config'], config)
        self.assertIn('error', request(channel, 'sign', version=forgotten['version'], method='GET', name=name))
        request(channel, 'remove')
        self.assertIsNone(request(restored, 'read')['result'])

    def test_confirmed_catalog_grant_requires_current_provider_version_and_origin(self):
        catalog = dict(self.target, url=self.base + '/models', operation='models', authMethod='bearer')
        del catalog['providerId']
        version = self.store.stage_migration('p', [catalog], 'secret-key')[0]['version']
        chat = dict(catalog, endpointId='chat', url=self.base + '/chat', operation='chat')

        def extend(provider='p', target=chat, expected=version):
            return self.store.stage_migration(provider, [catalog, target], '', confirmed_catalog_version=expected)

        for change in [dict(provider='other'), dict(expected=version + 1),
                       dict(target=dict(chat, url='https://other.example/chat'))]:
            with self.assertRaisesRegex(GatewayError, 'reauthorization_required'):
                extend(**change)
        self.assertFalse(self.store.status('d', 'chat')['authorized'])
        with self.assertRaisesRegex(GatewayError, 'invalid_target'):
            self.store.stage_migration('p', [catalog, dict(chat, url='file:///invalid')],
                                       'replacement', replace=True, strict=True)
        self.assertEqual(self.store.status('d', 'e')['version'], version)
        self.assertIn('version', extend()[1])
        self.store.revoke('d', 'e', version)
        with self.assertRaisesRegex(GatewayError, 'reauthorization_required'):
            extend()
        self.assertFalse(self.server.seen)

    def test_protocol_round_trip_creates_a_fresh_grant_only_after_intentional_removal(self):
        catalog = dict(self.target, url=self.base + '/models', operation='models', authMethod='bearer')
        del catalog['providerId']
        chat = dict(catalog, endpointId='chat', url=self.base + '/chat', operation='chat')
        other = dict(chat, endpointId='responses', url=self.base + '/responses')
        base, first = self.store.stage_migration('p', [catalog, chat], 'old-key')

        def select(target):
            return self.store.stage_migration('p', [catalog, target], '', strict=True,
                                              confirmed_catalog_version=base['version'])[1]['version']
        select(other)
        self.assertFalse(self.store.status('d', 'chat')['authorized'])
        current = select(chat)
        self.assertGreater(current, first['version'])
        self.assertFalse(self.store.status('d', 'responses')['authorized'])
        self.store.revoke('d', 'chat', current)
        with self.assertRaises(GatewayError):
            select(chat)

    def test_removing_a_legacy_binding_does_not_revoke_the_other_site(self):
        import sqlite3
        from backend.services.model_credentials import apply_session_grants
        target = dict(self.target, url=self.base + '/chat', operation='chat', authMethod='bearer')
        del target['providerId']
        for pid in ['a', 'b']:
            self.store.stage_migration(pid, [dict(target, deploymentId=pid)], 'fixture-' + pid)

        def session(ids):
            return {'providers': [{'id': pid} for pid in ['a', 'b']],
                    'models': [{'id': 'shared', 'modelApi': {'bindings': {pid: {'deploymentId': pid} for pid in ids}}}],
                    'modelMigration': {'removed': [json.dumps([pid, 'shared'], separators=(',', ':'))
                                                   for pid in ['a', 'b'] if pid not in ids]}}
        db = sqlite3.connect(':memory:')
        try:
            db.execute('BEGIN IMMEDIATE')
            apply_session_grants(db, self.store.path, session(['a', 'b']), session(['b']))
            db.commit()
        finally:
            db.close()
        self.assertFalse(self.store.status('a', 'e')['authorized'])
        self.assertTrue(self.store.status('b', 'e')['authorized'])
        db = sqlite3.connect(':memory:')
        try:
            db.execute('BEGIN IMMEDIATE')
            apply_session_grants(db, self.store.path, session(['b']), session([]))
            db.commit()
        finally:
            db.close()
        self.assertFalse(self.store.status('b', 'e')['authorized'])

    def test_session_commit_and_replacement_grants_roll_back_together(self):
        import sqlite3
        from backend.services.model_credentials import apply_session_grants
        catalog = dict(self.target, url=self.base + '/models', operation='models', authMethod='bearer')
        del catalog['providerId']
        old = self.store.stage_migration('p', [catalog], 'old-key')[0]['version']
        staged = self.store.stage_migration('p', [catalog], 'new-key', replace=True,
                                             strict=True, session_id='session-test')
        self.assertEqual(self.store.catalog_secret('p', catalog, old), 'old-key')
        next_session = {'providers': [{'id': 'p', 'modelAccess': {'revision': 'session-test'}}]}
        for commit in [False, True]:
            db = sqlite3.connect(':memory:')
            try:
                db.execute('BEGIN IMMEDIATE')
                apply_session_grants(db, self.store.path, {}, next_session)
                if commit:
                    db.commit()
                else:
                    db.rollback()
                    self.assertEqual(self.store.catalog_secret('p', catalog, old), 'old-key')
            finally:
                db.close()
        self.assertEqual(self.store.catalog_secret('p', catalog, staged[0]['version']), 'new-key')
        with self.assertRaises(GatewayError):
            self.store.catalog_secret('p', catalog, old)

    def test_only_desktop_can_reveal_current_catalog_key(self):
        from backend.routes.model_routes import ModelChannel
        catalog = dict(self.target, url=self.base + '/models', operation='models', authMethod='bearer')
        del catalog['providerId']
        version = self.store.stage_migration('p', [catalog], 'fixture-key')[0]['version']
        frame = {'action': 'revealProviderKey', 'data': {
            'providerId': 'p', 'catalog': catalog, 'version': version}}
        desktop = ModelChannel(store=self.store)
        worker = ModelChannel(providers={'p'}, store=self.store)
        self.assertEqual(worker(frame)['error']['code'], 'unauthorized')
        self.assertEqual(desktop(frame), {'result': 'fixture-key'})
        self.assertNotIn('fixture-key', json.dumps(self.store.status('d', 'e')))
        changed = dict(catalog, url=self.base + '/v2/models', endpointId='new')
        self.store.stage_migration('p', [changed], 'new-key', replace=True, strict=True)
        self.assertIn('error', desktop(frame))
        self.assertFalse(self.store.status('d', 'e')['authorized'])

    def test_migration_rolls_back_on_interrupt_and_cannot_revive_revocations(self):
        target = dict(self.target, url=self.base + '/ok', operation='chat', authMethod='bearer')
        del target['providerId']
        with self.assertRaises(GatewayError):
            self.store.stage_migration('p', [target, target], 'secret-key')
        self.assertFalse(self.store.status('d', 'e')['authorized'])
        staged = self.store.stage_migration('p', [target], 'secret-key')
        self.store.revoke('d', 'e', staged[0]['version'])
        self.assertEqual(self.store.stage_migration('p', [target], ''), [{'error': 'reauthorization_required'}])
        self.assertFalse(self.store.status('d', 'e')['authorized'])
        self.assertFalse(self.server.seen)

    def test_first_byte_budget_is_bounded_and_never_sent_upstream(self):
        from backend.services.model_gateway import Attempt, validate
        self.grant('/ok', operation='create')
        self.packet.update(responseMode='bytes', body={'operation': 'create', 'json': {'n': 1}}, timeoutMs=300000)
        self.assertEqual(60, Attempt(self.store, self.packet).limits['first_byte'])
        self.packet['firstByteTimeoutMs'] = 180000
        longer = Attempt(self.store, self.packet)
        self.assertEqual({'connect': 15, 'first_byte': 180, 'idle': 45}, longer.limits)
        self.assertEqual(180, longer._timeout('first_byte'))
        limited = Attempt(self.store, dict(self.packet, timeoutMs=3000))
        self.assertLessEqual(limited._timeout('first_byte'), 3)
        self.assertEqual('total_timeout', limited.timeout_code)
        self.gateway.open(self.packet)
        self.assertEqual(.12, self.gateway.active[self.packet['attemptId']].limits['first_byte'])
        self.assertEqual(self.consume(), b'{"ok":true}')
        self.assertEqual({'n': 1}, json.loads(self.server.last_body))
        for value in (True, 0, -1, 180001, '180000', 1.5, None):
            with self.assertRaises(GatewayError):
                validate(dict(self.packet, firstByteTimeoutMs=value))
        for mode, body in [('json', {}), ('events', {}), ('bytes', {'operation': 'upload', 'json': {}})]:
            with self.assertRaises(GatewayError):
                validate(dict(self.packet, responseMode=mode, body=body))

    def test_bound_media_and_settings_operations(self):
        form = b'--abc\r\nContent-Disposition: form-data; name="file"\r\n\r\n\xff\r\n--abc--\r\n'
        for operation, method, path, args in [
            ('models', 'GET', '/models', {'pageToken': 'a&b'}),
            ('create', 'POST', '/upload', {'multipart': base64.b64encode(form).decode(),
                                          'contentType': 'multipart/form-data; boundary=abc'}),
            ('upload', 'POST', '/files', {'json': {'data': 'YWJj'}}),
            ('poll', 'GET', '/videos/{taskId}', {'taskId': 'job-1'}),
            ('download', 'GET', '/videos/{taskId}/content', {'taskId': 'job-1'})
        ]:
            self.grant(path, operation=operation)
            self.packet.update(method=method, responseMode='bytes', body=dict(operation=operation, **args))
            opened = self.gateway.open(self.packet)
            self.assertEqual(opened['status'], 200)
            if operation == 'create':
                self.assertEqual(opened['headers']['x-request-id'], 'upstream-42')
                self.assertNotIn('x-tt-logid', opened['headers'])
            self.assertEqual(self.consume(), b'{"ok":true}')
            actual, headers = self.server.seen[-1]
            self.assertEqual(self.server.last_method, method)
            self.assertEqual(actual, '/models?pageToken=a%26b' if operation == 'models' else path.replace('{taskId}', 'job-1'))
            self.assertEqual(headers['Authorization'], 'Bearer demo-private-key')
            if operation == 'create':
                self.assertEqual(self.server.last_body, form)
                self.assertEqual(headers['Content-Type'], args['contentType'])
        for i, body in enumerate([dict(operation='poll', taskId='j'), dict(operation='download', taskId='../j'),
                                  dict(operation='download', url='https://invalid.test')]):
            with self.assertRaises(GatewayError):
                self.gateway.open(dict(self.packet, attemptId='bad-' + str(i), body=body))
        with self.assertRaises(GatewayError):
            self.grant('/test', operation='protocol-test')
        with self.assertRaises(GatewayError):
            self.gateway.open(dict(self.packet, method='OPTIONS', attemptId='retired', body={'operation': 'protocol-test'}))
        self.assertEqual(len(self.server.seen), 5)

    def test_media_report_links_only_scoped_tasks_and_never_records_input(self):
        for index, (operation, task) in enumerate([
                ('create', None), ('poll', 'private-first'), ('download', 'private-first'),
                ('poll', 'private-second'), ('poll', 'private-first')]):
            if index == 4:
                self.target['protocolId'] = self.packet['protocolId'] = 'other-protocol'
            self.grant('/media/{taskId}' if task else '/media', kind='query', operation=operation)
            payload = {'taskId': task} if task else {'json': {'image': 'data:image/png;base64,cHJpdmF0ZQ=='}}
            self.packet.update(method='GET' if task else 'POST', requestId=f'media-{index}', responseMode='bytes',
                               body=dict(operation=operation, **payload))
            self.gateway.open(self.packet)
            self.consume()
        rows = diagnostics.report()['attempts']
        self.assertEqual(len({row['executionId'] for row in rows}), 1)
        self.assertEqual(len({row['requestId'] for row in rows}), 5)
        self.assertEqual(len({row['attemptId'] for row in rows}), 5)
        self.assertNotIn('taskId', rows[0])
        self.assertEqual(rows[1]['taskId'], rows[2]['taskId'])
        self.assertNotEqual(rows[1]['taskId'], rows[3]['taskId'])
        self.assertNotEqual(rows[1]['taskId'], rows[4]['taskId'])
        self.assertNotRegex(json.dumps(rows), 'private|cHJpdmF0ZQ|X-Key')
        self.assertEqual(len(self.server.seen), 5)

    def test_auth_methods_encrypted_readback_and_response_allowlist(self):
        for kind in ('bearer', 'header', 'query', 'none'):
            self.grant(kind=kind, headers={'X-Region': 'demo-static'})
            opened = self.gateway.open(self.packet.copy())
            self.assertEqual(opened['status'], 200)
            self.assertEqual(opened['headers']['content-type'], 'application/json')
            self.assertEqual(set(opened['headers']), {'date', 'content-type'})
            self.assertEqual(self.consume(), b'{"ok":true}')
            path, headers = self.server.seen[-1]
            self.assertEqual(headers['X-Region'], 'demo-static')
            self.assertEqual(headers.get('Authorization'), 'Bearer demo-private-key' if kind == 'bearer' else None)
            self.assertEqual(headers.get('X-Key'), 'demo-private-key' if kind == 'header' else None)
            self.assertEqual('X-Key=demo-private-key' in path, kind == 'query')
        self.assertNotIn(b'demo-private-key', self.path.read_bytes())
        self.assertNotIn('demo-private-key', json.dumps(self.store.status('d', 'e')))

    def test_poll_revocation_after_submission_prevents_resume_request(self):
        self.grant('/jobs/{taskId}', operation='poll')
        self.packet.update(method='GET', responseMode='bytes', body={'operation': 'poll', 'taskId': 'job-1'})
        self.gateway.open(self.packet)
        self.consume()
        self.store.revoke('d', 'e', self.packet['authorizationVersion'])
        with self.assertRaisesRegex(GatewayError, 'revoked'):
            self.gateway.open(dict(self.packet, attemptId='resume'))
        self.assertEqual([row[0] for row in self.server.seen], ['/jobs/job-1'])

    def test_stale_target_revocation_and_failed_replacement(self):
        self.grant()
        old = self.packet.copy()
        with patch('backend.services.model_credentials._protect', side_effect=GatewayError('storage_failed')):
            with self.assertRaises(GatewayError):
                self.grant('/other')
        self.assertEqual(self.store.authorize(old)['url'], self.base + '/ok')
        self.grant('/new')
        for bad in (old, dict(self.packet, url=self.base), dict(self.packet, providerId='other', attemptId='other')):
            with self.assertRaises(GatewayError):
                self.gateway.open(bad)
        self.assertFalse(self.server.seen)
        self.gateway.open(self.packet)
        self.store.revoke('d', 'e', self.packet['authorizationVersion'])
        with self.assertRaisesRegex(GatewayError, 'revoked'):
            self.gateway.read(self.packet['attemptId'])
        with self.assertRaisesRegex(GatewayError, 'revoked'):
            self.gateway.open(dict(self.packet, attemptId='new-attempt'))
        row = diagnostics.report()['attempts'][-1]
        self.assertEqual((row['result'], row['errorSource'], row['delivery']), ('revoked', 'gateway', 'not_sent'))
        self.assertFalse(self.gateway.active)

    def test_diagnostics_redaction_limits_and_best_effort(self):
        self.grant()
        self.packet.update(executionId='private-prompt', requestId='secret-url',
                           body={'prompt': 'private-prompt', 'file': 'private-attachment'})
        self.gateway.open(self.packet)
        self.consume()
        self.grant('/limited')
        self.gateway.open(self.packet)
        self.consume()
        first, second = diagnostics.report()['attempts']
        self.assertEqual(first['result'], 'ok')
        self.assertEqual(first['receivedBytes'], len(b'{"ok":true}'))
        self.assertEqual(first['limitsMs']['headers'], 120)
        self.assertEqual(first['executionId'], second['executionId'])
        self.assertEqual(first['requestId'], second['requestId'])
        self.assertEqual([first['attemptNumber'], second['attemptNumber']], [1, 2])
        self.assertNotEqual(first['attemptId'], second['attemptId'])
        self.assertTrue(all(isinstance(ms, int) for ms in first['durationsMs'].values()))
        self.assertIsNone(first['parse'])
        self.assertIsNone(first['save'])
        self.assertIsNone(first['upstreamId'])
        self.assertEqual(second['upstreamId'], 'req_0123456789')
        self.assertEqual(second['result'], 'rate_limited')
        self.assertEqual(second['status'], 429)
        self.assertEqual(second['billingRisk'], 'possible')
        for secret in ['private', 'secret-url', 'https:', self.base, 'Set-Cookie', 'Location', 'Authorization']:
            self.assertNotIn(secret, json.dumps(diagnostics.report()))
        with patch.object(diagnostics, 'begin', side_effect=RuntimeError('private')):
            self.grant()
            self.assertNotIn('diagnosticId', self.gateway.open(self.packet))
            self.assertEqual(self.consume(), b'{"ok":true}')
        with patch.object(diagnostics, 'transition', side_effect=RuntimeError('private')):
            self.grant()
            self.gateway.open(self.packet)
            self.assertEqual(self.consume(), b'{"ok":true}')
        for _ in range(105):
            diagnostics.begin(None, 'http', self.packet, {'connect': 15, 'first_byte': 60, 'idle': 45})
        self.assertEqual(len(diagnostics.report()['attempts']), 100)

    def test_diagnostics_connection_and_cancellation(self):
        self.grant()
        with patch('backend.services.model_gateway._connection', side_effect=ConnectionRefusedError(111, 'private')):
            with self.assertRaises(GatewayError):
                self.gateway.open(self.packet)
        row = diagnostics.report()['attempts'][0]
        self.assertEqual(row['phase'], 'connect')
        self.assertEqual(row['result'], 'connection_refused')
        self.assertEqual(row['errorSource'], 'transport')
        self.assertEqual(row['delivery'], 'not_sent')
        self.assertIsNone(row['durationsMs']['headers'])
        self.assertNotIn('private', str(row))
        self.grant()
        self.gateway.open(self.packet)
        self.gateway.cancel(self.packet['attemptId'])
        self.assertEqual(diagnostics.report()['attempts'][-1]['result'], 'cancelled')
        self.assertIsNone(diagnostics.report()['attempts'][-1]['errorSource'])

    def test_timing_disconnect_redirect_and_split_secret(self):
        for path, code in [('/slow', 'first_byte_timeout'), ('/disconnect', 'disconnected'),
                           ('/short', 'disconnected'), ('/idle', 'idle_timeout'),
                           ('/redirect', 'redirect_denied'), ('/echo', 'sensitive_response')]:
            with self.subTest(path=path):
                self.grant(path)
                with self.assertRaisesRegex(GatewayError, code) as caught:
                    self.gateway.open(self.packet)
                    self.consume()
                self.assertNotIn('demo-private-key', str(caught.exception))
                row = diagnostics.report()['attempts'][-1]
                self.assertEqual(row['result'], code)
                if path in ('/slow', '/disconnect'):
                    self.assertEqual(row['phase'], 'headers')
                    self.assertEqual(row['delivery'], 'possibly_sent')
                    self.assertIsNone(row['durationsMs']['receive'])
                    self.assertEqual(row['billingRisk'], 'possible')
                else:
                    self.assertEqual(row['phase'], 'receive')
                self.assertFalse(self.gateway.active)
        self.assertEqual(len(self.server.seen), 6)

    def test_header_restrictions_and_no_send_on_invalid_request(self):
        for key in ('Host', 'Authorization', 'Transfer-Encoding', 'Proxy-Authorization', 'Bad\nHeader'):
            with self.assertRaises(GatewayError):
                self.grant(headers={key: 'invalid'})
        self.grant()
        with self.assertRaises(GatewayError):
            self.gateway.open(dict(self.packet, headers={'Authorization': 'override'}))
        self.assertFalse(self.server.seen)

    def test_idempotency_requires_a_backend_grant_and_survives_an_attempt_change(self):
        self.grant()
        self.packet['idempotencyKey'] = 'stable-key'
        with self.assertRaisesRegex(GatewayError, 'unsupported_idempotency'):
            self.gateway.open(self.packet)
        self.assertFalse(self.server.seen)
        self.grant(idempotency=True)
        for attempt in ('first', 'second'):
            self.packet['attemptId'] = attempt
            self.gateway.open(self.packet.copy())
            self.consume()
        self.assertEqual([headers['Idempotency-Key'] for _, headers in self.server.seen], ['stable-key'] * 2)
