"""HTTP routes for global Subflow Blueprints (ADR-0030)."""

from urllib.parse import parse_qs, unquote, urlparse

from backend.services import subflow_blueprint_service as blueprint_service
from backend.services.http_helpers import read_json_body, write_error, write_json

PREFIX = '/api/subflow-blueprints'


def _parse_int(raw, default):
    try:
        return int(raw)
    except (TypeError, ValueError):
        return default


def handle_get(handler):
    parsed = urlparse(handler.path)
    path = parsed.path
    query = parse_qs(parsed.query)
    public_ids = query.get('publicIds') == ['1']
    if path == PREFIX:
        try:
            result = blueprint_service.list_blueprints(
                public_ids=public_ids,
                query=(query.get('query') or [''])[0],
                tag=(query.get('tag') or [''])[0],
                offset=_parse_int((query.get('offset') or [0])[0], 0),
                limit=_parse_int((query.get('limit') or [50])[0], 50),
            )
            write_json(handler, result)
        except blueprint_service.SubflowBlueprintError as error:
            write_error(handler, error.status, str(error))
        return True

    if path.startswith(PREFIX + '/'):
        blueprint_id = unquote(path[len(PREFIX) + 1:]).strip('/')
        if not blueprint_id or '/' in blueprint_id:
            return False
        record = blueprint_service.get_blueprint(blueprint_id, public_ids=public_ids)
        if not record:
            write_error(handler, 404, '找不到指定的工作流片段。')
            return True
        write_json(handler, {'blueprint': record})
        return True

    return False


def handle_post(handler):
    path = urlparse(handler.path).path
    if path == PREFIX:
        try:
            body = read_json_body(handler)
            record = blueprint_service.create_blueprint(body)
            write_json(handler, {'blueprint': record}, status=201)
        except blueprint_service.SubflowBlueprintError as error:
            write_error(handler, error.status, str(error))
        except ValueError as error:
            write_error(handler, 400, str(error))
        return True

    if path == PREFIX + '/export':
        try:
            body = read_json_body(handler) or {}
            ids = body.get('ids') if isinstance(body, dict) else None
            bundle = blueprint_service.export_blueprints(ids=ids)
            write_json(handler, bundle)
        except blueprint_service.SubflowBlueprintError as error:
            write_error(handler, error.status, str(error))
        except ValueError as error:
            write_error(handler, 400, str(error))
        return True

    if path == PREFIX + '/import':
        try:
            body = read_json_body(handler)
            result = blueprint_service.import_blueprints(body)
            write_json(handler, result)
        except blueprint_service.SubflowBlueprintError as error:
            write_error(handler, error.status, str(error))
        except ValueError as error:
            write_error(handler, 400, str(error))
        return True

    return False


def handle_put(handler):
    path = urlparse(handler.path).path
    if not path.startswith(PREFIX + '/'):
        return False
    blueprint_id = unquote(path[len(PREFIX) + 1:]).strip('/')
    if not blueprint_id or '/' in blueprint_id:
        return False
    try:
        body = read_json_body(handler)
        record = blueprint_service.update_blueprint(blueprint_id, body)
        write_json(handler, {'blueprint': record})
    except blueprint_service.SubflowBlueprintError as error:
        write_error(handler, error.status, str(error))
    except ValueError as error:
        write_error(handler, 400, str(error))
    return True


def handle_delete(handler):
    path = urlparse(handler.path).path
    if not path.startswith(PREFIX + '/'):
        return False
    blueprint_id = unquote(path[len(PREFIX) + 1:]).strip('/')
    if not blueprint_id or '/' in blueprint_id:
        return False
    try:
        result = blueprint_service.delete_blueprint(blueprint_id)
        write_json(handler, result)
    except blueprint_service.SubflowBlueprintError as error:
        write_error(handler, error.status, str(error))
    return True
