"""Read existing override data without editing files or serving executable modules."""
import json
import os
from backend import config
from backend.services.http_helpers import write_json

OVERRIDE_FILE_NAME = 'protocol-overrides.json'


def get_override_file_path():
    return os.path.join(config.DATA_DIR, OVERRIDE_FILE_NAME)


def load_protocol_overrides():
    try:
        with open(get_override_file_path(), 'r', encoding='utf-8') as source:
            data = json.load(source)
        return data if isinstance(data, dict) else {}
    except (FileNotFoundError, OSError, ValueError, json.JSONDecodeError):
        # A malformed override file must not prevent the built-in baseline from
        # loading. Keep the file for recovery and expose an empty set instead.
        return {}


def handle_get(handler):
    if handler.path == '/api/protocol/overrides':
        write_json(handler, {'success': True, 'overrides': load_protocol_overrides()})
        return True
    return False
