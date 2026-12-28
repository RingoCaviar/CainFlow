"""Editor-only window registrations, ordered with saved workflow publication."""

import json
import re
from pathlib import Path
from time import time

from backend import config
from backend.services import workflow_service


# Hidden browser timers can be throttled to one tick per minute.
LEASE_SECONDS = 150


def _lease_file():
    return Path(config.WORKFLOWS_DIR) / '.cainflow-editor-leases'


def _windows_locked(now):
    # The same atomic, non-workflow file is visible immediately after restart
    # and to other services sharing this workflow directory. Never store drafts.
    try:
        windows = json.loads(_lease_file().read_bytes())
    except FileNotFoundError:
        return {}
    return {key: row for key, row in windows.items() if now < row['expires']}


def register(payload):
    if not isinstance(payload, dict) or set(payload) != {'windowId', 'sequence', 'tabs'}:
        raise ValueError('Invalid registration')
    window, sequence, tabs = payload['windowId'], payload['sequence'], payload['tabs']
    if (not isinstance(window, str) or not re.fullmatch(r'[a-zA-Z0-9_-]{16,64}', window)
            or type(sequence) is not int or not 1 <= sequence < 2**53 or not isinstance(tabs, list)):
        raise ValueError('Invalid window')
    current = {}
    for tab in tabs:
        if not isinstance(tab, dict) or set(tab) != {'workflowId', 'dirty'} or type(tab['dirty']) is not bool:
            raise ValueError('Invalid tab')
        key = tab['workflowId']
        if not isinstance(key, str) or not key.strip() or len(key) > 256:
            raise ValueError('Invalid workflow ID')
        current[key] = current.get(key, False) or tab['dirty']
    with workflow_service.lock_workflow_files():
        now = time()
        windows = _windows_locked(now)
        previous = windows.get(window)
        if previous and sequence <= previous['sequence']:
            return {'sequence': previous['sequence']}
        # A close retains an empty entry for one lease so delayed messages
        # cannot reopen a closed window.
        windows[window] = {'sequence': sequence, 'tabs': current, 'expires': now + LEASE_SECONDS}
        workflow_service._atomic_write_workflow(_lease_file(), json.dumps(windows).encode('utf-8'))
        return {'sequence': sequence, 'resumed': sequence > 1 and not previous}


def status_locked(workflow_id):
    status = 'closed'
    for row in _windows_locked(time()).values():
        tabs = row['tabs']
        if workflow_id in tabs:
            if tabs[workflow_id]:
                return 'dirty'
            status = 'open'
    return status
