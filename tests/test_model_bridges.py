import base64
import http.client
import json
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from http.server import ThreadingHTTPServer
from io import BytesIO
from unittest.mock import Mock, patch

from backend.handler import ProxyHTTPRequestHandler
from backend.routes.model_routes import ModelChannel, handle_model_post
from backend.services.model_gateway import CHUNK
from tests import test_model_gateway as fixture


class RejectedPostTests(unittest.TestCase):
    def rejected_post(self, payload, *, origin='https://wrong.invalid', extra_headers=()):
        headers = http.client.HTTPMessage()
        headers['Origin'] = origin
        headers['Host'] = '127.0.0.1'
        headers['Content-Type'] = 'application/json'
        headers['Content-Length'] = str(len(payload))
        for name, value in extra_headers:
            headers[name] = value
        handler = Mock(headers=headers, rfile=BytesIO(payload + b'tail'), wfile=BytesIO())
        with patch('backend.routes.model_routes.desktop_channel') as channel:
            handle_model_post(handler)
            channel.assert_not_called()
        self.assertEqual(json.loads(handler.wfile.getvalue())['error']['code'], 'invalid_request')
        self.assertTrue(handler.close_connection)
        return handler.rfile.tell()

    def test_bad_origin_discards_only_the_rejected_frame(self):
        payload = b'{"action":"prepare"}'
        self.assertEqual(self.rejected_post(payload), len(payload))

    def test_rejection_skips_unbounded_or_ambiguous_frames(self):
        self.assertEqual(self.rejected_post(b' ' * 65537), 0)
        for header in [('Content-Length', '2'), ('Transfer-Encoding', 'chunked')]:
            self.assertEqual(self.rejected_post(b'{}', extra_headers=[header]), 0)

    def test_malformed_json_is_not_read_twice(self):
        self.assertEqual(self.rejected_post(b'{', origin='http://127.0.0.1'), 1)


class BridgeTests(unittest.TestCase):
    setUpClass = classmethod(fixture.GatewayTests.setUpClass.__func__)
    setUp = fixture.GatewayTests.setUp
    grant = fixture.GatewayTests.grant

    def test_diagnostic_stages_scoped_to_channel_and_desktop_export(self):
        self.grant()
        desktop, worker = ModelChannel(store=self.store), ModelChannel({'p'}, self.store)
        self.addCleanup(desktop.close)
        self.addCleanup(worker.close)
        report = {'action': 'modelReport', 'data': {}}
        self.assertEqual(worker(report)['error']['code'], 'unauthorized')
        def run(channel):
            key = channel({'action': 'open', 'data': self.packet})['result']['diagnosticId']
            channel({'action': 'cancel', 'data': {'attemptId': self.packet['attemptId']}})
            return key
        with ThreadPoolExecutor(max_workers=2) as pool:
            a, b = pool.map(run, (desktop, worker))
        def mark(channel, key, stage, outcome, **extra):
            return channel({'action': 'diagnosticStage', 'data': dict(diagnosticId=key, stage=stage,
                           outcome=outcome, ms=8, **extra)})
        self.assertEqual(mark(worker, a, 'parse', 'ok')['error']['code'], 'unauthorized')
        self.assertIn('error', mark(worker, b, 'parse', 'ok', message='secret'))
        self.assertIn('error', mark(worker, b, 'parse', 'failed', code='secret'))
        self.assertIn('error', mark(worker, b, 'save', 'failed', code='missing_terminal'))
        self.assertIn('error', mark(worker, b, 'parse', 'secret'))
        self.assertTrue(mark(desktop, a, 'save', 'ok')['result'])
        self.assertTrue(all(row['result'] == 'cancelled' for row in desktop(report)['result']['attempts']))
        self.assertTrue(mark(desktop, a, 'parse', 'ok')['result'])
        http_row = next(row for row in desktop(report)['result']['attempts'] if row['bridge'] == 'http')
        self.assertEqual(http_row['result'], 'ok')
        self.assertTrue(mark(desktop, a, 'save', 'failed')['result'])
        self.assertTrue(mark(worker, b, 'parse', 'failed')['result'])
        rows = {r['bridge']: r for r in desktop(report)['result']['attempts']}
        self.assertEqual(rows['http']['result'], 'save_failed')
        self.assertEqual(rows['http']['errorSource'], 'save')
        self.assertEqual(rows['rpc']['result'], 'parse_failed')
        self.assertIsNone(rows['rpc']['save'])
        self.assertNotIn('secret', str(rows))
        fixture.diagnostics.clear()
        self.assertFalse(mark(desktop, a, 'save', 'ok')['result'])
        self.assertEqual(desktop(report)['result']['attempts'], [])

    def test_legacy_credentials_never_cross_session_or_worker_boundaries(self):
        import tempfile
        from backend.services import canvas_mcp_app_data as app, legacy_model_access as access
        from backend.services.storage_service import StorageError
        from tests.test_storage_service import StorageServiceTests

        source = dict(models=[dict(id='m', taskType='image', providerIds=['p'])], providers=[
            dict(id='p', endpoint='https://media.invalid', apikey='fixture-old-key')
        ])
        with tempfile.TemporaryDirectory() as root:
            storage = StorageServiceTests().make_service(root)
            storage.put_document('session', source)
            with patch('backend.services.storage_service.storage_service', storage), \
                    patch.object(app, '_session', return_value=source), patch.object(app, 'load_protocol_overrides', return_value={}):
                public = access.public_session(source)
                self.assertNotIn('fixture-old-key', json.dumps(public))
                self.assertNotIn('fixture-old-key', json.dumps(app.get_runtime_configuration()))
                storage.put_document('session', public)
                self.assertEqual(storage.get_document('session')['value'], source)
                ref = public['providers'][0]['apikey']
                url = 'https://media.invalid/v1/images/generations'
                headers = {'Authorization': 'Bearer ' + ref}
                self.assertEqual(access.resolve_media_access(url, headers)[1]['Authorization'], 'Bearer fixture-old-key')
                self.assertEqual(access.resolve_media_access(url + '?key=' + ref, {})[0], url + '?key=fixture-old-key')
                self.assertNotIn('fixture-old-key', json.dumps(headers))
                self.assertEqual(access.migration_secret(dict(providerId='p', targets=[dict(url=url)], secret=ref)), 'fixture-old-key')
                for invalid in ('https://other.invalid', 'http://media.invalid', 'https://media.invalid:8443',
                                'https://media.invalid:0', 'https://other.invalid\\@media.invalid'):
                    with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                        access.resolve_media_access(invalid, headers)
                with self.assertRaises(ValueError):
                    access.migration_secret(dict(providerId='x', targets=[dict(url=url)], secret=ref))
                source['providers'][0]['apikey'] = 'rotated'
                storage.put_document('session', source)
                with self.assertRaises(StorageError):
                    storage.put_document('session', public)
                self.assertEqual(storage.get_document('session')['value'], source)
                with self.assertRaises(ValueError):
                    access.resolve_media_access(url, headers)

    def test_retired_model_list_rejects_both_same_origin_and_other_origin(self):
        from backend.routes import settings_routes as route
        from backend.services.legacy_model_access import public_session
        session = dict(providers=[dict(id='p', endpoint='https://provider.invalid', apikey='old-key')])
        public = public_session(session)
        handler = type('Request', (), {'path': '/api/provider_models'})()
        for url in ['https://other.invalid/models', 'https://provider.invalid/models']:
            data = dict(url=url, apikey=public['providers'][0]['apikey'])
            with patch.object(route, 'read_json_body', return_value=data) as read, \
                    patch('urllib.request.build_opener') as opener:
                self.assertFalse(route.handle_post(handler))
                read.assert_not_called()
                opener.assert_not_called()

    def test_only_desktop_can_stage_migration(self):
        worker = ModelChannel({'p'}, self.store)
        self.addCleanup(worker.close)
        frame = {'action': 'stageMigration', 'data': {'providerId': 'p', 'targets': [], 'secret': 'dummy'}}
        self.assertEqual(worker(frame)['error']['code'], 'unauthorized')

    def test_http_and_rpc_pull_same_bytes_with_no_management_access_from_worker(self):
        channel = ModelChannel(store=self.store)
        worker = ModelChannel({'p'}, self.store)
        self.addCleanup(channel.close)
        self.addCleanup(worker.close)
        self.enterContext(patch('backend.routes.model_routes.desktop_channel', channel))
        server = ThreadingHTTPServer(('127.0.0.1', 0), ProxyHTTPRequestHandler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

        def post(frame, origin=None):
            conn = http.client.HTTPConnection(*server.server_address, timeout=3)
            try:
                conn.request('POST', '/api/model/bridge', json.dumps(frame),
                             {'Content-Type': 'application/json', 'Origin': origin or 'http://127.0.0.1:%d' % server.server_port})
                return json.loads(conn.getresponse().read())
            finally:
                conn.close()

        grant = dict(self.target, url=self.base + '/large', auth={'type': 'bearer', 'value': 'demo-private-key'})
        frame = dict(action='prepare', data=dict(expected=0, grant=grant))
        self.assertIn('error', post(frame, 'https://wrong.invalid'))
        self.assertIn('error', worker(frame))
        self.packet['authorizationVersion'] = post(frame)['result']['version']
        for invoke in (post, worker):
            self.assertEqual(invoke(dict(action='open', data=self.packet))['result']['status'], 200)
            received = bytearray()
            while True:
                result = invoke(dict(action='read', data={'attemptId': self.packet['attemptId']}))['result']
                if result.get('done'):
                    break
                block = base64.b64decode(result['chunk'])
                self.assertLessEqual(len(block), CHUNK)
                received.extend(block)
            self.assertEqual(received, b'x' * 100000)
        self.assertEqual(len(self.server.seen), 2)

    def test_saved_node_uses_real_worker_and_credential_reference(self):
        from backend.services.canvas_mcp_worker import CanvasWorker
        from backend.services import canvas_mcp_app_data
        self.target['protocolId'] = 'openai-chat'
        self.grant('/chat')
        endpoint = dict(id='e', providerId='p', protocolId='openai-chat', url=self.base + '/chat')
        catalog = dict(schemaVersion=1, protocols=[dict(id='openai-chat', encodes=['chat'])],
                       endpoints=[endpoint], models=[dict(id='m', deploymentIds=['d'])],
                       deployments=[dict(id='d', providerId='p', upstreamModelId='alias', profileId='builtin/generic-chat',
                                         endpointIds=['e'], defaultEndpointId='e')])
        auth = dict(deploymentId='d', providerId='p', targets=[dict(endpoint, version=self.packet['authorizationVersion'])])
        config = dict(catalog=catalog, bindings={'p': dict(deploymentId='d', authorization=auth)})
        model = dict(id='m', protocol='openai', modelId='alias', taskType='chat', providerIds=['p'], providerId='p',
                    providerModelId='fixture-m', protocolId='openai-chat', modelApi=config)
        session = dict(models=[model], providers=[dict(id='p', endpoint=self.base, apikey='legacy-value')])
        with patch.object(canvas_mcp_app_data, '_session', return_value=session), patch.object(
                canvas_mcp_app_data, 'load_protocol_overrides', return_value={}):
            command = canvas_mcp_app_data.get_runtime_configuration()
        self.assertNotIn('legacy-value', json.dumps(command))
        node = dict(id='n', type='TextChat', apiConfigId='m', providerId='p', prompt='hello')
        command.update(method='execute', args=dict(nodeIds=['n']), document=dict(workflowId='w', nodes=[node], connections=[]))
        worker = ModelChannel({'p'}, self.store)
        self.addCleanup(worker.close)
        result = CanvasWorker().execute(command, {'modelBridge': worker})
        self.assertEqual(result['result']['outcome'], 'completed', result['result'])
        self.assertEqual(result['result']['nodeResults'][0]['modelUsage'], [{'totalTokens': 7}])
        self.assertEqual(result['document']['nodes'][0]['lastText'], 'done')
        row, = fixture.diagnostics.report()['attempts']
        self.assertEqual(row['bridge'], 'rpc')
        self.assertEqual(row['parse']['outcome'], 'ok')
        self.assertNotIn('hello', str(row))
        self.assertEqual(self.server.seen[0][1]['Authorization'], 'Bearer demo-private-key')

    def test_cancel_idle_read_and_worker_close(self):
        self.grant('/idle')
        worker = ModelChannel({'p'}, self.store)
        worker(dict(action='open', data=self.packet))
        done = []
        thread = threading.Thread(target=lambda: done.append(worker(dict(action='read', data={'attemptId': self.packet['attemptId']}))))
        thread.start()
        worker.close()
        thread.join(2)
        self.assertFalse(thread.is_alive())
        self.assertIn(done[0]['error']['code'], ('cancelled', 'closed'))
        self.assertFalse(worker.gateway.active)
        self.assertIn('error', worker(dict(action='open', data=self.packet)))

    def test_cancel_can_arrive_before_open(self):
        self.grant()
        worker = ModelChannel({'p'}, self.store)
        worker(dict(action='cancel', data={'attemptId': self.packet['attemptId']}))
        result = worker(dict(action='open', data=self.packet))
        self.assertEqual(result['error']['delivery'], 'not_sent')
        self.assertEqual(self.server.seen, [])
