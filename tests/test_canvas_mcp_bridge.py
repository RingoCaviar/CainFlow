import http.client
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

TOKEN = 'canvas-mcp-test-token-0123456789abcdef'
CALL = '/api/canvas-mcp/call'
SETTINGS = '/api/canvas-mcp/settings'


@contextmanager
def running_server(token=TOKEN, data_dir=None):
    with TemporaryDirectory() as isolated_data:
        root = Path(data_dir or isolated_data)
        storage = StorageService(
            database_path=str(root / 'cainflow.db'), assets_dir=str(root / 'assets'),
            temp_dir=str(root / 'temp'), exports_dir=str(root / 'exports'),
        )
        with patch.dict(os.environ), patch('backend.config.DATA_DIR', str(root)), \
                patch('backend.config.WORKFLOWS_DIR', str(root / 'workflows')), \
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
def image_provider(holds=None, formats=None, fail_once=None):
    holds = holds or {}
    formats = formats or {}
    requests = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            payload = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            requests.append((self.path, payload))
            if fail_once and payload.get('prompt') == fail_once and sum(item[1].get('prompt') == fail_once for item in requests) == 1:
                self.send_error(500)
                return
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
            response = json.dumps(reply).encode()
            try:
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(response)))
                self.end_headers()
                self.wfile.write(response)
            except (BrokenPipeError, ConnectionResetError):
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
    @unittest.skipUnless(find_spec('mcp'), 'Install requirements-mcp.txt to test stdio tool metadata.')
    async def test_saved_workflow_contract_is_visible_over_stdio(self):
        from mcp import Client, StdioServerParameters

        with running_server() as port:
            server = StdioServerParameters(
                command=sys.executable,
                args=[str(Path(__file__).resolve().parents[1] / 'canvas_mcp.py'), '--port', str(port)],
                env={'CAINFLOW_MCP_TOKEN': TOKEN},
            )
            async with Client(server, mode='legacy', read_timeout_seconds=10) as client:
                instructions = client.instructions
                tools = {tool.name: tool for tool in (await client.list_tools()).tools}
                created = await client.call_tool('create_workflow', {'name': '从 stdio 创建'})
                self.assertFalse(created.is_error)
                self.assertIn('workflowId', created.structured_content)
                source = {key: created.structured_content[key] for key in ('workflowId', 'revision')}
                self.assertIn('estimate_run', tools)
                estimate = await client.call_tool('estimate_run', source)
                self.assertFalse(estimate.is_error)
                self.assertIsNotNone(estimate.structured_content, estimate.content)
                self.assertEqual(estimate.structured_content['estimate']['calls'], 0)
                stale = await client.call_tool('estimate_run', {**source, 'revision': 'stale'})
                self.assertTrue(stale.is_error)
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
    def test_asset_kit_queries_and_inserts_independent_file_with_revision_and_undo(self):
        from backend.services.asset_kit_service import asset_kit
        from backend import config
        with running_server() as port:
            path = Path(config.DATA_DIR) / 'reference.txt'
            path.write_text('reference', encoding='utf-8')
            kit = asset_kit()
            entry = kit.add(path=str(path), name='Reference', group='Group', tags=['tag', str(path)])['entry']
            page = self.call(port, 'list_asset_kit', {'query': 'tag', 'group': 'Group'})
            self.assertEqual(page['entries'][0]['id'], entry['id'])
            self.assertEqual(page['entries'][0]['tags'], ['tag'])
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

    def test_proposal_save_rejects_duplicate_id_and_derives_media(self):
        with running_server() as port:
            workflow = self.call(port, 'create_workflow', {'name': '提案测试'})
            scope = {'workflowId': workflow['workflowId'], 'revision': workflow['revision']}
            candidates = [{'title': title, 'canvasPlan': {'version': 1, 'steps': [
                {'id': 'text', 'type': 'Text', 'parameters': {'text': title}}
            ], 'connections': []}} for title in ['甲', '乙']]
            group = self.call(port, 'preview_proposals', {**scope, 'request': '两套方向', 'candidates': candidates})['proposalGroup']
            forged = {**group, 'mediaAssetKeys': ['media:forged'], 'unknownField': 'ignored'}
            saved = self.call(port, 'save_proposals', {**scope, 'proposalGroup': forged})
            self.assertEqual(saved['proposalGroup']['mediaAssetKeys'], [])
            self.assertNotIn('unknownField', saved['proposalGroup'])
            scope['revision'] = saved['revision']
            duplicate = {**group, 'candidates': [group['candidates'][0], group['candidates'][0]]}
            self.assertNotEqual(external(port, 'apply_proposals', {**scope, 'proposalGroup': duplicate, 'selectedIds': [group['candidates'][0]['id']]})[0], 200)
            self.assertEqual(self.call(port, 'read_proposals', scope)['proposalGroups'][0]['id'], group['id'])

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
            app.storage_service.put_document('session', {
                'models': [{'id': 'model', 'name': 'Image', 'modelId': 'gpt-image-1', 'protocol': 'openai',
                            'taskType': 'image', 'providerIds': ['provider']}],
                'providers': [{'id': 'provider', 'name': 'Image Provider', 'endpoint': 'https://fixture.test/v1', 'apikey': 'fixture'}],
            })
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

    def test_batch_history_import_releases_first_original_when_second_changes(self):
        from backend.services import canvas_mcp_app_data as app

        with TemporaryDirectory() as directory:
            with running_server(data_dir=directory) as port:
                created = self.call(port, 'create_workflow')
                workflow = created['workflowId']
                paths, _, items, keys = self.prepare_history_pair(port)
                read_original = app.history_media
                staged = []

                def replace_before_second_read(args):
                    if args['id'] == items[1]['id']:
                        with closing(sqlite3.connect(app.storage_service.database_path)) as db:
                            staged.extend(db.execute('SELECT owner_id, asset_key FROM media_operation_owner_items'))
                        previous = paths[1].stat()
                        replacement = paths[1].with_suffix('.new')
                        replacement.write_bytes((Path(__file__).parent / 'fixtures/reference-green.png').read_bytes())
                        os.utime(replacement, ns=(previous.st_atime_ns, previous.st_mtime_ns))
                        replacement.replace(paths[1])
                    return read_original(args)

                with patch.object(app, 'history_media', side_effect=replace_before_second_read):
                    status, error = external(port, 'import_history', {
                        'workflowId': workflow, 'revision': created['revision'], 'items': items})
                self.assertEqual(len(staged), 1, staged)
                owner, key = staged[0]
                self.assertEqual(json.loads(owner)[0], workflow)
                self.assertEqual(key, keys[0])
                self.assertGreaterEqual(status, 400, error)
                self.assertEqual(error['errorCode'], 'stale_history', error)
                with closing(sqlite3.connect(app.storage_service.database_path)) as db:
                    self.assertEqual(db.execute('SELECT owner_id FROM media_cancelled_operation_owners '
                                                'WHERE owner_id=?', (owner,)).fetchone(), (owner,))
                    self.assertEqual(db.execute('SELECT asset_key FROM media_operation_owner_items').fetchall(), [])
                    self.assertEqual(db.execute('SELECT asset_key FROM media_asset_owner_items '
                                                'WHERE workflow_id=?', (workflow,)).fetchall(), [])
                    self.assertEqual(db.execute('SELECT asset_key FROM media_asset_refs WHERE owner_id=?',
                                                (owner,)).fetchall(), [])
            with running_server(data_dir=directory) as port:
                canvas = self.call(port, 'read_canvas', {'workflowId': workflow})
                self.assertEqual(canvas['totalNodes'], 0)
                self.assertEqual(canvas['revision'], created['revision'])


    def test_run_uses_saved_model_and_persists_generated_image_without_any_window(self):
        from backend.services import canvas_mcp_app_data as app
        with running_server() as port, image_provider() as (endpoint, requests):
            app.storage_service.put_document('session', {
                'models': [{'id': 'model', 'name': 'Image', 'modelId': 'gpt-image-1', 'protocol': 'openai',
                            'taskType': 'image', 'providerIds': ['provider']}],
                'providers': [{'id': 'provider', 'name': 'Image Provider', 'endpoint': endpoint, 'apikey': 'local-test-key'}],
            })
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
            self.assertEqual(len(requests), 1)
            self.assertEqual(requests[0][1]['prompt'], '生成测试图片')
            image = self.call(port, 'get_run_image', {'workflowId': workflow_id, 'runId': run['runId'], 'nodeId': node_id})
            self.assertEqual(base64.b64decode(image['data']), base64.b64decode(PNG))
            state = self.call(port, 'read_canvas', {'workflowId': workflow_id})
            self.assertEqual(state['nodes'][0]['assets'], run['nodeResults'][0]['mediaAssetKeys'])
            self.assertEqual(len(state['nodes'][0]['assets']), 1)
            self.assertNotIn('local-test-key', json.dumps(state))

    def test_cost_confirmation_prevents_saved_provider_dispatch_until_authorized(self):
        from backend.services import canvas_mcp_app_data as app
        with running_server() as port, image_provider() as (endpoint, requests):
            app.storage_service.put_document('session', {
                'models': [{'id': 'model', 'name': 'Image', 'modelId': 'gpt-image-1', 'protocol': 'openai',
                            'taskType': 'image', 'providerIds': ['provider']}],
                'providers': [{'id': 'provider', 'name': 'Image Provider', 'endpoint': endpoint, 'apikey': 'local-test-key'}],
                'settings': {'runCostLimits': {'maxCalls': 0, 'amounts': {}}},
            })
            created = self.call(port, 'create_workflow', {'name': '成本确认'})
            scope = {key: created[key] for key in ('workflowId', 'revision')}
            edited = self.call(port, 'edit_canvas', {**scope, 'plan': {'version': 1, 'steps': [
                {'id': 'gen', 'type': 'ImageGenerate', 'parameters': {'prompt': 'photo'}, 'modelId': 'model', 'providerId': 'provider', 'execute': False}
            ]}})
            scope['revision'] = edited['revision']
            waiting = self.call(port, 'run_workflow', scope)
            self.assertEqual(waiting['status'], 'awaiting_confirmation')
            self.assertEqual(requests, [])
            confirmation = waiting['costConfirmation']
            self.assertEqual(confirmation['estimate']['calls'], 1)
            bad_status, _ = external(port, 'confirm_run_cost', {'workflowId': scope['workflowId'], 'runId': waiting['runId'],
                    'revision': confirmation['revision'], 'confirmationId': 'expired', 'allow': True})
            self.assertNotEqual(bad_status, 200)
            self.assertEqual(requests, [])
            self.call(port, 'confirm_run_cost', {'workflowId': scope['workflowId'], 'runId': waiting['runId'],
                    'revision': confirmation['revision'], 'confirmationId': confirmation['id'], 'allow': True})
            result = self.wait_for_run(port, scope['workflowId'], waiting['runId'])
            self.assertEqual(result['status'], 'completed', result)
            self.assertEqual(len(requests), 1)
            current = self.call(port, 'read_canvas', {'workflowId': scope['workflowId']})
            waiting = self.call(port, 'run_workflow', {'workflowId': scope['workflowId'], 'revision': current['revision']})
            confirmation = waiting['costConfirmation']
            self.call(port, 'confirm_run_cost', {'workflowId': scope['workflowId'], 'runId': waiting['runId'],
                    'revision': confirmation['revision'], 'confirmationId': confirmation['id'], 'allow': False})
            denied = self.wait_for_run(port, scope['workflowId'], waiting['runId'])
            self.assertEqual(denied['status'], 'stopped', denied)
            self.assertEqual(len(requests), 1)

    def test_batch_sweep_retry_uses_saved_round_and_revision(self):
        from backend.services import canvas_mcp_app_data as app
        with running_server() as port, image_provider(fail_once='bad') as (endpoint, requests):
            app.storage_service.put_document('session', {
                'models': [{'id': 'model', 'name': 'Image', 'modelId': 'gpt-image-1', 'protocol': 'openai',
                            'taskType': 'image', 'providerIds': ['provider'], 'referencePrices': [
                                {'providerId': 'provider', 'unit': 'request', 'currency': 'USD', 'amount': 1}]}],
                'providers': [{'id': 'provider', 'name': 'Image Provider', 'endpoint': endpoint, 'apikey': 'local-test-key'}],
            })
            created = self.call(port, 'create_workflow')
            scope = {key: created[key] for key in ('workflowId', 'revision')}
            config = {'models': [{'modelId': 'model', 'providerId': 'provider', 'axes': {}}], 'prompts': ['one', 'bad'], 'axes': {}, 'excluded': []}
            edited = self.call(port, 'edit_canvas', {**scope, 'plan': {'version': 1, 'steps': [
                {'id': 'matrix', 'type': 'BatchSweep', 'parameters': {'batchSweep': config}, 'execute': False}
            ]}})
            scope['revision'] = edited['revision']
            waiting = self.call(port, 'run_workflow', scope)
            self.assertEqual(waiting['status'], 'awaiting_confirmation')
            confirmation = waiting['costConfirmation']
            self.call(port, 'confirm_run_cost', {'workflowId': scope['workflowId'], 'runId': waiting['runId'],
                'revision': confirmation['revision'], 'confirmationId': confirmation['id'], 'allow': True})
            initial = self.wait_for_run(port, scope['workflowId'], waiting['runId'])
            self.assertEqual(initial['status'], 'completed', initial)
            current = self.call(port, 'read_canvas', {'workflowId': scope['workflowId']})
            node = next(item for item in current['nodes'] if item['type'] == 'BatchSweep')
            round_data = node['batchSweepRound']
            bad = next(item for item in round_data['combinations'] if item['status'] == 'failed')
            retry = {'roundId': round_data['id'], 'combinationIds': [bad['id']]}
            arguments = {'workflowId': scope['workflowId'], 'targetNodeId': node['id'], 'batchSweepRetry': retry}
            status, _ = external(port, 'run_workflow', {**arguments, 'revision': 'stale'})
            self.assertNotEqual(status, 200)
            arguments['revision'] = current['revision']
            self.assertEqual(self.call(port, 'estimate_run', arguments)['estimate']['calls'], 1)
            waiting = self.call(port, 'run_workflow', arguments)
            self.assertEqual(waiting['status'], 'awaiting_confirmation')
            self.assertEqual(len(requests), 2)
            confirmation = waiting['costConfirmation']
            self.call(port, 'confirm_run_cost', {'workflowId': scope['workflowId'], 'runId': waiting['runId'],
                'revision': confirmation['revision'], 'confirmationId': confirmation['id'], 'allow': True})
            result = self.wait_for_run(port, scope['workflowId'], waiting['runId'])
            self.assertEqual(result['status'], 'completed', result)
            self.assertEqual(len(requests), 3)
            recovered = self.call(port, 'read_canvas', {'workflowId': scope['workflowId']})
            recovered_node = next(item for item in recovered['nodes'] if item['type'] == 'BatchSweep')
            recovered_round = recovered_node['batchSweepRound']
            result_ids = [item['id'] for combination in recovered_round['combinations'] for item in combination['results'] if item.get('assetKey')]
            review_scope = {'workflowId': scope['workflowId'], 'revision': recovered['revision']}
            targets = [{'sourceNodeId': recovered_node['id'], 'roundId': recovered_round['id'],
                        'resultId': item['id'], 'assetKey': item['assetKey']}
                       for combination in recovered_round['combinations'] for item in combination['results'] if item.get('assetKey')][::-1]
            reviewed = self.call(port, 'read_visual_review', {**review_scope, 'targets': targets})
            self.assertEqual([item['resultId'] for item in reviewed['snapshot']['targets']], result_ids[::-1])
            self.assertFalse(recovered_round.get('selectedResultIds'))
            wrong_round = {**targets[0], 'roundId': 'wrong'}
            status, _ = external(port, 'get_visual_review_image', {**review_scope, 'target': wrong_round})
            self.assertNotEqual(status, 200)
            self.assertTrue(self.call(port, 'get_visual_review_image', {**review_scope, 'target': targets[0]})['data'])
            selected = self.call(port, 'edit_canvas', {'workflowId': scope['workflowId'], 'revision': recovered['revision'], 'plan': {'version': 1, 'steps': [
                {'id': 'selected', 'nodeId': recovered_node['id'], 'type': 'BatchSweep', 'execute': False,
                 'parameters': {'batchSweepSelection': {'roundId': recovered_round['id'], 'resultIds': result_ids[::-1], 'confirmed': True}}}
            ]}})
            snapshot_scope = {'workflowId': scope['workflowId'], 'revision': selected['revision']}
            snapshot = self.call(port, 'create_snapshot', {**snapshot_scope, 'name': '实验结果'})
            derived = self.call(port, 'derive_snapshot', {**snapshot_scope, 'snapshotId': snapshot['id'], 'name': '实验副本'})
            copy = self.call(port, 'read_canvas', {'workflowId': derived['workflowId']})
            copy_round = next(item for item in copy['nodes'] if item['type'] == 'BatchSweep')['batchSweepRound']
            self.assertEqual(copy_round['id'], recovered_round['id'])
            self.assertEqual(copy_round['selectedResultIds'], result_ids[::-1])
            self.assertEqual(len(requests), 3)
            records = app.storage_service.get_document('request_statistics_mcp')['value']
            self.assertEqual(len(records), 3)
            self.assertEqual(len({record['id'] for record in records}), 3)
            self.assertEqual(sum(record['success'] for record in records), 2)
            self.assertTrue(all(record['source'] == 'mcp' and record['usage']['request'] == 1 for record in records))
            self.assertTrue(all(record['priceSnapshot'][0]['price']['amount'] == 1 for record in records))

    def test_gif_and_svg_results_keep_their_bytes_in_history_and_mcp(self):
        from backend.services import canvas_mcp_app_data as app

        gif = bytes.fromhex('47494638396101000100800000000000ffffff21ff0b4e45545343415045322e300301000000'
                            '21f904000a0000002c0000000001000100000202440100'
                            '21f904000a0000002c00000000010001000002024c01003b')
        svg = b'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><path d="M0 0h8v8H0z"/></svg>'
        originals = {'gif': gif, 'svg': svg}
        formats = {name: base64.b64encode(original).decode('ascii') for name, original in originals.items()}
        with running_server() as port, image_provider(formats=formats) as (endpoint, requests):
            app.storage_service.put_document('session', {
                'models': [{'id': 'model', 'name': 'Image', 'modelId': 'gpt-image-2.6-flare', 'protocol': 'openai',
                            'taskType': 'image', 'providerIds': ['provider']}],
                'providers': [{'id': 'provider', 'name': 'Image Provider', 'endpoint': endpoint, 'apikey': 'local-test-key'}],
            })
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

    def test_committed_node_survives_a_stop_or_external_revision_change(self):
        from backend.services import canvas_mcp_app_data as app, canvas_mcp_storage as storage
        for external_edit in (False, True):
            with self.subTest(external_edit=external_edit), running_server() as port:
                requested, release = threading.Event(), threading.Event()
                with image_provider({'B': (requested, release)}) as (endpoint, _):
                    app.storage_service.put_document('session', {
                        'models': [{'id': 'm', 'modelId': 'gpt-image-1', 'taskType': 'image',
                                    'protocol': 'openai', 'providerIds': ['p']}],
                        'providers': [{'id': 'p', 'endpoint': endpoint, 'apikey': 'test'}]})
                    initial = storage.create_saved_workflow()
                    identity = initial['workflowId']
                    nodes = [{'id': name, 'type': 'ImageGenerate', 'prompt': name, 'apiConfigId': 'm'} for name in ('A', 'B')]
                    saved = storage.save_saved_workflow(identity, initial['revision'], {**initial['document'], 'nodes': nodes})
                    scope = {'workflowId': identity, 'revision': saved['revision']}
                    started = self.call(port, 'run_workflow', scope)
                    try:
                        self.assertTrue(requested.wait(5))
                        current = storage.read_saved_workflow(identity)
                        self.assertNotEqual(saved['revision'], current['revision'])
                        self.assertTrue(current['document']['nodes'][0]['mediaAssetKeys'])
                        if external_edit:
                            storage.save_saved_workflow(identity, current['revision'], {**current['document'], 'name': 'external'})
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

    def test_stops_held_provider_requests_by_node_and_by_run(self):
        from backend.services import canvas_mcp_app_data as app

        stopped_request, stopped_release = threading.Event(), threading.Event()
        surviving_request, surviving_release = threading.Event(), threading.Event()
        holds = {'取消分支': (stopped_request, stopped_release), '保留分支': (surviving_request, surviving_release)}
        with running_server() as port, image_provider(holds) as (endpoint, requests):
            app.storage_service.put_document('session', {
                'models': [{'id': 'model', 'name': 'Image', 'modelId': 'gpt-image-1', 'protocol': 'openai',
                            'taskType': 'image', 'providerIds': ['provider']}],
                'providers': [{'id': 'provider', 'name': 'Image Provider', 'endpoint': endpoint, 'apikey': 'local-test-key'}],
            })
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
            self.assertTrue(stopped_request.wait(5), 'The targeted run did not reach the provider')
            self.assertCountEqual([payload['prompt'] for _, payload in requests], ['取消分支', '保留分支', '取消分支'])
            self.assertEqual(external(port, 'stop_workflow', {**scope, 'nodeIds': [surviving_id]})[0], 400)
            self.assertEqual(self.call(port, 'stop_workflow', scope)['stopped'], 1)
            run = self.wait_for_run(port, workflow_id, started['runId'])
            self.assertEqual(run['status'], 'stopped', run)
            self.assertEqual([(row['nodeId'], row['errorCode']) for row in run['nodeResults']],
                             [(stopped_id, 'node_cancelled')])
            stopped_request.clear()
            self.call(port, 'run_workflow', {**scope, 'targetNodeId': stopped_id})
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
            self.assertEqual(client['args'][-2:], ['--port', str(port)])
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
