"""Editor-only window registrations, ordered with saved workflow publication."""

import re

from backend.services import workflow_service


# Access only under lock_workflow_files. Keep the last sequence after a close
# so a delayed dirty update cannot resurrect the window.
_windows = {}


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
        if sequence > _windows.get(window, (0,))[0]:
            _windows[window] = sequence, current
        return {'sequence': _windows[window][0]}


def status_locked(workflow_id):
    status = 'closed'
    for _, tabs in _windows.values():
        if workflow_id in tabs:
            if tabs[workflow_id]:
                return 'dirty'
            status = 'open'
    return status
