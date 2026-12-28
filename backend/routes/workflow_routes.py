import json
from urllib.parse import parse_qs, unquote, urlparse

from backend import config
from backend.services import workflow_occupancy
from backend.services.http_helpers import read_json_body, read_request_body, write_bytes, write_error, write_json, write_text
from backend.services.workflow_service import WorkflowIdentityConflict, clear_workflows, create_workflow_folder, delete_workflow, delete_workflow_folder, list_workflows, load_workflow, rename_workflow, rename_workflow_folder, save_workflow
from backend.services.storage_service import StorageError, storage_service


def handle_get(handler):
    route_path = urlparse(handler.path).path
    if route_path == '/api/workflows':
        try:
            payload = list_workflows(config.WORKFLOWS_DIR)
            write_json(handler, payload)
        except Exception as exc:
            write_error(handler, 500, 'Failed to list workflows', exc)
        return True

    if route_path.startswith('/api/workflows/'):
        name = unquote(route_path[len('/api/workflows/'):])
        content = load_workflow(name)
        if content is None:
            write_error(handler, 404, 'Workflow not found')
        else:
            if parse_qs(urlparse(handler.path).query).get('protection') == ['1']:
                try:
                    workflow = json.loads(content)
                    write_json(handler, {
                        'workflowId': workflow.get('workflowId'),
                        'documentRevision': workflow.get('mediaOwnershipRevision'),
                        'storageEpoch': storage_service.get_storage_safety_status()['storageEpoch'],
                        'protected': storage_service.workflow_media_protected(workflow)
                    })
                except (ValueError, AttributeError, TypeError, StorageError, OSError) as exc:
                    write_error(handler, 500, 'Failed to verify workflow media references', exc)
            else:
                write_bytes(handler, content, content_type='application/json; charset=utf-8', headers={'Cache-Control': 'no-store'})
        return True

    return False


def handle_post(handler):
    route_path = urlparse(handler.path).path
    if route_path == '/api/workflow-occupancy':
        try:
            if not 0 < int(handler.headers.get('Content-Length', 0)) <= 1024 * 1024:
                raise ValueError('Invalid registration size')
            write_json(handler, workflow_occupancy.register(read_json_body(handler)))
        except ValueError:
            write_error(handler, 400, 'Invalid workflow registration')
        except OSError:
            write_error(handler, 503, 'Workflow registration unavailable')
        return True
    if route_path.startswith('/api/workflow-folders/'):
        name = unquote(route_path[len('/api/workflow-folders/'):])
        rename_to = handler.headers.get('x-rename-to')
        try:
            if rename_to:
                payload = rename_workflow_folder(name, unquote(rename_to))
                if payload is None:
                    write_error(handler, 404, 'Original workflow folder not found')
                else:
                    write_json(handler, payload)
            else:
                create_workflow_folder(name)
                write_text(handler, 'OK')
        except FileExistsError as exc:
            write_error(handler, 409, 'Workflow folder already exists', exc)
        except ValueError as exc:
            write_error(handler, 400, 'Invalid workflow folder name', exc)
        except Exception as exc:
            write_error(handler, 500, 'Failed to update workflow folder', exc)
        return True

    if not route_path.startswith('/api/workflows/'):
        return False

    name = unquote(route_path[len('/api/workflows/'):])
    rename_to = handler.headers.get('x-rename-to')
    if rename_to:
        try:
            if rename_workflow(name, unquote(rename_to)):
                write_text(handler, 'OK')
            else:
                write_error(handler, 404, 'Original workflow not found')
        except FileExistsError as exc:
            write_error(handler, 409, 'Workflow already exists', exc)
        return True

    body = read_request_body(handler, default=b'{}')
    try:
        expected_revision = handler.headers.get('x-cainflow-expected-media-ownership-revision')
        expected_epoch = handler.headers.get('x-cainflow-expected-storage-epoch')
        create_only = handler.headers.get('x-cainflow-create-workflow') == 'true'
        strict_revision = handler.headers.get('x-cainflow-strict-workflow-revision') == 'true'
        revision = storage_service.run_at_storage_epoch(
            expected_epoch, lambda: save_workflow(
                name, body, expected_revision, create_only=create_only, strict_revision=strict_revision))
        write_json(handler, {'success': True, 'mediaOwnershipRevision': revision})
    except FileExistsError as exc:
        write_error(handler, 409, 'Workflow already exists', exc)
    except ValueError as exc:
        write_error(handler, 400, 'Invalid workflow payload', exc)
    except WorkflowIdentityConflict as exc:
        write_error(handler, 409, str(exc), exc)
    except RuntimeError as exc:
        write_error(handler, 409, 'Workflow changed in another application instance', exc)
    except StorageError as exc:
        write_error(handler, 409, 'Media storage changed; confirm the operation again', exc)
    except Exception as exc:
        write_error(handler, 500, 'Failed to save workflow', exc)
    return True


def handle_delete(handler):
    parsed = urlparse(handler.path)
    route_path = parsed.path
    if route_path == '/api/workflows':
        try:
            payload = {'deleted': clear_workflows(config.WORKFLOWS_DIR)}
            write_json(handler, payload)
        except WorkflowIdentityConflict as exc:
            write_error(handler, 409, str(exc), exc)
        except Exception as exc:
            write_error(handler, 500, 'Failed to clear workflows', exc)
        return True

    if not route_path.startswith(('/api/workflow-folders/', '/api/workflows/')):
        return False
    try:
        request = read_json_body(handler)
        expected_ids = request.get('expectedWorkflowIds', {}) if isinstance(request, dict) else None
        if not isinstance(expected_ids, dict) or not all(isinstance(value, str) and value for value in expected_ids.values()):
            raise ValueError('Invalid workflow identities')
    except (TypeError, ValueError) as exc:
        write_error(handler, 400, 'Invalid workflow delete request', exc)
        return True

    try:
        if route_path.startswith('/api/workflow-folders/'):
            name = unquote(route_path[len('/api/workflow-folders/'):])
            query = parse_qs(parsed.query)
            delete_contents = query.get('delete_contents', ['0'])[0] in ('1', 'true', 'yes')
            payload = delete_workflow_folder(name, delete_contents=delete_contents, expected_workflow_ids=expected_ids)
            if payload is None:
                write_error(handler, 404, 'Workflow folder not found')
            else:
                write_json(handler, payload)
        else:
            name = unquote(route_path[len('/api/workflows/'):])
            if delete_workflow(name, expected_workflow_id=expected_ids.get(name)):
                write_text(handler, 'Deleted')
            else:
                write_error(handler, 404, 'Workflow not found')
    except WorkflowIdentityConflict as exc:
        write_error(handler, 409, str(exc))
    except Exception as exc:
        write_error(handler, 500, 'Failed to delete workflow', exc)
    return True


"""Route handlers for workflow list, read, write, rename and delete APIs."""
