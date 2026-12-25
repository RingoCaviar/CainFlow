import base64
import concurrent.futures
import json
import os
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import Mock, patch

from backend.services import canvas_mcp_app_data
from backend.services.canvas_mcp_bridge import CanvasMcpError, CanvasMcpService
from backend.services.canvas_mcp_worker import CanvasWorker
from backend.services.media_library import MediaLibrary
from backend.services.storage_service import StorageService


class CanvasMcpGeneratedHistoryTests(unittest.TestCase):
    def test_saved_delivery_merges_only_matching_provider_model_protocol_and_grant(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        storage = StorageService(database_path=str(root / 'db'), assets_dir=str(root / 'assets'),
                                 temp_dir=str(root / 'temp'), exports_dir=str(root / 'exports'))
        model = dict(id='m', providerModelId='stable', taskType='video', providerId='p',
                     modelId='shared', protocolId='video', protocolVersion=2)
        site = dict(id='p', endpoint='https://a.invalid', connectionVersion=3,
                    modelAccess=dict(targets=[dict(operation='create', endpointId='e', protocolId='video', version=4)]))
        source = dict(models=[model], providers=[site])
        success = dict(time=42, protocolId='video', version=2, connection=3)
        receipt = dict(id='m', providerId='p', success=success)
        for replacement in [
            {'providers': []}, {'models': []}, {'providers': [site, site]}, {'models': [model, model]},
            {'providers': [{**site, 'connectionVersion': 4}]}, {'providers': [{**site, 'endpoint': 'https://b.invalid'}]},
            {'providers': [{**site, 'modelAccess': dict(targets=[dict(operation='create', endpointId='e', protocolId='video', version=5)])}]},
            {'providers': [None, {**site, 'modelAccess': 'malformed'}]},
            {'providers': [{**site, 'modelAccess': dict(targets=True)}]},
            {'models': [model, {**model, 'id': 'duplicate'}]},
            {'models': [{**model, 'providerModelId': 'replacement'}]}, {'models': [{**model, 'providerId': 'other'}]},
            {'models': [{**model, 'protocolVersion': 3}]}, {'models': [{**model, 'modelId': 'other'}]},
            {'models': [{**model, 'protocolId': 'new'}]}, {'models': [{**model, 'taskType': 'image'}]},
        ]:
            current = {**source, **replacement}
            storage.put_document('session', current)
            storage.record_model_deliveries(source, [receipt])
            self.assertEqual(current, storage.get_document('session')['value'])
        extended = {**site, 'modelAccess': dict(targets=[*site['modelAccess']['targets'],
                                                        dict(operation='create', endpointId='i', protocolId='image', version=5)])}
        current = {**source, 'providers': [extended], 'note': 'concurrent edit', 'models': [{**model, 'name': 'new display name'}]}
        storage.put_document('session', current)
        storage.record_model_deliveries(source, [receipt])
        storage.record_model_deliveries(source, [{**receipt, 'success': {**success, 'time': 41}}])
        stale = {**current, 'providers': [site]}
        storage.put_document('session', stale)
        self.assertEqual({**stale, 'models': [{**current['models'][0], 'lastSuccess': success}]},
                         storage.get_document('session')['value'])
        storage.put_document('session', {**current, 'models': []})
        storage.record_model_deliveries(source, [receipt])
        self.assertEqual([], storage.get_document('session')['value']['models'])

    def test_worker_reads_only_selected_inputs_and_preserves_private_extensions_on_write(self):
        service, worker = CanvasMcpService('x' * 40), Mock()
        inline = 'data:image/png;base64,cHJpdmF0ZQ=='
        signed = 'https://cdn.invalid/image?token=private'
        document = {'workflowId': 'w', 'nodes': [
            dict(id='input', type='ImageImport', imageData=inline, data={'imageDataList': [inline],
                 'apiConfig': {'apiKey': 'private'}, 'extras': [{'headers': {'secret': 'private'}, 'safe': 1}]}),
            dict(id='show', type='ImagePreview'),
            dict(id='url', type='ImageImport', importMode='url', imageUrl=signed),
            dict(id='other', type='VideoGenerate', videoUrl=signed, videos=[dict(id='v', url=signed)],
                 protocolParams=dict(referenceVideoUrls=signed))],
            'connections': [{'from': {'nodeId': 'input', 'port': 'image'}, 'to': {'nodeId': 'show', 'port': 'image'}}]}
        saved = {'document': document, 'revision': 'r'}
        def execute(command, callbacks):
            self.assertNotIn(inline, json.dumps(command))
            self.assertNotIn('private', json.dumps(command))
            if command['method'] == 'read_canvas':
                self.assertEqual(['input', 'show'], [node['id'] for node in command['document']['nodes']])
                self.assertNotIn('loadNodeMedia', callbacks)
                return {'result': {}}
            if command['method'] == 'execute':
                self.assertEqual([inline], callbacks['loadNodeMedia']({'nodeId': 'input'}))
                self.assertEqual([signed], callbacks['loadNodeMedia']({'nodeId': 'url'}))
                with self.assertRaises(ValueError):
                    callbacks['loadNodeMedia']({'nodeId': 'other'})
                with self.assertRaises(ValueError):
                    callbacks['loadMedia']({'assetKey': 'media:unrelated'})
            else:
                self.assertNotIn('loadNodeMedia', callbacks)
            return {'document': command['document']}
        worker.execute.side_effect = execute
        for method in ('read_canvas', 'edit_canvas', 'execute'):
            result = service._worker(method, {'nodeIds': ['show']}, saved, worker=worker,
                                     configuration={'models': [], 'providers': []}, execution_ids=['show', 'url'])
            if method != 'read_canvas':
                self.assertEqual(document, result['document'])
        self.assertEqual(dict(referenceVideoUrls=signed),
                         canvas_mcp_app_data.read_node_media(document, {'other'})(
                             {'nodeId': 'other', 'kind': 'videoReferences'}))
        actual = service._worker('execute', {'nodeIds': ['input']}, saved, configuration={'models': [], 'providers': []},
                                 execution_ids=['input'])
        self.assertEqual('completed', actual['result']['outcome'])
        self.assertEqual([inline], actual['result']['nodeResults'][0]['images'])
        self.assertNotIn('private', json.dumps(actual['result']))
        self.assertEqual(document['nodes'][0]['data'], actual['document']['nodes'][0]['data'])

    def test_worker_receives_only_model_configuration_and_scoped_grant_metadata(self):
        private = 'private-marker'
        grant = dict(deploymentId='d', providerId='p', targets=[dict(id='e', version=2,
                     auth={'value': private}, headers={'X-Api-Key': private})], value=private)
        session = dict(models=[dict(id='m', providerId='p', modelApi=dict(bindings={'p': dict(authorization=grant)}),
                                    apiKey=private, preview='data:image/png;base64,' + private),
                               dict(id='old', providerIds=['legacy'], taskType='image')],
                       providers=[dict(id='p', endpoint='https://relay.invalid', modelAccess={'headers': {'k': private},
                                       'targets': [dict(operation='models', url=private),
                                                   dict(operation='create', endpointId='create', extra=private)]},
                                       apikey=private, apiKey=private, Authorization=private, notes=private),
                                  dict(id='legacy', endpoint='https://old.invalid', apikey=private),
                                  dict(id='legacy', endpoint='https://other.invalid', modelAccess={}, apikey=private)],
                       attachments=[private])
        with patch.object(canvas_mcp_app_data, '_session', return_value=session), patch.object(
                canvas_mcp_app_data, 'load_protocol_overrides', return_value={'custom': {'Authorization': private}}):
            config = canvas_mcp_app_data.get_runtime_configuration()
        self.assertNotIn(private, json.dumps(config))
        self.assertEqual(config['models'][0]['modelApi']['bindings']['p']['authorization'],
                         dict(deploymentId='d', providerId='p', targets=[dict(id='e', version=2)]))
        self.assertEqual(config['providers'][0]['modelAccess']['targets'], [dict(operation='create', endpointId='create')])
        self.assertTrue(config['providers'][1]['apikey'].startswith('cf-local-ref-'))
        self.assertNotIn('apikey', config['providers'][2])
        self.assertEqual(session['providers'][1]['apikey'], private)

    def test_worker_cannot_launch_against_replaced_connection_or_call_provider_during_edit(self):
        config = {'providers': [dict(id='p', endpoint='https://a.invalid')], 'models': []}
        service = CanvasMcpService('x' * 40)
        worker = Mock()
        saved = {'document': {'workflowId': 'w', 'connections': [],
                              'nodes': [{'id': 'n', 'apiKey': 'private', 'data': {
                                  'Authorization': 'private', 'fileImport': {'id': 'ref', 'path': 'D:/private'}}}],
                              'providers': [{'apikey': 'private'}],
                              'promptAgent': {'messages': [{'text': 'private', 'runs': [
                                  {'runId': 'original', 'mediaAssetKeys': ['media:private']}]}]}}, 'revision': 'r'}
        def execute(command, callbacks):
            self.assertNotIn('private', json.dumps(command))
            if command['method'] != 'execute':
                self.assertFalse({'modelBridge', 'requestProvider', 'historyMedia', 'loadMedia'} & callbacks.keys())
                return {'document': {**command['document'], 'notes': ['edited']}, 'ownerLists': []}
            self.assertEqual(command['providers'], config['providers'])
            return callbacks['modelBridge']({'action': 'open', 'data': {'providerId': 'p'}})
        worker.execute.side_effect = execute
        changed = {**config, 'providers': [dict(id='p', endpoint='https://b.invalid')]}
        with patch.object(canvas_mcp_app_data, 'get_runtime_configuration', return_value=changed), \
                patch('backend.routes.model_routes.ModelChannel') as channel:
            edited = service._worker('edit_canvas', {}, saved, worker=worker)
            self.assertEqual(edited['document'], {**saved['document'], 'notes': ['edited']})
            self.assertEqual(edited['ownerLists'], [dict(ownerType='prompt-agent-result', ownerId='original',
                                                         assetKeys=['media:private'])])
            rejected = service._worker('execute', {}, saved, worker=worker, configuration=config)
            self.assertEqual(rejected['error']['delivery'], 'not_sent')
            self.assertEqual(rejected['error']['code'], 'revoked')
            channel.return_value.assert_not_called()

    def test_history_media_rechecks_bytes_after_encoding_on_stamp_collision(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        storage = StorageService(database_path=str(root / 'db'), assets_dir=str(root / 'assets'),
                                 temp_dir=str(root / 'temp'), exports_dir=str(root / 'exports'))
        self.enterContext(patch.object(canvas_mcp_app_data, 'storage_service', storage))
        self.enterContext(patch('backend.services.media_library._change_stamp', return_value='same'))
        item = MediaLibrary(storage).save({'mimeType': 'image/png'}, b'AAA')
        path = Path(item['directory'], item['relativePath'])
        info = path.stat()
        encode = base64.b64encode

        def replace_during_encoding(data):
            path.write_bytes(b'BBB')
            os.utime(path, ns=(info.st_atime_ns, info.st_mtime_ns))
            return encode(data)

        with patch.object(base64, 'b64encode', replace_during_encoding), self.assertRaises(CanvasMcpError) as stale:
            canvas_mcp_app_data.history_media({'id': item['id'], 'fileVersion': item['fileVersion']})
        self.assertEqual(stale.exception.code, 'stale_history')

    def test_archives_only_current_successful_generation_in_saved_export_directory(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        storage = StorageService(database_path=str(root / 'cache.db'), assets_dir=str(root / 'cache'),
                                 temp_dir=str(root / 'temp'), exports_dir=str(root / 'default'))
        destination = root / 'exports'
        storage.set_export_directory(str(destination))
        storage.put_document('session', {'models': [{'id': 'model-1', 'name': 'Image Model'}]})
        library = MediaLibrary(storage)
        owners = {kind: json.dumps(['workflow', node, kind]) for kind, node in (
            ('new-image', 'image'), ('first-event', 'partial'), ('new-video', 'video'), ('old-owner', 'image'), ('wrong-format', 'invalid-format'),
        )}

        def asset(kind, value, owner):
            contents = base64.b64encode(value).decode('ascii')
            return storage.put_media_asset_list([f'data:{kind};base64,{contents}'],
                                                'workflow-operation', owners[owner])[0]['asset_key']

        image = asset('image/png', b'this image', 'new-image')
        partial = asset('image/png', b'first event', 'first-event')
        video = asset('video/mp4', b'this video', 'new-video')
        old = asset('image/png', b'stale', 'old-owner')
        wrong_format = asset('video/mp4', b'not an image', 'wrong-format')

        def node(identifier, node_type, fields, keys, markers):
            return {'id': identifier, 'type': node_type, **fields, 'mediaAssetKeys': keys, 'data': {
                'mediaOwnershipTemporaryOwners': [{'ownerId': owners[owner], 'assetKeys': [key]} for owner, key in markers],
            }}

        document = {'imageSaveUsePromptFilename': True, 'nodes': [
            node('image', 'ImageGenerate', {'apiConfigId': 'model-1', 'prompt': 'A path/segment'},
                 [image, old], [('new-image', image), ('old-owner', old)]),
            node('video', 'VideoGenerate', {'videos': [{'prompt': 'Video result'}]}, [video], [('new-video', video)]),
            node('imported', 'ImageImport', {}, [image], [('new-image', image)]),
            node('failed', 'ImageGenerate', {}, [image], [('new-image', image)]),
            node('partial', 'ImageGenerate', {}, [partial, old], [('first-event', partial), ('old-owner', old)]),
            node('invalid-format', 'ImageGenerate', {}, [wrong_format], [('wrong-format', wrong_format)]),
        ]}
        results = [
            {'nodeId': 'image', 'succeeded': True, 'mediaAssetKeys': [image, old, video]},
            {'nodeId': 'video', 'succeeded': True, 'mediaAssetKeys': [video]},
            {'nodeId': 'imported', 'succeeded': True, 'mediaAssetKeys': [image]},
            {'nodeId': 'failed', 'succeeded': False, 'mediaAssetKeys': [image]},
            {'nodeId': 'partial', 'succeeded': False, 'partialGeneration': True, 'mediaAssetKeys': [partial, old]},
            {'nodeId': 'invalid-format', 'succeeded': True, 'mediaAssetKeys': [wrong_format]},
        ]
        with patch.object(canvas_mcp_app_data, 'storage_service', storage):
            archived = canvas_mcp_app_data.publish_generated_history(document, results,
                published_owner_ids={owners[owner] for owner in ('new-image', 'new-video', 'wrong-format', 'first-event')})

        self.assertEqual({'saved': 3, 'failed': 1}, archived)
        rows = {row['nodeId']: row for row in library.list_page(20)['items']}
        self.assertEqual({'image', 'video', 'partial'}, rows.keys())
        self.assertEqual(b'first event', (destination / rows['partial']['relativePath']).read_bytes())
        self.assertEqual('Image Model', rows['image']['model'])
        self.assertTrue(rows['image']['relativePath'].startswith('A path_segment-'))
        self.assertTrue(rows['video']['relativePath'].startswith('Video result-'))
        self.assertEqual(b'this image', (destination / rows['image']['relativePath']).read_bytes())
        self.assertEqual(b'this video', (destination / rows['video']['relativePath']).read_bytes())


class ProviderHandler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        self.server.requests.append(self.path)
        if self.path == '/redirect':
            self.send_response(302)
            self.send_header('Location', self.server.destination)
            self.end_headers()
            return
        self.send_response(200)
        self.send_header('Content-Type', 'text/plain')
        self.send_header('Set-Cookie', 'example=private')
        self.end_headers()
        self.wfile.write(b'configured response')


class CanvasMcpProviderTests(unittest.TestCase):
    def test_worker_stages_sse_member_before_provider_finishes_and_retains_request_id(self):
        self.check_staged_stream('complete')

    def test_worker_releases_stalled_upstream_and_publishes_received_image_on_node_stop(self):
        self.check_staged_stream('cancel')

    def test_worker_publishes_received_image_after_premature_eof(self):
        self.check_staged_stream('disconnect')

    def check_staged_stream(self, ending):
        peer_closed = threading.Event()
        staged = threading.Event()
        release = threading.Event()
        requested = []
        png = (Path(__file__).parent / 'fixtures' / 'seedream-alpha.png').read_bytes()
        encoded = base64.b64encode(png).decode('ascii')

        class Ark(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_POST(self):
                requested.append(json.loads(self.rfile.read(int(self.headers['Content-Length']))))
                self.send_response(200)
                self.send_header('Content-Type', 'text/event-stream')
                self.send_header('X-Tt-Logid', 'test-request')
                self.end_headers()
                def event(value):
                    self.wfile.write(b'data: ' + json.dumps(value).encode('ascii') + b'\n\n')
                    self.wfile.flush()
                event({'type': 'image_generation.partial_succeeded', 'image_index': 0, 'b64_json': encoded,
                       'output_format': 'png'})
                if ending == 'cancel':
                    self.connection.settimeout(6)
                    try:
                        if not self.connection.recv(1):
                            peer_closed.set()
                    except ConnectionResetError:
                        peer_closed.set()
                    except TimeoutError:
                        pass
                    return
                release.wait(10)
                if ending == 'disconnect':
                    return
                try:
                    event({'type': 'image_generation.completed', 'usage': {'generated_images': 1}})
                except OSError:
                    pass

        server = self.enterContext(ThreadingHTTPServer(('127.0.0.1', 0), Ark))
        thread = threading.Thread(target=server.serve_forever, kwargs={'poll_interval': 0.01}, daemon=True)
        thread.start()
        self.addCleanup(thread.join, 2)
        self.addCleanup(server.shutdown)
        providers = [{'id': 'p', 'endpoint': f'http://127.0.0.1:{server.server_port}', 'apikey': 'local'}]
        command = {'method': 'execute', 'args': {'nodeIds': ['generate']}, 'models': [{
            'id': 'm', 'modelId': 'doubao-seedream-4-0-260415', 'protocol': 'seedream',
            'providerIds': ['p'], 'taskType': 'image'}], 'providers': providers,
            'document': {'workflowId': 'w', 'nodes': [{'id': 'generate', 'type': 'ImageGenerate',
                'apiConfigId': 'm', 'providerId': 'p', 'prompt': '海报', 'protocolParams': {'stream': 'true',
                    'sequential_image_generation': 'auto', 'response_format': 'b64_json'}}], 'connections': []}}

        def stage(args):
            self.assertEqual(encoded, args['dataUrl'].split(',', 1)[1])
            staged.set()
            return {'ownerId': 'staged', 'assetKeys': ['media:alpha']}

        committed = []
        callbacks = {'commitGeneration': committed.append, 'requestProvider': lambda args: canvas_mcp_app_data.request_provider(args, providers), 'stageMedia': stage}
        with patch.object(canvas_mcp_app_data, '_session', return_value={}), concurrent.futures.ThreadPoolExecutor() as pool:
            worker = CanvasWorker()
            future = pool.submit(worker.execute, command, callbacks)
            try:
                self.assertTrue(staged.wait(5), 'first image must reach the worker before the HTTP terminal event')
                if ending == 'cancel':
                    self.assertTrue(worker.stop(['generate']))
                    self.assertTrue(peer_closed.wait(3), 'stop must close the still-idle HTTP stream')
            finally:
                release.set()
            result = future.result(timeout=5)
        self.assertTrue(requested[0]['stream'])
        image = result['document']['nodes'][0]['seedreamResults'][0]
        self.assertEqual('test-request', image['requestId'])
        self.assertEqual(ending == 'complete', image['group']['completed'])
        self.assertEqual([], result['publishedOwnerIds'])
        self.assertEqual([['staged']], [batch['ownerIds'] for batch in committed])
        output = result['result']['nodeResults'][0]
        self.assertEqual(['media:alpha'], output['mediaAssetKeys'])
        self.assertEqual(output['mediaAssetKeys'], committed[0]['result']['mediaAssetKeys'])
        self.assertEqual([{'prompt': '海报', 'model': 'doubao-seedream-4-0-260415'}], output['generatedHistory'])
        self.assertEqual(1, len(requested))

    def open_provider(self):
        server = self.enterContext(ThreadingHTTPServer(('127.0.0.1', 0), ProviderHandler))
        server.requests = []
        thread = threading.Thread(target=server.serve_forever, kwargs={'poll_interval': 0.01}, daemon=True)
        thread.start()
        self.addCleanup(thread.join, 2)
        self.addCleanup(server.shutdown)
        return server, f'http://127.0.0.1:{server.server_port}'

    def test_configured_provider_allows_same_origin_and_rejects_cross_origin_redirects(self):
        provider, origin = self.open_provider()
        other, other_origin = self.open_provider()
        providers = [{'endpoint': origin + '/v1'}, {'endpoint': other_origin + '/v1'}]
        request = {'url': origin + '/redirect', 'method': 'GET', 'headers': {'Authorization': 'Bearer fake'}, 'body': None}

        with patch.object(canvas_mcp_app_data, '_session', return_value={'proxy': {'enabled': False}}):
            provider.destination = '/ok'
            response = canvas_mcp_app_data.request_provider(request, providers)
            self.assertEqual(200, response['status'])
            self.assertEqual({'Content-Type': 'text/plain'}, response['headers'])
            self.assertEqual(b'configured response', base64.b64decode(response['body']))

            provider.destination = other_origin + '/different-origin'
            with self.assertRaises(CanvasMcpError) as remote:
                canvas_mcp_app_data.request_provider(request, providers)
            self.assertEqual('provider_target_rejected', remote.exception.code)
            self.assertEqual([], other.requests)

            with self.assertRaises(CanvasMcpError) as direct:
                canvas_mcp_app_data.request_provider({**request, 'url': other_origin + '/unconfigured'}, providers[:1])
            self.assertEqual('provider_target_rejected', direct.exception.code)
            self.assertEqual([], other.requests)

    def test_schemeless_ark_provider_resolves_to_its_exact_https_origin(self):
        providers = [{'endpoint': 'ark.cn-beijing.volces.com/api/v3'}]
        original = 'https://ark.cn-beijing.volces.com/api/v3/responses'
        request = {'url': original, 'method': 'POST', 'headers': {}}
        with patch.object(canvas_mcp_app_data, '_session', return_value={}), patch.object(
            canvas_mcp_app_data, 'build_upstream_opener', side_effect=RuntimeError('prepared upstream request')
        ) as opener:
            with self.assertRaisesRegex(RuntimeError, 'prepared upstream request'):
                canvas_mcp_app_data.request_provider(request, providers)
            opener.assert_called_once()
            for url in (original.replace('https:', 'http:'), original.replace('cn-beijing', 'cn-shanghai')):
                with self.subTest(url=url), self.assertRaises(CanvasMcpError) as rejection:
                    canvas_mcp_app_data.request_provider({**request, 'url': url}, providers)
                self.assertEqual('provider_target_rejected', rejection.exception.code)
            opener.assert_called_once()

    def test_provider_request_uses_bounded_timeout_with_existing_default(self):
        url = 'https://ark.cn-beijing.volces.com/api/v3/contents/generations'
        providers = [{'endpoint': 'https://ark.cn-beijing.volces.com/api/v3'}]
        request = {'url': url, 'method': 'POST'}
        opener = Mock()
        opener.open.side_effect = RuntimeError('prepared upstream request')
        with patch.object(canvas_mcp_app_data, '_session', return_value={}), patch.object(
            canvas_mcp_app_data, 'build_upstream_opener', return_value=(opener, None)
        ):
            for options, timeout in (({}, 300), ({'timeoutSeconds': 1800}, 1800)):
                with self.subTest(options=options), self.assertRaisesRegex(RuntimeError, 'prepared upstream request'):
                    canvas_mcp_app_data.request_provider({**request, **options}, providers)
                self.assertEqual(timeout, opener.open.call_args.kwargs['timeout'])
            with self.assertRaises(CanvasMcpError) as rejection:
                canvas_mcp_app_data.request_provider({**request, 'timeoutSeconds': 1801}, providers)
            self.assertEqual('invalid_arguments', rejection.exception.code)
            self.assertEqual(2, opener.open.call_count)
