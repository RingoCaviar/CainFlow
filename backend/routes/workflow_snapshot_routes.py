from urllib.parse import urlparse

from backend.services.http_helpers import read_json_body, write_error, write_json
from backend.services import workflow_snapshot_service
from backend.services.workflow_snapshot_service import canvas_document
from backend.services.canvas_mcp_bridge import CanvasMcpError


def handle_post(handler):
    if urlparse(handler.path).path != '/api/workflow-snapshots':
        return False
    try:
        snapshots = workflow_snapshot_service.snapshots
        body = read_json_body(handler)
        workflow_id = body.get('workflowId')
        if not isinstance(workflow_id, str) or not workflow_id or len(workflow_id) > 128:
            raise ValueError('工作流 ID 无效。')
        action = body.get('action')
        snapshot_id = body.get('snapshotId')
        if action == 'list':
            result = snapshots.list(workflow_id, canvas_document(body['document']) if 'document' in body else None)
        elif action == 'create':
            result = snapshots.create(workflow_id, body['document'], body.get('name', ''),
                                      body.get('description', ''))
        elif action == 'protect':
            result = snapshots.create(workflow_id, body['document'], kind='auto_safety', target_id=snapshot_id,
                                      expected_hash=body.get('expectedHash'))
        elif action == 'get':
            result = snapshots.get(workflow_id, snapshot_id)
        elif action == 'update':
            result = snapshots.update(workflow_id, snapshot_id, body.get('name'), body.get('description'), body.get('kind'))
        elif action == 'delete':
            snapshots.delete(workflow_id, snapshot_id)
            result = {'deleted': True}
        elif action == 'derive':
            result = snapshots.derive(workflow_id, snapshot_id, body.get('name'))
        elif action in ('list_snapshots', 'create_snapshot', 'derive_snapshot'):
            result = snapshots.automation(action, workflow_id, body.get('document'), body)
        else:
            raise ValueError('未知的快照操作。')
        write_json(handler, {'result': result})
    except CanvasMcpError as error:
        write_error(handler, error.status, str(error))
    except (ValueError, TypeError, KeyError, AttributeError) as error:
        write_error(handler, 400, str(error))
    return True
