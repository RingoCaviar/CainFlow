from urllib.parse import urlparse

from backend.services.asset_kit_service import asset_kit
from backend.services.http_helpers import read_json_body, write_error, write_json
from backend.services.storage_service import StorageError


def handle_post(handler):
    if urlparse(handler.path).path != '/api/asset-kit':
        return False
    try:
        body = read_json_body(handler)
        kit = asset_kit()
        action = body.get('action')
        entry_id = body.get('id')
        metadata = {key: body[key] for key in ('name', 'group', 'tags', 'pinned') if key in body}
        if action == 'list':
            result = kit.list(body.get('query', ''), body.get('group'))
        elif action == 'preview':
            result = kit.preview(entry_id)
        elif action == 'add':
            if 'historyId' in body:
                result = kit.add_history(body['historyId'], body.get('fileVersion'), **metadata)
            else:
                source = body.get('source')
                result = kit.add(asset_key=body.get('assetKey'), source=source, **metadata)
                if source and source.get('workflowId') == 'asset-kit-drop':
                    kit.imports.release(source['workflowId'], source['nodeId'], source['referenceId'])
        elif action == 'prepare':
            result = kit.prepare(entry_id, body['workflowId'], body['nodeId'])
        elif action == 'update':
            result = kit.update(entry_id, **metadata)
        elif action == 'delete':
            kit.delete(entry_id)
            result = {'deleted': True}
        else:
            raise ValueError('未知的素材夹操作。')
        write_json(handler, {'result': result})
    except (ValueError, StorageError, TypeError, KeyError, AttributeError) as error:
        write_error(handler, 400, str(error))
    return True
