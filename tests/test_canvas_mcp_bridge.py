import http.client
import asyncio
import base64
import hashlib
import json
import os
import sqlite3
import sys
import threading
import time
import unittest
from contextlib import closing, contextmanager
from importlib.util import find_spec
from pathlib import Path
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from tempfile import TemporaryDirectory
from unittest.mock import patch

from backend import desktop_security
from backend.main import create_server
from backend.services.storage_service import StorageService
from backend.services.workflow_snapshot_service import WorkflowSnapshots
from tests.helpers.canvas_mcp_models import isolated_model_grants, media_configuration

VIDEO_BYTES = bytes.fromhex('00000018667479706d703432000000006d70343269736f6d000000086d646174')
TOKEN = 'canvas-mcp-test-token-0123456789abcdef'
CALL = '/api/canvas-mcp/call'
SETTINGS = '/api/canvas-mcp/settings'


@contextmanager
def running_server(token=TOKEN, data_dir=None):
    with TemporaryDirectory() as isolated_data:
        root = Path(data_dir or isolated_data)
        storage = StorageService(
            database_path=str(root / 'cainflow.db'), assets_dir=str(root / 'assets'),
            temp_dir=str(root / 'temp'), exports_dir=str(root / 'exports'), workflows_dir=str(root / 'workflows'),
        )
        with isolated_model_grants(), patch.dict(os.environ), patch('backend.config.DATA_DIR', str(root)), \
                patch('backend.config.WORKFLOWS_DIR', str(root / 'workflows')), \
                patch('backend.routes.storage_routes.storage_service', storage), \
                patch('backend.services.canvas_mcp_storage.storage_service', storage), \
                patch('backend.services.subflow_blueprint_service.storage_service', storage), \
                patch('backend.services.asset_kit_service.storage_service', storage), \
                patch('backend.services.workflow_snapshot_service.snapshots', WorkflowSnapshots(storage)), \
                patch('backend.services.canvas_mcp_app_data.storage_service', storage):
            if token is None:
                os.environ.pop('CAINFLOW_MCP_TOKEN', None)
            else:
                os.environ['CAINFLOW_MCP_TOKEN'] = token
            server = create_server(port=0)
            thread = threading.Thread(target=server.serve_forever, kwargs={'poll_interval': 0.01}, daemon=True)
            thread.start()
            try:
                yield server.server_address[1]
            finally:
                server.shutdown()
                server.server_close()
                thread.join(timeout=2)


def request(port, path, body=None, headers=None, method='POST'):
    client = http.client.HTTPConnection('127.0.0.1', port, timeout=12)
    try:
        payload = json.dumps(body).encode() if isinstance(body, dict) else body
        client.request(method, path, body=payload, headers={'Content-Type': 'application/json', **(headers or {})})
        response = client.getresponse()
        content = response.read()
        return response.status, dict(response.getheaders()), json.loads(content) if content else None
    finally:
        client.close()


def external(port, method, args=None, token=TOKEN):
    status, _, body = request(port, CALL, {'method': method, 'args': args or {}},
                              {'Authorization': f'Bearer {token}'})
    return status, body


def settings(port, action, headers=None, **params):
    return request(port, SETTINGS, {'action': action, **params}, {
        'Origin': f'http://127.0.0.1:{port}', 'X-CainFlow-Canvas-MCP': 'settings', **(headers or {}),
    })


PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jPxQAAAAASUVORK5CYII='


@contextmanager
def image_provider(holds=None, formats=None, on_poll=None):
    holds = holds or {}
    formats = formats or {}
    requests = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            requests.append((self.path, None))
            if self.path == '/v1/videos/job-1':
                on_poll()
                body = json.dumps({'id': 'job-1', 'status': 'completed'}).encode()
                kind = 'application/json'
            elif self.path == '/v1/videos/job-1/content':
                body, kind = VIDEO_BYTES, 'video/mp4'
            else:
                return self.send_error(404)
            self.send_response(200)
            self.send_header('Content-Type', kind)
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self):
            payload = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            requests.append((self.path, payload))
            hold = holds.get(payload.get('prompt'))
            if hold:
                requested, release = hold
                requested.set()
                if not release.wait(15):
                    self.send_error(504)
                    return
            output_format = payload.get('output_format')
            reply = {'data': [{'b64_json': formats.get(output_format, PNG)}]}
            if output_format in formats:
                reply['output_format'] = output_format
            if on_poll:
                reply = {'id': 'job-1', 'status': 'submitted'}
            response = json.dumps(reply).encode()
            try:
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(response)))
                self.end_headers()
                self.wfile.write(response)
            except ConnectionError:
                if not hold:
                    raise

        def log_message(self, *_args):
            pass

    with ThreadingHTTPServer(('127.0.0.1', 0), Handler) as server:
        thread = threading.Thread(target=server.serve_forever, kwargs={'poll_interval': 0.01}, daemon=True)
        thread.start()
        try:
            yield f'http://127.0.0.1:{server.server_address[1]}/v1', requests
        finally:
            for _, release in holds.values():
                release.set()
            server.shutdown()
            thread.join(timeout=2)


class CanvasMcpToolMetadataTests(unittest.IsolatedAsyncioTestCase):
    def stdio_client(self, port):
        from mcp import Client, StdioServerParameters
        server = StdioServerParameters(
            command=sys.executable,
            args=[str(Path(__file__).resolve().parents[1] / 'canvas_mcp.py'), '--port', str(port)],
            env={'CAINFLOW_MCP_TOKEN': TOKEN},
        )
        return Client(server, mode='legacy', read_timeout_seconds=10)

    @unittest.skipUnless(find_spec('mcp'), 'Install requirements-mcp.txt to test stdio history.')
    async def test_history_identity_round_trip_over_stdio(self):
        from backend.services import canvas_mcp_app_data as app

        async def call(method, **args):
            result = await client.call_tool(method, args)
            self.assertFalse(result.is_error, (method, result.content))
            return result.structured_content

        async def stale(method, **args):
            result = await client.call_tool(method, args)
            self.assertTrue(result.is_error, method)
            self.assertRegex(result.content[0].text, r'list_history|List history again|刷新历史')

        with running_server() as port:
            app.storage_service.put_document('session', media_configuration('https://fixture.test/v1'))
            directory = Path(app.storage_service.get_export_directory())
            directory.mkdir(parents=True, exist_ok=True)
            path = directory / 'original.png'
            fixtures = Path(__file__).parent / 'fixtures'
            original = (fixtures / 'reference-red.png').read_bytes()
            path.write_bytes(original)
            async with self.stdio_client(port) as client:
                item, = (await call('list_history'))['items']
                pin = {key: item[key] for key in ('id', 'fileVersion')}
                version = pin['fileVersion']
                self.assertRegex(version, r':[0-9a-f]{64}$')
                target = {'historyId': pin['id'], 'historyVersion': version}
                await call('annotate_history', **pin, note='原图')
                created = await call('create_workflow')
                scope = {key: created[key] for key in ('workflowId', 'revision')}
                imported = await call('import_history', **scope, items=[pin])
                scope['revision'] = imported['revision']
                review = await call('read_visual_review', **scope, targets=[target])
                self.assertEqual(review['snapshot']['targets'][0]['historyVersion'], version)
                image = await client.call_tool('get_visual_review_image', {**scope, 'target': target})
                self.assertFalse(image.is_error, image.content)
                self.assertEqual(base64.b64decode(image.content[0].data), original)
                edit = dict(targets=[target], strategy='edit', refinement='突出轮廓', modelId='model', providerId='provider')
                preview = await call('preview_visual_refinement', **scope, **edit)
                self.assertEqual(preview['plan']['steps'][0]['assetKey'], 'media:' + hashlib.sha256(original).hexdigest())
                applied = await call('apply_visual_refinement', **scope, **edit)
                self.assertNotEqual(applied['revision'], scope['revision'])
                scope['revision'] = applied['revision']
                before = await call('read_canvas', workflowId=scope['workflowId'])
                await stale('annotate_history', id=pin['id'], fileVersion=version.rsplit(':', 1)[0], note='过期')
                self.assertEqual((await call('list_history'))['items'][0]['note'], '原图')
                replacement = (fixtures / 'reference-blue.png').read_bytes()
                path.write_bytes(replacement)
                await stale('annotate_history', **pin, note='过期')
                await stale('import_history', **scope, items=[pin])
                await stale('apply_visual_refinement', **scope, **edit)
                current, = (await call('list_history'))['items']
                self.assertNotEqual(current['note'], '过期')
                app.storage_service.set_export_directory(str(directory.parent / 'other'))
                await stale('get_visual_review_image', **scope, target={
                    'historyId': current['id'], 'historyVersion': current['fileVersion']})
                self.assertEqual(await call('read_canvas', workflowId=scope['workflowId']), before)
                self.assertEqual(path.read_bytes(), replacement)

    @unittest.skipUnless(find_spec('mcp'), 'Install requirements-mcp.txt to test stdio history.')
    async def test_history_identity_boundaries_over_stdio_and_http(self):
        limit = 2**53 - 1
        longest = '1' * 20 + ':-' + '2' * 20 + ':' + 'af' * 32
        self.assertEqual(len(longest), 107)
        valid = [(limit, longest), (-limit, '1:0'), (-1, '1:-2')]
        invalid = [(value, '1:2') for value in (0, True, False, '1', 1.1, limit + 1, -limit - 1)]
        invalid += [(1, value) for value in (
            True, '1:2\n', '1:+2', '-1:2', '1:2:' + 'a' * 63, '1:2:' + 'A' * 64,
            '1:2:' + 'z' * 64, '1:2:' + '0' * 65, '0' + longest, '1:' + '0' * 21)]
        with running_server() as port:
            async with self.stdio_client(port) as client:
                for identifier, version in valid + invalid:
                    with self.subTest(identifier=identifier, version=version):
                        args = {'id': identifier, 'fileVersion': version, 'note': ''}
                        # The empty library distinguishes a well-formed but stale pin from invalid input.
                        expected = 'stale_history' if (identifier, version) in valid else 'invalid_arguments'
                        _, error = await asyncio.to_thread(external, port, 'annotate_history', args)
                        self.assertEqual(error['errorCode'], expected)
                        result = await client.call_tool('annotate_history', args)
                        self.assertTrue(result.is_error)
                        if expected == 'stale_history':
                            self.assertIn('[stale_history]', result.content[0].text)
                        else:
                            self.assertIn('validation error', result.content[0].text)

                created = (await client.call_tool('create_workflow', {})).structured_content
                scope = {key: created[key] for key in ('workflowId', 'revision')}
                for identifier, version in [(0, '1:2'), (1, '1:2:short'), (limit, longest)]:
                    expected = 'stale_history' if version == longest else 'invalid_arguments'
                    for method, fields in (
                        ('import_history', {'items': [{'id': identifier, 'fileVersion': version}]}),
                        ('read_visual_review', {'targets': [{'historyId': identifier, 'historyVersion': version}]}),
                    ):
                        args = {**scope, **fields}
                        _, error = await asyncio.to_thread(external, port, method, args)
                        self.assertEqual(error['errorCode'], expected)
                        result = await client.call_tool(method, args)
                        self.assertTrue(result.is_error)
                        self.assertIn('[stale_history]' if version == longest else 'validation error', result.content[0].text)

    @unittest.skipUnless(find_spec('mcp'), 'Install requirements-mcp.txt to test stdio tool metadata.')
    async def test_saved_workflow_contract_is_visible_over_stdio(self):
        from backend.services.canvas_mcp_bridge import METHOD_ARGUMENTS, REQUIRE_REVISION

        with running_server() as port:
            async with self.stdio_client(port) as client:
                instructions = client.instructions
                tools = {tool.name: tool for tool in (await client.list_tools()).tools}
                self.assertEqual(set(tools), set(METHOD_ARGUMENTS))
                docs = (Path(__file__).resolve().parents[1] / 'docs/canvas-mcp.md').read_text(encoding='utf-8')
                section = docs.split('## 工具\n', 1)[1].split('\n## ', 1)[0]
                table = '\n'.join(line for line in section.splitlines() if line.startswith('|'))
                for name, fields in METHOD_ARGUMENTS.items():
                    with self.subTest(tool=name):
                        self.assertEqual(set(tools[name].input_schema.get('properties', {})), fields)
                        self.assertIn(f'`{name}`', table)
                        if name in REQUIRE_REVISION:
                            self.assertTrue({'workflowId', 'revision'} <= set(tools[name].input_schema['required']))
                for name in ('get_canvas_capabilities', 'preview_workflow_run', 'get_cache_usage'):
                    self.assertTrue(tools[name].annotations.read_only_hint)
                for name in ('clear_unused_assets', 'clear_temporary_files', 'clear_canvas_undo'):
                    self.assertTrue(tools[name].annotations.destructive_hint)
                    self.assertFalse(tools[name].annotations.open_world_hint)
                usage = await client.call_tool('get_cache_usage', {})
                self.assertFalse(usage.is_error, usage.content)
                self.assertEqual(usage.structured_content, {'mediaBytes': 0, 'mediaMB': 0})
                catalog = await client.call_tool('get_canvas_capabilities', {'nodeTypes': ['TextMerge', 'ImageGenerate', 'ImageSave']})
                self.assertFalse(catalog.is_error, catalog.content)
                merge, generator, retired = catalog.structured_content['nodeTypes']
                self.assertEqual(merge['inputs'][0]['name'], 'text_1')
                self.assertIn('referenceImages', [p['name'] for p in generator['inputs']])
                self.assertIn('freeze', generator['executionModes'])
                self.assertFalse(retired['creatable'])
                self.assertTrue((await client.call_tool('get_canvas_capabilities', {'nodeTypes': ['unknown']})).is_error)
                created = await client.call_tool('create_workflow', {'name': '从 stdio 创建'})
                self.assertFalse(created.is_error)
                self.assertIn('workflowId', created.structured_content)
                source = {key: created.structured_content[key] for key in ('workflowId', 'revision')}
                for method in ('clear_temporary_files', 'clear_unused_assets'):
                    reply = await client.call_tool(method, {})
                    self.assertFalse(reply.is_error, reply.content)
                    self.assertTrue(reply.structured_content['complete'])
                cleared = await client.call_tool('clear_canvas_undo', source)
                self.assertFalse(cleared.is_error, cleared.content)
                self.assertEqual(cleared.structured_content['recordsCleared'], 0)
                self.assertNotIn('estimate_run', tools)
                self.assertNotIn('confirm_run_cost', tools)
                checkpoint = await client.call_tool('create_snapshot', {**source, 'name': 'stdio checkpoint'})
                self.assertFalse(checkpoint.is_error)
                page = await client.call_tool('list_snapshots', source)
                self.assertFalse(page.is_error)
                self.assertEqual(page.structured_content['snapshots'][0]['id'], checkpoint.structured_content['id'])
                derived = await client.call_tool('derive_snapshot', {**source, 'snapshotId': checkpoint.structured_content['id'],
                                                                      'name': 'stdio copy'})
                self.assertFalse(derived.is_error)
                self.assertNotEqual(derived.structured_content['workflowId'], source['workflowId'])
                from backend import config
                from backend.services.asset_kit_service import asset_kit
                file = Path(config.DATA_DIR) / 'stdio-reference.txt'
                file.write_text('reference', encoding='utf-8')
                asset = asset_kit().add(path=file)['entry']
                listed = await client.call_tool('list_asset_kit', {})
                self.assertFalse(listed.is_error)
                self.assertEqual(listed.structured_content['entries'][0]['id'], asset['id'])
                inserted = await client.call_tool('insert_asset_kit', {**source, 'assetId': asset['id']})
                self.assertFalse(inserted.is_error)
                self.assertEqual(len(inserted.structured_content['nodeIds']), 1)
                scope = {**source, 'revision': inserted.structured_content['revision']}
                edit = await client.call_tool('edit_canvas', {**scope, 'plan': {'version': 1, 'steps': [
                    {'id': 'a', 'type': 'Text', 'parameters': {'text': '原文'}},
                    {'id': 'b', 'type': 'Text'}, {'id': 'c', 'type': 'Text'}
                ], 'connections': [{'from': {'ref': 'a', 'port': 'text'}, 'to': {'ref': ref, 'port': 'text'}}
                                   for ref in ('b', 'c')]}})
                self.assertFalse(edit.is_error, edit.content)
                bindings = edit.structured_content['bindings']
                args = {**scope, 'revision': edit.structured_content['revision'], 'targetNodeIds': [bindings['b'], bindings['c']]}
                stale = await client.call_tool('preview_workflow_run', {**args, 'revision': scope['revision']})
                self.assertTrue(stale.is_error)
                preview = await client.call_tool('preview_workflow_run', args)
                self.assertFalse(preview.is_error, preview.content)
                plan = preview.structured_content
                self.assertEqual(plan['revision'], args['revision'])
                self.assertEqual(plan['nodeIds'], [bindings[ref] for ref in ('a', 'b', 'c')])
                self.assertEqual(plan['unsupportedNodeIds'], [])
                self.assertNotIn('runId', plan)
                self.assertTrue((await client.call_tool('preview_workflow_run', {**args, 'nodeIds': [bindings['a']]})).is_error)
                run = await client.call_tool('run_workflow', args)
                self.assertFalse(run.is_error, run.content)
                for _ in range(100):
                    result = await client.call_tool('get_workflow_run', {'workflowId': scope['workflowId'], 'runId': run.structured_content['runId']})
                    self.assertFalse(result.is_error, result.content)
                    if result.structured_content['status'] != 'running':
                        break
                    await asyncio.sleep(0.03)
                self.assertEqual(result.structured_content['status'], 'completed')
                self.assertEqual([row['nodeId'] for row in result.structured_content['nodeResults']], plan['nodeIds'])
                self.assertTrue(all(row['texts'] == ['原文'] for row in result.structured_content['nodeResults']))

        for description in (instructions, tools['edit_canvas'].description):
            self.assertIn('import_history', description)
            self.assertIn('no file upload', description)
            self.assertIn('read_canvas again', description)
        self.assertIn('nodes[].assets', tools['read_canvas'].description)
        self.assertIn('imported[].nodeId', tools['import_history'].description)
        self.assertIn('list_workflows', tools)
        self.assertTrue({'list_snapshots', 'create_snapshot', 'derive_snapshot'}.issubset(tools))
        for name in ('read_visual_review', 'get_visual_review_image', 'preview_visual_refinement', 'apply_visual_refinement'):
            self.assertTrue({'workflowId', 'revision'}.issubset(tools[name].input_schema['required']))
        self.assertTrue({'restore_snapshot', 'delete_snapshot', 'prepare_restore_snapshot', 'update_snapshot'}.isdisjoint(tools))
        for name in ('create_snapshot', 'derive_snapshot'):
            self.assertTrue({'workflowId', 'revision'}.issubset(tools[name].input_schema['required']))
        self.assertEqual({name for name in tools if 'blueprint' in name},
                         {'list_blueprints', 'get_blueprint', 'insert_blueprint', 'save_blueprint'})
        self.assertEqual({name for name in tools if 'asset_kit' in name}, {'list_asset_kit', 'insert_asset_kit'})
        self.assertTrue({'workflowId', 'revision', 'assetId'}.issubset(tools['insert_asset_kit'].input_schema['required']))
        for name in ('insert_blueprint', 'save_blueprint'):
            self.assertTrue({'workflowId', 'revision'}.issubset(tools[name].input_schema['required']))
        for name in ('read_canvas', 'edit_canvas', 'run_workflow'):
            schema = tools[name].input_schema
            self.assertIn('workflowId', schema['required'])
            self.assertNotIn('editorId', schema.get('properties', {}))


class CanvasMcpServiceTests(unittest.TestCase):
    def test_unsupported_active_node_is_reported_before_launch_without_touching_earlier_nodes(self):
        from backend.services import canvas_mcp_storage as storage
        with running_server() as port:
            initial = storage.create_saved_workflow()
            nodes = [{'id': 'text', 'type': 'Text', 'text': '保留'},
                     {'id': 'resize', 'type': 'ImageResize'}]
            saved = storage.save_saved_workflow(initial['workflowId'], initial['revision'], {**initial['document'], 'nodes': nodes})
            scope = {'workflowId': initial['workflowId'], 'revision': saved['revision']}
            preview = self.call(port, 'preview_workflow_run', scope)
            self.assertEqual(preview['unsupportedNodeIds'], ['resize'])
            for method in ('run_workflow', 'preview_workflow_run'):
                self.assertEqual(external(port, method, {**scope, 'nodeIds': ['absent']})[1]['errorCode'], 'invalid_arguments')
            self.assertEqual(external(port, 'run_workflow', scope)[1]['errorCode'], 'unsupported_node')
            self.assertEqual(storage.read_saved_workflow(initial['workflowId'])['revision'], saved['revision'])
            selected = self.call(port, 'preview_workflow_run', {**scope, 'nodeIds': ['text']})
            self.assertEqual(selected['nodeIds'], ['text'])
            self.assertEqual(selected['unsupportedNodeIds'], [])

    def test_asset_kit_queries_and_inserts_independent_file_with_revision_and_undo(self):
        from backend.services.asset_kit_service import asset_kit
        from backend import config
        with running_server() as port:
            path = Path(config.DATA_DIR) / 'reference.txt'
            path.write_text('reference', encoding='utf-8')
            kit = asset_kit()
            # Keep the absolute path tag under the metadata limit even in nested worktrees.
            path_tag = '/private/fixture/reference.txt'
            entry = kit.add(path=str(path), name='Reference', group='Group', tags=['tag', path_tag])['entry']
            page = self.call(port, 'list_asset_kit', {'query': 'tag', 'group': 'Group'})
            self.assertEqual(page['entries'][0]['id'], entry['id'])
            self.assertEqual(page['entries'][0]['tags'], ['tag'])
            self.assertNotIn(path_tag, json.dumps(page))
            self.assertNotIn(str(path), json.dumps(page))
            created = self.call(port, 'create_workflow', {'name': 'Asset destination'})
            scope = {key: created[key] for key in ('workflowId', 'revision')}
            args = {**scope, 'assetId': entry['id']}
            result = self.call(port, 'insert_asset_kit', args)
            self.assertEqual(len(result['nodeIds']), 1)
            self.assertEqual(external(port, 'insert_asset_kit', args)[1]['errorCode'], 'stale_revision')
            canvas = self.call(port, 'read_canvas', {'workflowId': created['workflowId']})
            self.assertEqual(canvas['totalNodes'], 1)
            self.assertNotIn(str(path), json.dumps(canvas))
            undone = self.call(port, 'undo_canvas', {**scope, 'revision': result['revision']})
            path.unlink()
            page = self.call(port, 'list_asset_kit', {})
            self.assertFalse(page['entries'][0]['available'])
            self.assertNotEqual(external(port, 'insert_asset_kit', {**args, 'revision': undone['revision']})[0], 200)
            self.assertNotEqual(external(port, 'delete_asset_kit', {'assetId': entry['id']})[0], 200)
            preview = self.call(port, 'edit_canvas', {**scope, 'revision': undone['revision'],
                'plan': {'version': 1, 'steps': [{'id': 'preview', 'type': 'ImagePreview', 'parameters': {}}], 'connections': []}})
            target = self.call(port, 'read_canvas', {'workflowId': created['workflowId']})['nodes'][0]['id']
            image_path = Path(config.DATA_DIR) / 'reference.png'
            image_path.write_bytes((Path(__file__).parent / 'fixtures' / 'reference-red.png').read_bytes())
            image = kit.add(path=image_path)['entry']
            connected = self.call(port, 'insert_asset_kit', {**scope, 'revision': preview['revision'], 'assetId': image['id'], 'targetNodeId': target})
            canvas = self.call(port, 'read_canvas', {'workflowId': created['workflowId']})
            self.assertEqual(canvas['totalConnections'], 1)
            self.assertEqual(canvas['connections'][0]['to']['nodeId'], target)
            self.assertNotEqual(external(port, 'insert_asset_kit', {**scope, 'revision': connected['revision'], 'assetId': image['id'], 'targetNodeId': target})[0], 200)

    def test_snapshot_tools_create_list_derive_and_reject_destructive_actions(self):
        with running_server() as port:
            workflow = self.call(port, 'create_workflow', {'name': '快照源'})
            scope = {'workflowId': workflow['workflowId'], 'revision': workflow['revision']}
            checkpoint = self.call(port, 'create_snapshot', {**scope, 'name': '检查点'})
            self.assertEqual(checkpoint['revision'], scope['revision'])
            page = self.call(port, 'list_snapshots', scope)
            self.assertEqual(page['snapshots'][0]['id'], checkpoint['id'])
            self.assertEqual(page['snapshots'][0]['diff'], {'added': 0, 'removed': 0, 'changed': 0})
            self.assertNotIn('document', page['snapshots'][0])
            copy = self.call(port, 'derive_snapshot', {**scope, 'snapshotId': checkpoint['id'], 'name': '快照副本'})
            self.assertNotEqual(copy['workflowId'], scope['workflowId'])
            self.assertEqual(self.call(port, 'read_canvas', {'workflowId': copy['workflowId']})['totalNodes'], 0)
            for method in ('delete_snapshot', 'restore_snapshot', 'update_snapshot'):
                self.assertEqual(external(port, method, {**scope, 'snapshotId': checkpoint['id']})[0], 400)
            self.assertEqual(external(port, 'create_snapshot', {**scope, 'name': '过期', 'revision': 'stale'})[0], 409)
            self.assertEqual(external(port, 'derive_snapshot', {**scope, 'snapshotId': checkpoint['id'],
                                                               'name': '过期', 'revision': 'stale'})[0], 409)
            self.assertEqual(external(port, 'list_snapshots', {**scope, 'snapshotId': {}})[0], 400)
            self.assertEqual(external(port, 'list_snapshots', {**scope, 'limit': 51})[0], 400)
            self.assertEqual(external(port, 'create_snapshot', {**scope, 'name': '伪造', 'document': {}})[0], 400)
            other = self.call(port, 'read_canvas', {'workflowId': copy['workflowId']})
            self.assertEqual(external(port, 'derive_snapshot', {'workflowId': other['workflowId'], 'revision': other['revision'],
                                                               'snapshotId': checkpoint['id'], 'name': '跨工作流'})[0], 400)
            normal = self.call(port, 'create_snapshot', {**scope, 'name': 'A/B token study',
                                                        'description': '保留版本说明'})
            self.assertEqual(normal['name'], 'A/B token study')
            private = self.call(port, 'create_snapshot', {**scope, 'name': 'C:\\private\\file',
                                                         'description': 'pwd=secret-value'})
            filtered = self.call(port, 'list_snapshots', {**scope, 'snapshotId': private['id']})
            self.assertNotIn('private', json.dumps(filtered))
            self.assertNotIn('secret-value', json.dumps(filtered))
            first_page = self.call(port, 'list_snapshots', {**scope, 'limit': 1})
            self.assertEqual((first_page['total'], first_page['nextOffset']), (3, 1))
            edit = self.call(port, 'edit_canvas', {**scope, 'plan': {'version': 1, 'steps': [
                {'id': 'added', 'type': 'Text', 'parameters': {'text': 'new'}}
            ], 'connections': []}})
            diff = self.call(port, 'list_snapshots', {'workflowId': scope['workflowId'],
                'revision': edit['revision'], 'snapshotId': checkpoint['id']})
            self.assertEqual(diff['snapshots'][0]['diff'], {'added': 1, 'removed': 0, 'changed': 0})
            self.assertEqual(external(port, 'derive_snapshot', {**scope, 'revision': edit['revision'],
                                                               'snapshotId': 'unknown', 'name': '失败'})[0], 400)
    def test_commerce_reference_error_identifies_the_source(self):
        from backend.services.canvas_mcp_bridge import CanvasMcpService
        rows, _ = CanvasMcpService._project_results([
            {'nodeId': 'preview', 'succeeded': False, 'failureCategory': 'commerce_reference', 'commerceSourceId': 'product-set'}
        ], include_images=False)
        self.assertEqual(rows[0]['errorCode'], 'node_commerce_reference')
        self.assertIn('product-set', rows[0]['error'])

    def call(self, port, method, args=None, token=TOKEN):
        status, body = external(port, method, args, token=token)
        self.assertEqual(status, 200, body)
        return body['result']

    def wait_for_run(self, port, workflow_id, run_id):
        for _ in range(100):
            result = self.call(port, 'get_workflow_run', {'workflowId': workflow_id, 'runId': run_id})
            if result['status'] != 'running':
                return result
            time.sleep(0.03)
        self.fail('Saved workflow did not finish')

    def test_blueprint_create_only_and_private_discovery(self):
        with running_server() as port:
            created = self.call(port, 'create_workflow', {'name': '片段源'})
            workflow_id = created['workflowId']
            edit = self.call(port, 'edit_canvas', {
                'workflowId': workflow_id, 'revision': created['revision'],
                'plan': {'version': 1, 'steps': [
                    {'id': 'source', 'type': 'Text', 'parameters': {'text': 'Bearer private-token'}},
                ], 'connections': []},
            })
            canvas = self.call(port, 'read_canvas', {'workflowId': workflow_id})
            source = {'workflowId': workflow_id, 'revision': edit['revision'],
                      'nodeIds': [canvas['nodes'][0]['id']], 'name': '同名', 'tags': ['精修'],
                      'description': 'C:\\private\\file'}
            first = self.call(port, 'save_blueprint', source)
            second = self.call(port, 'save_blueprint', source)
            self.assertNotEqual(first['id'], second['id'])
            self.assertEqual(first['revision'], edit['revision'])
            for extra in ({'blueprintId': first['id']}, {'groupId': 'g'}, {'nodeIds': []},
                          {'nodeIds': source['nodeIds'] + ['unknown']}, {'graph': {}}):
                self.assertEqual(external(port, 'save_blueprint', {**source, **extra})[0], 400)
            for method in ('delete_blueprint', 'update_blueprint', 'overwrite_blueprint'):
                self.assertEqual(external(port, method, {'blueprintId': first['id']})[0], 400)
            page = self.call(port, 'list_blueprints', {'query': '同名', 'tag': '精修', 'limit': 1})
            self.assertEqual((page['total'], page['nextOffset']), (2, 1))
            detail = self.call(port, 'get_blueprint', {'blueprintId': first['id']})
            self.assertEqual(detail['graph']['nodes'][0]['type'], 'Text')
            self.assertNotIn('private', json.dumps([first, page, detail]))
            self.call(port, 'undo_canvas', {'workflowId': workflow_id, 'revision': edit['revision']})
            self.assertEqual(self.call(port, 'read_canvas', {'workflowId': workflow_id})['totalNodes'], 0)

    def test_blueprint_imported_private_ids_have_safe_round_trip_references(self):
        from backend.services.subflow_blueprint_service import create_blueprint, export_blueprints, import_blueprints
        with running_server() as port:
            sample = create_blueprint({'name': '原件', 'graph': {'nodes': [{'id': 'a', 'type': 'Text'}]}})
            bundle = export_blueprints([sample['id']])
            bundle['blueprints'][0].update(id='/home/private/key', name='导入')
            import_blueprints(bundle)
            page = self.call(port, 'list_blueprints', {'query': '导入'})
            self.assertEqual(len(page['blueprints']), 1)
            public_id = page['blueprints'][0]['id']
            detail = self.call(port, 'get_blueprint', {'blueprintId': public_id})
            self.assertEqual(detail['id'], public_id)
            self.assertNotIn('private', json.dumps([page, detail]))

    def test_blueprint_insert_checks_scope_and_undo_restores_the_whole_graph(self):
        from backend.services.subflow_blueprint_service import create_blueprint
        with running_server() as port:
            record = create_blueprint({'name': '图组', 'graph': {
                'nodes': [
                    {'id': 'a', 'type': 'ImageImport', 'importMode': 'original',
                     'fileImport': {'name': 'hero.png', 'kind': 'image'}},
                    {'id': 'b', 'type': 'ImageGenerate', 'apiConfigId': 'missing', 'customTitle': 'sk-private'},
                ],
                'connections': [{'from': {'nodeId': 'a', 'port': 'image'}, 'to': {'nodeId': 'b', 'port': 'image'}}],
                'groups': [{'id': 'g', 'title': '组', 'nodeIds': ['a', 'b'], 'noteIds': ['n']}],
                'notes': [{'id': 'n', 'text': 'private'}],
            }})
            created = self.call(port, 'create_workflow', {'name': '图组目标'})
            target = {'workflowId': created['workflowId']}
            args = {**target, 'blueprintId': record['id'], 'revision': created['revision']}
            for field in ('workflowId', 'revision'):
                self.assertEqual(external(port, 'insert_blueprint', {**args, field: ''})[0], 400)
            result = self.call(port, 'insert_blueprint', args)
            self.assertEqual(external(port, 'insert_blueprint', args)[1]['errorCode'], 'stale_revision')
            self.assertEqual(result['unboundFileNodeIds'], result['nodeIds'][:1])
            self.assertEqual(result['degradedNodes'][0]['nodeId'], result['nodeIds'][1])
            self.assertNotIn('private', json.dumps(result))
            canvas = self.call(port, 'read_canvas', target)
            self.assertEqual(canvas['totalConnections'], 1)
            self.assertEqual(canvas['groups'][0]['nodeIds'], result['nodeIds'])
            saved = self.call(port, 'save_blueprint', {**target, 'revision': result['revision'],
                              'groupId': result['groupIds'][0], 'name': '整组'})
            self.assertEqual(saved['summary']['noteCount'], 1)
            self.call(port, 'undo_canvas', {**target, 'revision': result['revision']})
            restored = self.call(port, 'read_canvas', target)
            self.assertEqual((restored['totalNodes'], restored['groups'], restored['notes']), (0, [], []))

    def test_read_edit_run_and_undo_without_opening_an_editor(self):
        with running_server() as port:
            created = self.call(port, 'create_workflow', {'name': '无人值守工作流'})
            workflow_id = created['workflowId']
            self.assertEqual(self.call(port, 'list_workflows')['items'][0]['workflowId'], workflow_id)
            target = self.call(port, 'read_canvas', {'workflowId': workflow_id})
            self.assertIn('ImageImport', target['runnableTypes'])
            self.assertNotIn('FileImport', target['runnableTypes'])
            scope = {'workflowId': workflow_id, 'revision': target['revision']}
            edit = self.call(port, 'edit_canvas', {**scope, 'plan': {'version': 1, 'steps': [
                {'id': 'source', 'type': 'Text', 'parameters': {'text': '保存的原文'}},
                {'id': 'output', 'type': 'Text', 'parameters': {}, 'execute': False},
            ], 'connections': [{'from': {'ref': 'source', 'port': 'text'}, 'to': {'ref': 'output', 'port': 'text'}}]}})
            self.assertNotEqual(edit['revision'], scope['revision'])
            self.assertEqual(external(port, 'read_canvas', scope)[1]['errorCode'], 'stale_revision')
            self.assertEqual(external(port, 'run_workflow', scope)[1]['errorCode'], 'stale_revision')
            edit_scope = {'workflowId': workflow_id, 'revision': edit['revision']}
            changed = self.call(port, 'undo_canvas', edit_scope)
            self.assertTrue(changed['changed'])
            self.assertEqual(self.call(port, 'read_canvas', {'workflowId': workflow_id})['totalNodes'], 0)
            redo = self.call(port, 'redo_canvas', {'workflowId': workflow_id, 'revision': changed['revision']})
            output = edit['bindings']['output']
            run = self.call(port, 'run_workflow', {'workflowId': workflow_id, 'revision': redo['revision'], 'targetNodeId': output})
            result = self.wait_for_run(port, workflow_id, run['runId'])
            self.assertEqual(result['status'], 'completed', result)
            self.assertEqual({row['nodeId']: row.get('texts') for row in result['nodeResults']}[output], ['保存的原文'])
            self.assertEqual(self.call(port, 'read_canvas', {'workflowId': workflow_id})['totalNodes'], 2)
            self.assertEqual(request(port, '/api/canvas-mcp/editor', {})[0], 404)

    def test_library_changes_and_saved_workflow_survive_server_restart(self):
        with TemporaryDirectory() as directory:
            with running_server(data_dir=directory) as port:
                preset = self.call(port, 'save_prompt', {'name': '统一拍摄', 'content': '保留原包装文字'})
                created = self.call(port, 'create_workflow', {'name': '重开工作流'})
            with running_server(data_dir=directory) as port:
                self.assertEqual(self.call(port, 'list_prompts')['prompts'][0]['id'], preset['id'])
                self.assertEqual(self.call(port, 'read_canvas', {'workflowId': created['workflowId']})['revision'], created['revision'])

    def test_parallel_proposal_tools_removed(self):
        with running_server() as port:
            for method in ('preview_proposals', 'apply_proposals', 'refresh_proposal', 'save_proposals', 'read_proposals'):
                self.assertNotEqual(external(port, method, {})[0], 200)

    def prepare_history_pair(self, port):
        from backend.services import canvas_mcp_app_data as app

        directory = Path(app.storage_service.get_export_directory())
        directory.mkdir(parents=True, exist_ok=True)
        paths = [directory / 'first.png', directory / 'second.png']
        fixtures = Path(__file__).parent / 'fixtures'
        originals = [(fixtures / f'reference-{color}.png').read_bytes() for color in ('red', 'blue')]
        for path, original in zip(paths, originals):
            path.write_bytes(original)
        entries = {item['filename']: item for item in self.call(port, 'list_history')['items']}
        items = [{field: entries[path.name][field] for field in ('id', 'fileVersion')} for path in paths]
        keys = ['media:' + hashlib.sha256(original).hexdigest() for original in originals]
        return paths, originals, items, keys

    def test_visual_review_pins_history_compares_in_order_and_applies_edit(self):
        import base64
        from backend.services import canvas_mcp_app_data as app
        with running_server() as port:
            app.storage_service.put_document('session', media_configuration('https://fixture.test/v1'))
            created = self.call(port, 'create_workflow')
            scope = {key: created[key] for key in ('workflowId', 'revision')}
            paths, originals, items, keys = self.prepare_history_pair(port)
            targets = [{'historyId': item['id'], 'historyVersion': item['fileVersion']} for item in items[::-1]]
            result = self.call(port, 'read_visual_review', {**scope, 'targets': targets})
            self.assertEqual([row['historyId'] for row in result['snapshot']['targets']], [str(item['id']) for item in items[::-1]])
            self.assertIn('生成参数', result['snapshot']['targets'][0]['missing'])
            image = self.call(port, 'get_visual_review_image', {**scope, 'target': targets[0]})
            self.assertEqual(base64.b64decode(image['data']), originals[1])
            arguments = {**scope, 'targets': targets, 'strategy': 'edit', 'targetIndex': 0, 'refinement': '突出轮廓'}
            for method in ('preview_visual_refinement', 'apply_visual_refinement'):
                self.assertEqual(external(port, method, arguments)[1]['errorCode'], 'invalid_arguments')
            arguments.update(modelId='model', providerId='provider')
            preview = self.call(port, 'preview_visual_refinement', arguments)
            self.assertEqual(preview['plan']['steps'][0]['assetKey'], keys[1])
            applied = self.call(port, 'apply_visual_refinement', arguments)
            canvas = self.call(port, 'read_canvas', {'workflowId': scope['workflowId']})
            imported = next(node for node in canvas['nodes'] if node['type'] == 'ImageImport')
            self.assertEqual(imported['assets'], [keys[1]])
            self.assertNotEqual(applied['revision'], scope['revision'])
            scope['revision'] = applied['revision']
            paths[1].write_bytes(originals[0])
            status, _ = external(port, 'get_visual_review_image', {**scope, 'target': targets[0]})
            self.assertNotEqual(status, 200)
            self.assertEqual(self.call(port, 'get_visual_review_image', {**scope, 'target': {
                'sourceNodeId': imported['id'], 'assetKey': keys[1]}})['data'], image['data'])

    def test_cache_tools_clear_unused_assets_and_temporary_files_independently(self):
        from backend.services import canvas_mcp_storage

        with running_server() as port:
            store = canvas_mcp_storage.storage_service
            self.assertEqual(self.call(port, 'get_cache_usage'), {'mediaBytes': 0, 'mediaMB': 0})
            item = store.put_asset('image-import:unused', b'unused', 'image/png', 'image-import')
            stale = Path(store.assets_dir, item['relative_path'])
            stray = Path(store.assets_dir, 'old.png')
            temporary = Path(store.temp_dir, 'work.tmp')
            stray.write_bytes(b'stray')
            temporary.write_bytes(b'temporary')

            for method in ('clear_temporary_files', 'clear_unused_assets'):
                self.assertEqual(external(port, method, {'path': str(stale)})[0], 400)
                self.assertEqual(external(port, method, token='wrong-token')[0], 401)
            self.assertEqual(self.call(port, 'clear_temporary_files'),
                             {'temporaryDeleted': 1, 'temporaryFailed': 0, 'complete': True})
            self.assertTrue(stale.exists() and stray.exists())
            self.assertFalse(temporary.exists())
            temporary.write_bytes(b'new')
            assets = self.call(port, 'clear_unused_assets')
            self.assertTrue(assets['complete'], assets)
            self.assertEqual((assets['assetsDeleted'], assets['orphanFilesDeleted']), (1, 1))
            self.assertFalse(stale.exists() or stray.exists())
            self.assertTrue(temporary.exists())
            self.assertEqual(self.call(port, 'clear_unused_assets')['assetsDeleted'], 0)
            self.assertEqual(self.call(port, 'get_cache_usage')['mediaBytes'], 0)

    def test_unused_cleanup_releases_mcp_records_invalidated_by_an_external_save_or_workflow_deletion(self):
        from backend.services import canvas_mcp_storage as storage, workflow_service

        for operation in ('save', 'delete'):
            with self.subTest(operation=operation), running_server() as port:
                created = self.call(port, 'create_workflow')
                workflow_id = created['workflowId']
                paths, originals, items, keys = self.prepare_history_pair(port)
                imported = self.call(port, 'import_history', {
                    'workflowId': workflow_id, 'revision': created['revision'], 'items': items[:1]})
                self.call(port, 'edit_canvas', {
                    'workflowId': workflow_id, 'revision': imported['revision'],
                    'plan': {'version': 1, 'steps': [], 'deletes': [{'nodeId': imported['imported'][0]['nodeId']}]}})
                self.call(port, 'clear_unused_assets')
                store = storage.storage_service
                cached = Path(store.assets_dir, store.get_asset_info(keys[0])['relative_path'])
                self.assertTrue(cached.exists(), 'a usable MCP undo record still needs this file')
                saved = storage.read_saved_workflow(workflow_id)
                if operation == 'save':
                    storage.save_saved_workflow(workflow_id, saved['revision'],
                                                {**saved['document'], 'nodes': [{'id': 'new', 'type': 'Text'}]})
                    usage = self.call(port, 'get_cache_usage', {'workflowId': workflow_id})
                    self.assertEqual((usage['undoRecords'], usage['redoRecords'], usage['outdatedRecords']), (0, 0, 2))
                    self.assertTrue(cached.exists(), 'checking usage must not release any files')
                else:
                    self.assertTrue(workflow_service.delete_workflow(saved['name'], expected_workflow_id=workflow_id))

                status, _, result = request(port, '/api/storage/maintenance',
                                            {'action': 'clear-assets', 'mode': 'unused', 'keepKeys': [keys[0]]})
                self.assertEqual(status, 200, result)
                self.assertTrue(cached.exists(), 'the existing keepKeys contract protects explicitly retained files')
                if operation == 'delete':
                    status, _, result = request(port, '/api/storage/maintenance', {'action': 'clear-assets', 'mode': 'unused'})
                    self.assertEqual(status, 200, result)
                    self.assertEqual(result['assetsDeleted'], 1)
                else:
                    result = self.call(port, 'clear_unused_assets')
                    self.assertTrue(result['complete'])
                    self.assertEqual(result['assetsDeleted'], 1)
                self.assertFalse(cached.exists())
                self.assertEqual(paths[0].read_bytes(), originals[0])

    def test_legacy_imports_survive_both_cleanup_entry_points_until_undo_is_cleared(self):
        from backend.services import canvas_mcp_storage as storage

        with running_server() as port:
            store = storage.storage_service
            created = storage.create_saved_workflow('旧画布')
            workflow_id = created['workflowId']
            nodes = [{'id': 'old', 'type': 'ImageImport'},
                     {'id': 'other', 'type': 'ImageImport', 'data': {'imageImportAssetKey': 'image-import:custom'}}]
            images = [b'old import', b'explicit import']
            files = []
            for key, content in zip(('image-import:old', 'image-import:custom'), images):
                asset = store.put_asset(key, content, 'image/png', 'image-import')
                files.append(Path(store.assets_dir, asset['relative_path']))
            saved = storage.save_saved_workflow(workflow_id, created['revision'], {**created['document'], 'nodes': nodes})
            deleted = self.call(port, 'edit_canvas', {
                'workflowId': workflow_id, 'revision': saved['revision'],
                'plan': {'version': 1, 'steps': [], 'deletes': [{'nodeId': node['id']} for node in nodes]}})
            self.assertTrue(self.call(port, 'clear_unused_assets')['complete'])
            self.assertEqual(request(port, '/api/storage/maintenance', {'action': 'clear-assets', 'mode': 'unused'})[0], 200)
            self.assertEqual([path.read_bytes() for path in files], images)
            # The restored workflow is saved even if releasing the spent undo record temporarily fails.
            with patch.object(storage, 'release_workflow_undo_records', side_effect=OSError('busy')):
                restored = self.call(port, 'undo_canvas', {'workflowId': workflow_id, 'revision': deleted['revision']})
            self.assertEqual(len(storage.read_saved_workflow(workflow_id)['document']['nodes']), 2)
            self.assertEqual([path.read_bytes() for path in files], images)
            redone = self.call(port, 'redo_canvas', {'workflowId': workflow_id, 'revision': restored['revision']})
            cleared = self.call(port, 'clear_canvas_undo', {'workflowId': workflow_id, 'revision': redone['revision']})
            self.assertEqual(cleared['assetsDeleted'], 2)
            self.assertFalse(any(path.exists() for path in files))

    def test_cache_reports_mcp_history_and_clears_only_the_selected_workflows_records(self):
        from backend.services import canvas_mcp_storage

        with running_server() as port:
            storage_service = canvas_mcp_storage.storage_service
            while not storage_service.scan_saved_media_integrity_page()['complete']:
                pass
            first = self.call(port, 'create_workflow', {'name': '第一个'})
            second = self.call(port, 'create_workflow', {'name': '第二个'})
            paths, originals, items, keys = self.prepare_history_pair(port)
            first_id, second_id = first['workflowId'], second['workflowId']
            imported = self.call(port, 'import_history', {
                'workflowId': first_id, 'revision': first['revision'], 'items': items})
            shared = self.call(port, 'import_history', {
                'workflowId': second_id, 'revision': second['revision'], 'items': items[1:]})
            files = [Path(storage_service.assets_dir, storage_service.get_asset_info(key)['relative_path'])
                     for key in keys]
            deleted = self.call(port, 'edit_canvas', {
                'workflowId': first_id, 'revision': imported['revision'],
                'plan': {'version': 1, 'steps': [], 'deletes': [{'nodeId': row['nodeId']} for row in imported['imported']]}})
            scope = {'workflowId': first_id, 'revision': deleted['revision']}
            usage = self.call(port, 'get_cache_usage', {'workflowId': first_id})
            self.assertEqual((usage['undoRecords'], usage['redoRecords']), (2, 0))
            self.assertEqual(usage['mediaBytes'], sum(map(len, originals)))
            self.assertEqual(usage['mediaMB'], usage['mediaBytes'] / (1024 * 1024))
            self.assertTrue(all(path.exists() for path in files))
            self.assertEqual(self.call(port, 'get_cache_usage', {'workflowId': second_id})['undoRecords'], 1)

            restored = self.call(port, 'undo_canvas', scope)
            self.assertEqual(self.call(port, 'read_canvas', {'workflowId': first_id})['totalNodes'], 2)
            self.assertEqual(self.call(port, 'get_cache_usage', {'workflowId': first_id})['redoRecords'], 1)
            removed = self.call(port, 'redo_canvas', {'workflowId': first_id, 'revision': restored['revision']})
            current = {'workflowId': first_id, 'revision': removed['revision']}
            self.assertEqual(external(port, 'clear_canvas_undo', scope)[1]['errorCode'], 'stale_revision')
            self.assertEqual(external(port, 'clear_canvas_undo', current, token='wrong-token')[0], 401)
            self.assertTrue(files[0].exists())

            with patch.object(canvas_mcp_storage, 'release_workflow_undo_records', side_effect=OSError('busy')):
                self.assertEqual(external(port, 'clear_canvas_undo', current)[1]['errorCode'], 'storage_unavailable')
            self.assertTrue(files[0].exists())
            self.assertEqual(self.call(port, 'get_cache_usage', {'workflowId': first_id})['undoRecords'], 2)
            with patch.object(storage_service, '_delete_cache_candidates', side_effect=OSError('file busy')):
                cleared = self.call(port, 'clear_canvas_undo', current)
                self.assertEqual(cleared['recordsCleared'], 2)
                self.assertGreaterEqual(cleared['filesPending'], 1)
                self.assertTrue(files[0].exists())
            self.assertEqual(cleared['revision'], removed['revision'])
            retried = self.call(port, 'clear_canvas_undo', current)
            self.assertEqual((retried['recordsCleared'], retried['assetsDeleted'], retried['filesPending']), (0, 1, 0))
            self.assertFalse(self.call(port, 'undo_canvas', current)['changed'])
            self.assertFalse(self.call(port, 'redo_canvas', current)['changed'])
            self.assertFalse(files[0].exists())
            self.assertEqual(files[1].read_bytes(), originals[1])
            self.assertEqual([path.read_bytes() for path in paths], originals)
            undone = self.call(port, 'undo_canvas', {'workflowId': second_id, 'revision': shared['revision']})
            self.assertTrue(undone['changed'])
            other = self.call(port, 'get_cache_usage', {'workflowId': second_id})
            self.assertEqual((other['undoRecords'], other['redoRecords']), (0, 1))
            self.assertTrue(files[1].exists())
            self.assertEqual(self.call(port, 'clear_canvas_undo', {
                'workflowId': second_id, 'revision': undone['revision']})['recordsCleared'], 1)
            self.assertFalse(files[1].exists())
            self.assertEqual(paths[1].read_bytes(), originals[1])

    def test_batch_history_import_reopens_with_each_original_owned_by_its_node(self):
        from backend.services import canvas_mcp_app_data as app

        with TemporaryDirectory() as directory:
            with running_server(data_dir=directory) as port:
                created = self.call(port, 'create_workflow')
                workflow = created['workflowId']
                _, originals, items, keys = self.prepare_history_pair(port)
                result = self.call(port, 'import_history', {
                    'workflowId': workflow, 'revision': created['revision'], 'items': items})
                imported = result['imported']
                self.assertEqual([{k: row[k] for k in ('id', 'fileVersion')} for row in imported], items)
            with running_server(data_dir=directory) as port:
                canvas = self.call(port, 'read_canvas', {'workflowId': workflow})
                self.assertEqual(canvas['totalNodes'], 2)
                nodes = {node['id']: node for node in canvas['nodes']}
                with closing(sqlite3.connect(app.storage_service.database_path)) as db:
                    for row, key, original in zip(imported, keys, originals):
                        node = nodes[row['nodeId']]
                        self.assertEqual(node['type'], 'ImageImport')
                        self.assertEqual(node['assets'], [key])
                        self.assertEqual(app.storage_service.get_asset(key)[1], original)
                        self.assertEqual(db.execute('SELECT workflow_id, owner_type, owner_id FROM media_asset_owner_items '
                                                    'WHERE asset_key=?', (key,)).fetchall(),
                                         [(workflow, 'workflow-import', node['id'])])
                    self.assertEqual(db.execute('SELECT asset_key FROM media_operation_owner_items').fetchall(), [])

    def test_batch_history_import_never_publishes_first_original_when_second_changes(self):
        from backend.services import canvas_mcp_app_data as app

        with TemporaryDirectory() as directory:
            with running_server(data_dir=directory) as port:
                created = self.call(port, 'create_workflow')
                workflow = created['workflowId']
                paths, _, items, keys = self.prepare_history_pair(port)
                read_original = app.history_media
                reads = []

                def replace_before_second_read(args):
                    reads.append(args['id'])
                    if args['id'] == items[1]['id']:
                        with closing(sqlite3.connect(app.storage_service.database_path)) as db:
                            self.assertEqual(db.execute('SELECT asset_key FROM media_operation_owner_items').fetchall(), [])
                            self.assertIsNone(db.execute('SELECT asset_key FROM assets WHERE asset_key=?', (keys[0],)).fetchone())
                        previous = paths[1].stat()
                        replacement = paths[1].with_suffix('.new')
                        replacement.write_bytes((Path(__file__).parent / 'fixtures/reference-green.png').read_bytes())
                        os.utime(replacement, ns=(previous.st_atime_ns, previous.st_mtime_ns))
                        replacement.replace(paths[1])
                    return read_original(args)

                with patch.object(app, 'history_media', side_effect=replace_before_second_read):
                    status, error = external(port, 'import_history', {
                        'workflowId': workflow, 'revision': created['revision'], 'items': items})
                self.assertEqual(reads, [item['id'] for item in items])
                self.assertGreaterEqual(status, 400, error)
                self.assertEqual(error['errorCode'], 'stale_history', error)
                with closing(sqlite3.connect(app.storage_service.database_path)) as db:
                    self.assertEqual(db.execute('SELECT asset_key FROM assets WHERE asset_key IN (?, ?)', keys).fetchall(), [])
                    self.assertEqual(db.execute('SELECT asset_key FROM media_operation_owner_items').fetchall(), [])
                    self.assertEqual(db.execute('SELECT asset_key FROM media_asset_owner_items '
                                                'WHERE workflow_id=?', (workflow,)).fetchall(), [])
                    self.assertEqual(db.execute('SELECT asset_key FROM media_asset_refs WHERE asset_key IN (?, ?)',
                                                keys).fetchall(), [])
            with running_server(data_dir=directory) as port:
                canvas = self.call(port, 'read_canvas', {'workflowId': workflow})
                self.assertEqual(canvas['totalNodes'], 0)
                self.assertEqual(canvas['revision'], created['revision'])


    def test_run_saved_image_with_a_receipt_returns_safe_step_instead_of_resubmitting(self):
        from backend.services import canvas_mcp_storage as storage
        with running_server() as port:
            initial = storage.create_saved_workflow()
            identity = initial['workflowId']
            rows = [{'id': step, 'type': 'ImageGenerate', 'prompt': 'offline', 'apiConfigId': 'm',
                     'concurrentRequestStatus': {'total': 1, 'requests': [
                         {'index': 0, 'status': 'failed', 'recovery': step,
                          'error': 'https://private.invalid/failure?sig=fixture'}]}}
                    for step in ('response', 'save', 'publish')]
            saved = storage.save_saved_workflow(identity, initial['revision'], {**initial['document'], 'nodes': rows})
            for stage, hint in [('response', '计费'), ('save', '本地保存'), ('publish', '发布')]:
                with self.subTest(stage=stage):
                    launched = self.call(port, 'run_workflow', {
                        'workflowId': identity, 'revision': saved['revision'], 'nodeIds': [stage]})
                    run = self.wait_for_run(port, identity, launched['runId'])
                    self.assertEqual(run['status'], 'failed', run)
                    self.assertNotIn('private.invalid', json.dumps(run))
                    row, = run['nodeResults']
                    self.assertEqual(row['nodeId'], stage)
                    self.assertEqual(row['errorCode'], 'node_image_recovery_required')
                    self.assertIn(hint, row['error'])

    def test_async_task_checkpoint_and_delivery_in_saved_workflow(self):
        from backend.services import canvas_mcp_app_data as app, canvas_mcp_storage as storage
        checkpoints = []
        with running_server() as port, image_provider(on_poll=lambda: checkpoints.append(
                storage.read_saved_workflow(workflow_id)['document']['nodes'][0])) as (endpoint, requests):
            app.storage_service.put_document('session', media_configuration(endpoint, video=True, alias='local-video'))
            self.assertEqual(self.call(port, 'list_models'), {'models': []})
            available = self.call(port, 'list_models', {'taskType': 'video'})['models']
            self.assertEqual(available, [{'id': 'model', 'modelId': 'local-video', 'name': 'Video',
                                          'providers': [{'id': 'provider', 'name': 'Local provider'}]}])
            workflow = storage.create_saved_workflow()
            workflow_id = workflow['workflowId']
            video = {'type': 'VideoGenerate', 'id': 'video', 'apiConfigId': 'model', 'providerId': 'provider', 'prompt': 'pan'}
            saved = storage.save_saved_workflow(workflow_id, workflow['revision'], {**workflow['document'], 'nodes': [video]})
            args = {'workflowId': workflow_id, 'revision': saved['revision']}
            started = self.call(port, 'run_workflow', args)
            run = self.wait_for_run(port, workflow_id, started['runId'])
            self.assertEqual(run['status'], 'completed', run)
            self.assertEqual([p for p, _ in requests], ['/v1/videos', '/v1/videos/job-1', '/v1/videos/job-1/content'])
            self.assertEqual(checkpoints[0]['videoId'], 'job-1')
            pending = checkpoints[0]['mediaTaskBinding']
            self.assertEqual(pending['localStatus'], 'waiting')
            self.assertNotIn('local-test-key', json.dumps(pending))
            complete = storage.read_saved_workflow(workflow_id)['document']['nodes'][0]['mediaTaskBinding']
            self.assertEqual(complete['localTaskId'], pending['localTaskId'])
            self.assertEqual(complete['assetId'], run['nodeResults'][0]['mediaAssetKeys'][0])
            self.assertEqual(complete['counts'], {'generation': 1, 'poll': 1, 'download': 1})
            self.assertEqual(app.storage_service.get_asset(complete['assetId'])[1], VIDEO_BYTES)

    def test_run_uses_saved_model_and_persists_generated_image_without_any_window(self):
        from backend.services import canvas_mcp_app_data as app
        with running_server() as port, image_provider() as (endpoint, requests):
            app.storage_service.put_document('session', media_configuration(endpoint))
            self.assertEqual(self.call(port, 'list_models')['models'][0]['id'], 'model')
            created = self.call(port, 'create_workflow', {'name': '后台生图'})
            workflow_id = created['workflowId']
            edited = self.call(port, 'edit_canvas', {
                'workflowId': workflow_id, 'revision': created['revision'], 'plan': {'version': 1, 'steps': [{
                    'id': 'image', 'type': 'ImageGenerate', 'parameters': {'prompt': '生成测试图片'},
                    'modelId': 'model', 'providerId': 'provider',
                }]},
            })
            node_id = edited['bindings']['image']
            started = self.call(port, 'run_workflow', {'workflowId': workflow_id, 'revision': edited['revision']})
            run = self.wait_for_run(port, workflow_id, started['runId'])
            self.assertEqual(run['status'], 'completed', run)
            self.assertEqual([path for path, _ in requests], ['/v1/images/generations'])
            self.assertEqual(requests[0][1]['prompt'], '生成测试图片')
            image = self.call(port, 'get_run_image', {'workflowId': workflow_id, 'runId': run['runId'], 'nodeId': node_id})
            self.assertEqual(base64.b64decode(image['data']), base64.b64decode(PNG))
            state = self.call(port, 'read_canvas', {'workflowId': workflow_id})
            self.assertEqual(state['nodes'][0]['assets'], run['nodeResults'][0]['mediaAssetKeys'])
            self.assertEqual(len(state['nodes'][0]['assets']), 1)
            self.assertNotIn('local-test-key', json.dumps(state))

    def test_gif_and_svg_results_keep_their_bytes_in_history_and_mcp(self):
        from backend.services import canvas_mcp_app_data as app

        gif = bytes.fromhex('47494638396101000100800000000000ffffff21ff0b4e45545343415045322e300301000000'
                            '21f904000a0000002c0000000001000100000202440100'
                            '21f904000a0000002c00000000010001000002024c01003b')
        svg = b'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><path d="M0 0h8v8H0z"/></svg>'
        originals = {'gif': gif, 'svg': svg}
        formats = {name: base64.b64encode(original).decode('ascii') for name, original in originals.items()}
        with running_server() as port, image_provider(formats=formats) as (endpoint, requests):
            app.storage_service.put_document('session', media_configuration(endpoint, alias='gpt-image-2.6-flare'))
            created = self.call(port, 'create_workflow', {'name': '后台动图和矢量图'})
            workflow_id = created['workflowId']
            edited = self.call(port, 'edit_canvas', {
                'workflowId': workflow_id, 'revision': created['revision'], 'plan': {'version': 1, 'steps': [
                    {'id': name, 'type': 'ImageGenerate', 'modelId': 'model', 'providerId': 'provider',
                     'parameters': {'prompt': name, 'protocolParams': {'output_format': name}}}
                    for name in formats
                ]},
            })
            started = self.call(port, 'run_workflow', {'workflowId': workflow_id, 'revision': edited['revision']})
            run = self.wait_for_run(port, workflow_id, started['runId'])
            self.assertEqual(run['status'], 'completed', run)
            self.assertEqual(run['historySaved'], 2, run)
            self.assertCountEqual([request['output_format'] for _, request in requests], formats)
            history_directory = Path(app.storage_service.get_export_directory())
            for name, original in originals.items():
                with self.subTest(output=name):
                    node_id = edited['bindings'][name]
                    image = self.call(port, 'get_run_image', {'workflowId': workflow_id, 'runId': run['runId'], 'nodeId': node_id})
                    self.assertEqual(image['mimeType'], 'image/svg+xml' if name == 'svg' else 'image/gif')
                    self.assertEqual(base64.b64decode(image['data']), original)
                    self.assertEqual([path.read_bytes() for path in history_directory.glob(f'*.{name}')], [original])

    def test_run_reservation_survives_window_close_and_excludes_concurrent_launch_and_edit(self):
        from concurrent.futures import ThreadPoolExecutor
        from backend.services import canvas_mcp_app_data as app, canvas_mcp_storage as storage, workflow_service
        from backend.services.canvas_mcp_bridge import CanvasMcpError, CanvasMcpService

        requested, release = threading.Event(), threading.Event()
        with running_server() as port, image_provider({'held': (requested, release)}) as (endpoint, requests):
            app.storage_service.put_document('session', media_configuration(endpoint))
            initial = storage.create_saved_workflow('Run')
            key = initial['workflowId']
            node = {'type': 'ImageGenerate', 'id': 'image', 'prompt': 'held', 'apiConfigId': 'model', 'providerId': 'provider'}
            text = {'type': 'Text', 'id': 'text', 'text': 'independent'}
            saved = storage.save_saved_workflow(key, initial['revision'], {**initial['document'], 'nodes': [node, text]})
            scope = {'workflowId': key, 'revision': saved['revision']}

            def register(sequence, dirty=None):
                tabs = [] if dirty is None else [{'workflowId': key, 'dirty': dirty}]
                self.assertEqual(200, request(port, '/api/workflow-occupancy',
                                              {'windowId': 'w' * 24, 'sequence': sequence, 'tabs': tabs})[0])

            register(1, True)
            self.assertEqual('workflow_dirty', external(port, 'run_workflow', scope)[1]['errorCode'])
            register(2, False)
            batch = {**scope, 'sourceNodeIds': ['image'], 'run': True}
            self.assertEqual('workflow_open', external(port, 'generate_image_batch', batch)[1]['errorCode'])
            try:
                with ThreadPoolExecutor(max_workers=2) as pool:
                    launch = {**scope, 'nodeIds': ['image']}
                    results = sorted(pool.map(lambda _: external(port, 'run_workflow', launch), range(2)), key=lambda r: r[0])
                self.assertEqual([200, 409], [status for status, _ in results], results)
                self.assertEqual('workflow_running', results[1][1]['errorCode'])
                run_id = results[0][1]['result']['runId']
                self.assertTrue(requested.wait(8))
                register(3)
                query = {'workflowId': key, 'runId': run_id}
                self.assertEqual('running', self.call(port, 'get_workflow_run', query)['status'])
                self.assertEqual({'image', 'text'}, set(self.call(port, 'preview_workflow_run', scope)['nodeIds']))
                self.assertEqual('workflow_running', external(port, 'undo_canvas', scope)[1]['errorCode'])
                other = CanvasMcpService(TOKEN)
                try:
                    with self.assertRaises(CanvasMcpError) as raised:
                        other.call('run_workflow', scope)
                    self.assertEqual('workflow_running', raised.exception.code)
                finally:
                    other.close()
                with self.assertRaises(workflow_service.WorkflowIdentityConflict):
                    workflow_service.save_workflow('Run', json.dumps(saved['document']).encode())
                with self.assertRaises(workflow_service.WorkflowIdentityConflict):
                    workflow_service.delete_workflow('Run')
                self.assertEqual(scope['revision'], storage.read_saved_workflow(key)['revision'])
                register(4, True)
                self.assertEqual(1, self.call(port, 'stop_workflow', scope)['stopped'])
            finally:
                release.set()
            stopped = self.wait_for_run(port, key, run_id)
            self.assertEqual('stopped', stopped['status'])
            scope['revision'] = stopped['revision']
            self.assertEqual(1, len(requests))
            self.assertEqual('workflow_dirty', external(port, 'run_workflow', scope)[1]['errorCode'])
            register(5, False)
            # Keep the stopped image's recovery receipt intact.
            started = self.call(port, 'run_workflow', {**scope, 'nodeIds': ['text']})
            self.assertEqual('completed', self.wait_for_run(port, key, started['runId'])['status'])
            current = storage.read_saved_workflow(key)
            self.assertEqual('open', current['editorStatus'])
            self.assertEqual('workflow_open', external(port, 'undo_canvas', {**scope, 'revision': current['revision']})[1]['errorCode'])
            register(6)
            self.assertTrue(workflow_service.delete_workflow('Run'))

    def test_launch_rechecks_editor_and_revision_after_validation(self):
        from backend.services import canvas_mcp_storage as storage, workflow_occupancy
        from backend.services.canvas_mcp_bridge import CanvasMcpError, CanvasMcpService

        with running_server():
            service = CanvasMcpService(TOKEN)
            initial = storage.create_saved_workflow()
            key = initial['workflowId']
            scope = {'workflowId': key, 'revision': initial['revision']}

            def validate(method, *_args, **_kwargs):
                self.assertEqual('validate_run', method)
                change()
                return {'result': {'unsupportedNodeIds': [], 'nodeIds': ['a']}}

            def mark_dirty():
                workflow_occupancy.register({'windowId': 'w' * 24, 'sequence': 1, 'tabs': [{'workflowId': key, 'dirty': True}]})

            def replace():
                storage.save_saved_workflow(key, initial['revision'], {**initial['document'], 'name': 'other'})

            with patch.object(service, '_worker', side_effect=validate):
                for change, expected in [(mark_dirty, 'workflow_dirty'), (replace, 'stale_revision')]:
                    with self.assertRaises(CanvasMcpError) as raised:
                        service.call('run_workflow', scope)
                    self.assertEqual(expected, raised.exception.code)
                    self.assertFalse(service._runs)
                    workflow_occupancy.register({'windowId': 'w' * 24, 'sequence': 2, 'tabs': []})
            service.close()

    def test_committed_node_survives_a_stop_or_external_revision_change(self):
        from backend.services import canvas_mcp_app_data as app, canvas_mcp_storage as storage
        for external_edit in (False, True):
            with self.subTest(external_edit=external_edit), running_server() as port:
                requested, release = threading.Event(), threading.Event()
                with image_provider({'B': (requested, release)}) as (endpoint, _):
                    app.storage_service.put_document('session', media_configuration(endpoint, model='m', provider='p'))
                    initial = storage.create_saved_workflow()
                    identity = initial['workflowId']
                    nodes = [{'id': name, 'type': 'ImageGenerate', 'prompt': name, 'apiConfigId': 'm', 'providerId': 'p'} for name in ('A', 'B')]
                    saved = storage.save_saved_workflow(identity, initial['revision'], {**initial['document'], 'nodes': nodes})
                    scope = {'workflowId': identity, 'revision': saved['revision']}
                    started = self.call(port, 'run_workflow', scope)
                    try:
                        self.assertTrue(requested.wait(5))
                        current = storage.read_saved_workflow(identity)
                        self.assertNotEqual(saved['revision'], current['revision'])
                        self.assertTrue(current['document']['nodes'][0]['mediaAssetKeys'])
                        if external_edit:
                            from backend.services.canvas_mcp_bridge import CanvasMcpError
                            replacement = {**current['document'], 'name': 'external'}
                            with self.assertRaises(CanvasMcpError) as conflict:
                                storage.save_saved_workflow(identity, current['revision'], replacement)
                            self.assertEqual('workflow_running', conflict.exception.code)
                            # A writer outside CainFlow can still bypass advisory locks.
                            Path(storage.get_safe_path(current['name'])).write_text(json.dumps(replacement), encoding='utf-8')
                        else:
                            self.assertEqual(1, self.call(port, 'stop_workflow', {**scope, 'nodeIds': ['B']})['stopped'])
                    finally:
                        release.set()
                    run = self.wait_for_run(port, identity, started['runId'])
                    self.assertEqual('failed' if external_edit else 'cancelled', run['status'], run)
                    if external_edit:
                        self.assertEqual('stale_revision', run['errorCode'])
                        self.assertEqual('external', storage.read_saved_workflow(identity)['document']['name'])
                    self.assertEqual(1, run['historySaved'])
                    image = self.call(port, 'get_run_image', {'workflowId': identity, 'runId': started['runId'], 'nodeId': 'A'})
                    self.assertEqual(PNG, image['data'])
                    self.assertEqual(1, len(list(Path(app.storage_service.get_export_directory()).glob('*.png'))))
                    current = storage.read_saved_workflow(identity)
                    storage.save_saved_workflow(identity, current['revision'], current['document'])

    def test_stops_held_provider_requests_by_node_and_by_run(self):
        from backend.services import canvas_mcp_app_data as app

        stopped_request, stopped_release = threading.Event(), threading.Event()
        surviving_request, surviving_release = threading.Event(), threading.Event()
        holds = {'取消分支': (stopped_request, stopped_release), '保留分支': (surviving_request, surviving_release)}
        with running_server() as port, image_provider(holds) as (endpoint, requests):
            app.storage_service.put_document('session', media_configuration(endpoint))
            created = self.call(port, 'create_workflow', {'name': '后台停止生图'})
            workflow_id = created['workflowId']
            edit = self.call(port, 'edit_canvas', {
                'workflowId': workflow_id, 'revision': created['revision'], 'plan': {'version': 1, 'steps': [
                    {'id': ref, 'type': 'ImageGenerate', 'parameters': {'prompt': prompt},
                     'modelId': 'model', 'providerId': 'provider'}
                    for ref, prompt in [('stopped', '取消分支'), ('surviving', '保留分支')]
                ]},
            })
            stopped_id = edit['bindings']['stopped']
            surviving_id = edit['bindings']['surviving']
            scope = {'workflowId': workflow_id, 'revision': edit['revision']}
            started = self.call(port, 'run_workflow', scope)
            self.assertTrue(stopped_request.wait(5), 'The first branch did not reach the provider')

            self.assertEqual(self.call(port, 'stop_workflow', {**scope, 'nodeIds': [stopped_id]})['stopped'], 1)
            self.assertTrue(surviving_request.wait(5), 'The independent branch did not continue after cancellation')
            surviving_release.set()
            run = self.wait_for_run(port, workflow_id, started['runId'])
            self.assertEqual(run['status'], 'cancelled', run)
            results = {result['nodeId']: result for result in run['nodeResults']}
            self.assertEqual(results[stopped_id]['errorCode'], 'node_cancelled')
            self.assertTrue(results[surviving_id]['succeeded'])
            self.assertEqual(len(results[surviving_id]['mediaAssetKeys']), 1)
            self.assertEqual(run['historySaved'], 1)
            self.assertEqual(run['historySaveFailures'], 0)

            stopped_request.clear()
            scope['revision'] = run['revision']
            started = self.call(port, 'run_workflow', {**scope, 'targetNodeId': stopped_id})
            blocked = self.wait_for_run(port, workflow_id, started['runId'])
            self.assertEqual(blocked['nodeResults'][0]['errorCode'], 'node_image_recovery_required')
            self.assertFalse(stopped_request.is_set())
            fresh = self.call(port, 'edit_canvas', {**scope, 'revision': blocked['revision'], 'plan': {
                'version': 1, 'steps': [{'id': ref, 'type': 'ImageGenerate', 'modelId': 'model', 'providerId': 'provider',
                                        'parameters': {'prompt': '取消分支'}} for ref in ('whole', 'shutdown')]}})
            scope['revision'] = fresh['revision']
            whole_id = fresh['bindings']['whole']
            started = self.call(port, 'run_workflow', {**scope, 'targetNodeId': whole_id})
            self.assertTrue(stopped_request.wait(5), 'The targeted run did not reach the provider')
            self.assertCountEqual([payload['prompt'] for _, payload in requests], ['取消分支', '保留分支', '取消分支'])
            self.assertEqual(external(port, 'stop_workflow', {**scope, 'nodeIds': [surviving_id]})[0], 400)
            self.assertEqual(self.call(port, 'stop_workflow', scope)['stopped'], 1)
            run = self.wait_for_run(port, workflow_id, started['runId'])
            self.assertEqual(run['status'], 'stopped', run)
            self.assertEqual([(row['nodeId'], row['errorCode']) for row in run['nodeResults']],
                             [(whole_id, 'node_cancelled')])
            stopped_request.clear()
            scope['revision'] = run['revision']
            self.call(port, 'run_workflow', {**scope, 'targetNodeId': fresh['bindings']['shutdown']})
            self.assertTrue(stopped_request.wait(5), 'The last run did not reach the provider before shutdown')
            self.assertEqual(settings(port, 'set_enabled', enabled=False)[2]['enabled'], False)
            stopped_release.set()
            self.assertEqual(settings(port, 'set_enabled', enabled=True)[2]['enabled'], True)
            self.assertEqual(self.call(port, 'read_canvas', {'workflowId': workflow_id})['revision'], scope['revision'])
            self.assertEqual(self.call(port, 'list_history')['total'], 1)

    def test_requires_explicit_workflow_and_rejects_editor_scope(self):
        with running_server() as port:
            self.assertEqual(external(port, 'read_canvas')[0], 400)
            self.assertEqual(external(port, 'read_canvas', {'editorId': 'old', 'workflowId': 'unknown'})[0], 400)
            self.assertEqual(external(port, 'run_workflow', {'workflowId': 'unknown'})[0], 400)
            self.assertEqual(external(port, 'read_canvas', {'workflowId': 'unknown'})[0], 404)
            self.assertEqual(external(port, 'edit_canvas', {'workflowId': '../escape', 'revision': 'a', 'plan': {}})[0], 400)

    def test_missing_node_runtime_is_reported_without_a_browser_fallback(self):
        with running_server() as port, patch.dict(os.environ, {'CAINFLOW_NODE_PATH': 'relative/not-allowed'}):
            self.assertFalse(settings(port, 'status')[2]['runtimeAvailable'])
            created = self.call(port, 'create_workflow', {'name': '缺运行时'})
            status, body = external(port, 'read_canvas', {'workflowId': created['workflowId']})
            self.assertEqual((status, body['errorCode']), (503, 'runtime_unavailable'))

    def test_settings_toggle_reuses_client_configuration(self):
        with running_server(None) as port:
            status, headers, disabled = settings(port, 'status')
            self.assertEqual(status, 200)
            self.assertEqual(headers.get('Cache-Control'), 'no-store')
            self.assertFalse(disabled['enabled'])
            self.assertEqual(settings(port, 'connection_config')[0], 409)
            self.assertEqual(settings(port, 'set_enabled', enabled=1)[0], 400)
            self.assertEqual(settings(port, 'set_enabled', enabled=True)[0], 200)
            status, _, setup = settings(port, 'connection_config')
            self.assertEqual(status, 200)
            client = setup['config']['mcpServers']['cainflow-canvas']
            token = client['env']['CAINFLOW_MCP_TOKEN']
            self.assertGreaterEqual(len(token), 32)
            self.assertNotIn(token, json.dumps(settings(port, 'status')[2]))
            self.assertEqual(client['args'][-2], '--instance')
            self.assertRegex(client['args'][-1], r'^[0-9a-f]{64}$')
            self.assertFalse(settings(port, 'set_enabled', enabled=False)[2]['enabled'])
            self.assertEqual(external(port, 'list_workflows', token=token)[0], 404)
            self.assertTrue(settings(port, 'set_enabled', enabled=True)[2]['enabled'])
            self.assertEqual(settings(port, 'connection_config')[2], setup)

    def test_settings_persist_across_server_restarts(self):
        with TemporaryDirectory() as directory:
            with running_server(TOKEN, directory) as port:
                self.assertTrue(settings(port, 'status')[2]['enabled'])
                self.assertFalse(settings(port, 'set_enabled', enabled=False)[2]['enabled'])
            with running_server(TOKEN, directory) as port:
                self.assertFalse(settings(port, 'status')[2]['enabled'])
                self.assertTrue(settings(port, 'set_enabled', enabled=True)[2]['enabled'])
            with running_server(None, directory) as port:
                self.assertTrue(settings(port, 'status')[2]['enabled'])
                self.assertEqual(settings(port, 'connection_config')[2]['config']['mcpServers']['cainflow-canvas']['env']['CAINFLOW_MCP_TOKEN'], TOKEN)

    def test_invalid_settings_file_is_private_and_fails_closed(self):
        with TemporaryDirectory(dir=os.getcwd()) as directory:
            private = Path(directory) / '.canvas-mcp'
            private.mkdir()
            (private / 'settings.state').write_text('{"enabled":true,"token":"invalid"}', encoding='utf-8')
            with running_server(TOKEN, directory) as port:
                self.assertFalse(settings(port, 'status')[2]['enabled'])
                client = http.client.HTTPConnection('127.0.0.1', port, timeout=2)
                try:
                    client.request('GET', f'/{Path(directory).name}/.canvas-mcp/settings.state')
                    self.assertEqual(client.getresponse().status, 404)
                finally:
                    client.close()

    def test_packaged_copy_provisions_the_adapter_at_a_stable_path(self):
        with TemporaryDirectory() as data_dir, TemporaryDirectory() as bundle_dir, \
                patch.object(sys, 'frozen', True, create=True), patch('backend.config.STATIC_ROOT', bundle_dir), \
                running_server(TOKEN, data_dir) as port:
            self.assertFalse(settings(port, 'status')[2]['stdioAvailable'])
            self.assertEqual(settings(port, 'connection_config')[0], 409)
            files = {'canvas_mcp.py': b'# bundled adapter\n', 'requirements-mcp.txt': b'mcp==2.3.0\n'}
            for name, body in files.items():
                (Path(bundle_dir) / name).write_bytes(body)
            status = settings(port, 'status')[2]
            self.assertTrue(status['stdioAvailable'])
            private = Path(data_dir) / '.canvas-mcp'
            self.assertFalse(private.exists(), 'status never extracts the bundled files')
            _, _, setup = settings(port, 'connection_config')
            client = setup['config']['mcpServers']['cainflow-canvas']
            self.assertEqual(client['command'], 'python' if os.name == 'nt' else 'python3')
            self.assertEqual(Path(client['args'][0]), private / 'canvas_mcp.py')
            self.assertEqual(status['installCommand'], setup['installCommand'])
            for name, body in files.items():
                self.assertEqual((private / name).read_bytes(), body)

    def test_routes_require_distinct_credentials_and_never_log_or_allow_cross_origin(self):
        with running_server() as port, patch('backend.handler.start_request_log') as log_request:
            desktop_token = desktop_security.enable_desktop_session()
            try:
                auth = {'Authorization': f'Bearer {TOKEN}'}
                call = {'method': 'list_workflows', 'args': {}}
                cookie = {'Cookie': f'{desktop_security.COOKIE_NAME}={desktop_token}'}
                self.assertEqual(request(port, CALL, call, cookie)[0], 401)
                self.assertEqual(request(port, CALL, call, {**auth, 'Origin': 'https://cross-origin.test'})[0], 403)
                self.assertEqual(request(port, CALL, call, {**auth, 'Host': f'localhost:{port}'})[0], 403)
                self.assertEqual(settings(port, 'status', headers=auth)[0], 403)
                self.assertEqual(settings(port, 'status')[0], 403)
                self.assertEqual(settings(port, 'status', headers=cookie)[0], 200)
                self.assertEqual(request(port, CALL, call, auth)[0], 200)
                log_request.assert_not_called()
            finally:
                desktop_security.disable_desktop_session()

    def test_canvas_node_patch_execution_mode_via_bridge(self):
        with running_server() as port:
            created = self.call(port, 'create_workflow')
            wf = created['workflowId']
            added = self.call(port, 'edit_canvas', {
                'workflowId': wf,
                'revision': created['revision'],
                'plan': {
                    'version': 1,
                    'steps': [{'id': 'r1', 'type': 'ImageResize', 'execute': False}]
                }
            })
            node_id = added['bindings']['r1']
            patched = self.call(port, 'edit_canvas', {
                'workflowId': wf,
                'revision': added['revision'],
                'plan': {
                    'version': 1,
                    'steps': [{'id': 'p1', 'type': 'ImageResize', 'nodeId': node_id, 'execute': False, 'patch': {'executionMode': 'bypass'}}]
                }
            })
            canvas = self.call(port, 'read_canvas', {'workflowId': wf})
            self.assertEqual(canvas['nodes'][0]['executionMode'], 'bypass')
            self.assertEqual(canvas['nodes'][0]['enabled'], True)
            self.assertNotEqual(patched['revision'], added['revision'])

    def test_groups_notes_canvas_plan_undo_and_group_run_exclusivity(self):
        with running_server() as port:
            created = self.call(port, 'create_workflow')
            wf = created['workflowId']
            added = self.call(port, 'edit_canvas', {
                'workflowId': wf,
                'revision': created['revision'],
                'plan': {
                    'version': 1,
                    'steps': [
                        {'id': 't1', 'type': 'Text', 'title': '组内文本', 'parameters': {'text': 'hello'}, 'execute': False},
                        {'id': 't2', 'type': 'Text', 'title': '组外文本', 'parameters': {'text': 'outside'}, 'execute': False},
                    ],
                    'groupOperations': [
                        {'id': 'g1', 'action': 'create', 'title': '主分组', 'color': 'blue', 'nodeIds': ['t1']}
                    ],
                    'noteOperations': [
                        {'id': 'n1', 'action': 'create', 'title': '备注', 'content': '只给人类看', 'color': 'amber', 'groupId': 'g1', 'shareWithAgent': False}
                    ]
                }
            })
            t1_id = added['bindings']['t1']
            t2_id = added['bindings']['t2']
            g1_id = added['bindings']['g1']
            n1_id = added['bindings']['n1']

            canvas = self.call(port, 'read_canvas', {'workflowId': wf})
            nodes_by_id = {node['id']: node for node in canvas['nodes']}
            self.assertEqual(nodes_by_id[t1_id]['groupId'], g1_id)
            self.assertIsNone(nodes_by_id[t2_id]['groupId'])
            self.assertEqual(len(canvas['groups']), 1)
            self.assertEqual(canvas['groups'][0]['id'], g1_id)
            self.assertEqual(canvas['groups'][0]['nodeIds'], [t1_id])
            self.assertEqual(canvas['groups'][0]['noteIds'], [n1_id])
            self.assertEqual(len(canvas['notes']), 1)
            self.assertEqual(canvas['notes'][0]['id'], n1_id)
            self.assertEqual(canvas['notes'][0]['groupId'], g1_id)
            self.assertFalse(canvas['notes'][0]['shareWithAgent'])

            # Update group members and note shareWithAgent, then undo_canvas rolls back atomically
            updated = self.call(port, 'edit_canvas', {
                'workflowId': wf,
                'revision': added['revision'],
                'plan': {
                    'version': 1,
                    'steps': [],
                    'groupOperations': [{'action': 'update', 'groupId': g1_id, 'color': 'teal', 'addNodeIds': [t2_id]}],
                    'noteOperations': [{'action': 'update', 'noteId': n1_id, 'shareWithAgent': True}]
                }
            })
            after_update = self.call(port, 'read_canvas', {'workflowId': wf})
            self.assertEqual(after_update['groups'][0]['color'], 'teal')
            self.assertEqual(set(after_update['groups'][0]['nodeIds']), {t1_id, t2_id})
            self.assertTrue(after_update['notes'][0]['shareWithAgent'])

            undone = self.call(port, 'undo_canvas', {'workflowId': wf, 'revision': updated['revision']})
            self.assertTrue(undone['changed'])
            after_undo = self.call(port, 'read_canvas', {'workflowId': wf})
            self.assertEqual(after_undo['groups'][0]['color'], 'blue')
            self.assertEqual(after_undo['groups'][0]['nodeIds'], [t1_id])
            self.assertFalse(after_undo['notes'][0]['shareWithAgent'])

            # run_workflow rejects groupId combined with nodeIds or targetNodeId
            status, payload = external(port, 'run_workflow', {
                'workflowId': wf, 'revision': undone['revision'], 'groupId': g1_id, 'nodeIds': [t1_id]
            })
            self.assertEqual(status, 400)
            self.assertEqual(payload['errorCode'], 'invalid_arguments')

            status, payload = external(port, 'run_workflow', {
                'workflowId': wf, 'revision': undone['revision'], 'groupId': g1_id, 'targetNodeId': t1_id
            })
            self.assertEqual(status, 400)
            self.assertEqual(payload['errorCode'], 'invalid_arguments')

            # run_workflow with groupId runs only the group's member node (t1)
            started = self.call(port, 'run_workflow', {
                'workflowId': wf, 'revision': undone['revision'], 'groupId': g1_id
            })
            self.assertEqual(started['workflowId'], wf)
            deadline = time.monotonic() + 10
            result = started
            while result['status'] == 'running' and time.monotonic() < deadline:
                time.sleep(0.05)
                result = self.call(port, 'get_workflow_run', {'workflowId': wf, 'runId': started['runId']})
            self.assertEqual(result['status'], 'completed')
            self.assertEqual([row['nodeId'] for row in result['nodeResults']], [t1_id])

            scope = {'workflowId': wf, 'revision': result['revision']}
            for invalid in ({'targetNodeIds': []}, {'targetNodeIds': [t1_id, t1_id]},
                            {'targetNodeId': t1_id, 'targetNodeIds': [t2_id]}):
                self.assertEqual(external(port, 'run_workflow', {**scope, **invalid})[0], 400)
            both = self.call(port, 'run_workflow', {**scope, 'targetNodeIds': [t1_id, t2_id]})
            result = self.wait_for_run(port, wf, both['runId'])
            self.assertEqual(result['status'], 'completed')
            self.assertCountEqual([row['nodeId'] for row in result['nodeResults']], [t1_id, t2_id])

            # Empty (note-only) group is rejected explicitly instead of starting a no-execution run
            empty_added = self.call(port, 'edit_canvas', {
                'workflowId': wf,
                'revision': result['revision'],
                'plan': {
                    'version': 1,
                    'steps': [],
                    'groupOperations': [{'id': 'g_empty', 'action': 'create', 'title': '空分组', 'color': 'neutral'}]
                }
            })
            empty_gid = empty_added['bindings']['g_empty']
            status, payload = external(port, 'run_workflow', {
                'workflowId': wf, 'revision': empty_added['revision'], 'groupId': empty_gid
            })
            self.assertEqual(status, 422)
            self.assertEqual(payload['errorCode'], 'no_enabled_nodes')


if __name__ == '__main__':
    unittest.main()
