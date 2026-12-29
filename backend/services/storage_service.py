import hashlib
import base64
import copy
import heapq
import json
import mimetypes
import os
import re
import shutil
import sqlite3
import tempfile
import threading
import time
import uuid
import weakref
from collections import Counter
from contextlib import contextmanager, nullcontext
from datetime import datetime, timedelta
from urllib.parse import quote, unquote_to_bytes

from backend import config
from backend.services import workflow_service
from backend.services.database_compaction import compact_sqlite_database
from backend.services.svg_image import SVG_MIME, is_svg_mime, validate_static_svg
from backend.services.undo_media import UndoMediaMixin


SCHEMA_VERSION = 10
MEDIA_TRANSITION_INTENTS = {'save', 'delete', 'undo', 'redo'}
MEDIA_OWNER_NODE_TYPES = {
    'ImageGenerate', 'ImagePreview', 'ImageImport', 'ImageResize', 'ImageSave', 'ImageCompare', 'ImageMerge',
    'ECommerceImageSet', 'ProductRetouch', 'VideoGenerate', 'BatchSweep'
}
COMMERCE_CANDIDATE_LIMIT = 4
COMMERCE_CANDIDATE_ASSET = re.compile(r'media:[a-zA-Z0-9_-]+')
COMMERCE_CANDIDATE_PLAN = re.compile(r'v1-[0-9a-f]{1,8}-[0-9a-f]{1,8}-[0-9]{1,5}')
COMMERCE_PRESET_GALLERY_SLOTS = {
    'taobao': {'main', 'detail', 'feature', 'scene', 'white'},
    'jd': {'main', 'angle', 'detail', 'feature', 'scene'},
    'pinduoduo': {'main', 'angle', 'detail', 'feature', 'scene'},
    'douyin': {'main', 'angle', 'detail', 'feature', 'scene'},
    'amazon': {'main', 'angle', 'detail', 'feature', 'scene', 'included'},
}
COMMERCE_PRESET_DETAIL_SLOTS = {'detail-overview', 'detail-feature', 'detail-closeup', 'detail-scene'}
COMMERCE_SCENE_ID = re.compile(r'scene-[a-z0-9_-]{1,64}')
STORAGE_MODE_VERSION = 1
INTEGRITY_REPORT_VERSION = 1
INTEGRITY_SCANNER_VERSION = 2
MAX_SAFETY_STATE_BYTES = 64 * 1024
FAST_CHECK_BUDGET_SECONDS = 1.0
SAFETY_STATES = {'healthy', 'scan_required', 'scanning', 'gc_suspended', 'repair_required'}
HISTORY_MAX_ENTRIES = 1000
HISTORY_RETENTION_DAYS = 365
DEFAULT_MEDIA_CACHE_LIMIT_BYTES = 10 * 1024 * 1024 * 1024
CACHE_MAINTENANCE_INTERVAL_SECONDS = 5 * 60
MEDIA_OPERATION_OWNER_GRACE_MS = 5 * 60 * 1000
MEDIA_QUARANTINE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
DOCUMENT_NAMES = {
    'session', 'ui_bootstrap', 'prompt_library', 'subflow_blueprints', 'logs_state',
    'request_statistics', 'update_state', 'network_detection',
    'notice_state', 'export_settings', 'viewport_state'
}


class StorageError(Exception):
    pass


class StorageDocumentConflict(StorageError):
    pass


def _validate_asset_mime(body, mime_type):
    if not is_svg_mime(mime_type):
        return mime_type
    try:
        validate_static_svg(body)
    except ValueError as error:
        raise StorageError(str(error)) from error
    return SVG_MIME


class StorageService(UndoMediaMixin):
    _initialization_locks = weakref.WeakValueDictionary()
    _initialization_locks_guard = threading.Lock()

    def __init__(self, database_path=None, assets_dir=None, temp_dir=None, exports_dir=None,
                 fast_check_budget_seconds=FAST_CHECK_BUDGET_SECONDS,
                 transition_fault_injector=None, supported_schema_version=SCHEMA_VERSION, workflows_dir=None):
        self.database_path = database_path or config.DATABASE_PATH
        self.assets_dir = assets_dir or config.ASSETS_DIR
        self.temp_dir = temp_dir or config.DATA_TEMP_DIR
        self.exports_dir = exports_dir or config.EXPORTS_DIR
        self.workflows_dir = workflows_dir or config.WORKFLOWS_DIR
        identity = os.path.normcase(os.path.abspath(self.database_path))
        with self._initialization_locks_guard:
            self._initialization_lock = self._initialization_locks.setdefault(identity, threading.RLock())
        self._lock = threading.RLock()
        self._initialized = False
        self._safety_status = None
        self._fast_check_budget_seconds = max(0, float(fast_check_budget_seconds))
        self._transition_fault_injector = transition_fault_injector or (lambda _stage: None)
        self._integrity_coordinator_id = str(uuid.uuid4())
        self._background_scan_pending = False
        self._stats_lock = threading.Lock()
        self._stats_cache = {}
        self._supported_schema_version = int(supported_schema_version)
        self._database_compaction_pending = False
        self._undo_runtime_id = str(uuid.uuid4())
        self._undo_closing = False

    def initialize(self):
        if self._initialized:
            return
        # Serialize same-process instances before reading or replacing shared safety state.
        with self._lock, self._initialization_lock, workflow_service.lock_file(self._safety_path + '.lock'):
            if self._initialized:
                return
            fast_check_started = time.monotonic()
            for path in (os.path.dirname(self.database_path), self.assets_dir, self.temp_dir, self.exports_dir):
                os.makedirs(path, exist_ok=True)
            schema_version = self._read_schema_version()
            fast_check_timed_out = time.monotonic() - fast_check_started > self._fast_check_budget_seconds
            if schema_version == 'unreadable':
                self._replace_corrupt_database()
                self._initialized = True
                return
            if schema_version is not None and schema_version > self._supported_schema_version:
                self._initialize_safety_status(('repair_required', 'unknown_schema_version'))
                self._initialized = True
                return
            schema_structure_changed = (
                schema_version == SCHEMA_VERSION and not self._has_expected_schema_structure()
            )
            fast_check_timed_out = (
                fast_check_timed_out
                or time.monotonic() - fast_check_started > self._fast_check_budget_seconds
            )
            forced_state = None
            if schema_version is not None and schema_version != SCHEMA_VERSION:
                forced_state = ('scan_required', 'schema_version_changed')
            elif schema_structure_changed:
                forced_state = ('scan_required', 'schema_structure_changed')
            if fast_check_timed_out:
                forced_state = ('gc_suspended', 'fast_check_timeout')
            # Existing stores publish their bounded structural verdict before any
            # potentially unbounded schema repair or legacy reference backfill.
            if schema_version is not None:
                self._initialize_safety_status(forced_state)
            try:
                self._create_schema()
            except sqlite3.DatabaseError:
                self._replace_corrupt_database()
            else:
                if schema_version is None:
                    self._initialize_safety_status(forced_state)
            self._initialized = True

    def run_at_storage_epoch(self, expected_epoch, action):
        """Run a document mutation under the same lock that fences storage epoch changes."""
        self.initialize()
        with self._lock:
            if expected_epoch and str(expected_epoch) != str(self._safety_status.get('storageEpoch') or ''):
                raise StorageError('Media asset storage epoch changed')
            return action()

    def _read_schema_version(self):
        if not os.path.exists(self.database_path):
            return None
        connection = sqlite3.connect(f'file:{quote(os.path.abspath(self.database_path))}?mode=ro', uri=True, timeout=0.25)
        try:
            row = connection.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone()
            return int(row[0]) if row else None
        except sqlite3.OperationalError as error:
            return None if 'no such table' in str(error).lower() else 'unreadable'
        except (sqlite3.DatabaseError, TypeError, ValueError):
            return 'unreadable'
        finally:
            connection.close()

    def _has_expected_schema_structure(self):
        required = {
            'meta', 'documents', 'assets', 'history', 'media_asset_refs',
            'media_asset_owners', 'media_asset_owner_items', 'media_asset_transitions',
            'media_workflow_revisions',
            'media_workflow_owner_lists',
            'media_operation_owner_items',
            'media_cancelled_operation_owners',
            'media_integrity_changes', 'media_integrity_coordinator',
            'media_asset_quarantine',
            'media_gc_candidate_provenance',
        }
        try:
            connection = sqlite3.connect(f'file:{quote(os.path.abspath(self.database_path))}?mode=ro', uri=True, timeout=0.25)
            try:
                tables = {
                    row[0] for row in connection.execute(
                        "SELECT name FROM sqlite_master WHERE type='table'"
                    )
                }
                transition_columns = {
                    row[1] for row in connection.execute('PRAGMA table_info(media_asset_transitions)')
                }
                return required.issubset(tables) and 'intent' in transition_columns
            finally:
                connection.close()
        except sqlite3.DatabaseError:
            return False

    @property
    def _safety_path(self):
        return f'{self.database_path}.media-safety.json'

    @property
    def _integrity_checkpoint_path(self):
        return f'{self.database_path}.media-integrity-checkpoint.json'

    def _storage_identities(self):
        instance_id = os.path.normcase(os.path.abspath(self.database_path))
        if os.path.exists(self.database_path):
            try:
                connection = sqlite3.connect(f'file:{quote(os.path.abspath(self.database_path))}?mode=ro', uri=True, timeout=0.25)
                try:
                    row = connection.execute("SELECT value FROM meta WHERE key='storage_instance_id'").fetchone()
                    if row and row[0]:
                        instance_id = str(row[0])
                finally:
                    connection.close()
            except sqlite3.DatabaseError:
                pass
        database_identity = hashlib.sha256(instance_id.encode('utf-8')).hexdigest()
        normalized_directory = os.path.normcase(os.path.abspath(self.assets_dir))
        directory_identity = hashlib.sha256(normalized_directory.encode('utf-8')).hexdigest()
        combined = f'{database_identity}|{directory_identity}|{STORAGE_MODE_VERSION}'
        return database_identity, directory_identity, hashlib.sha256(combined.encode('utf-8')).hexdigest()

    def _write_safety_status(self, status):
        directory = os.path.dirname(self._safety_path)
        os.makedirs(directory, exist_ok=True)
        fd, temporary_path = tempfile.mkstemp(prefix='media-safety-', dir=directory)
        try:
            with os.fdopen(fd, 'w', encoding='utf-8') as output:
                json.dump(status, output, ensure_ascii=False, separators=(',', ':'))
                output.flush()
                os.fsync(output.fileno())
            os.replace(temporary_path, self._safety_path)
        finally:
            if os.path.exists(temporary_path):
                os.remove(temporary_path)

    def _initialize_safety_status(self, forced_state=None):
        database_identity, directory_identity, identity = self._storage_identities()
        status = None
        safety_state_unreadable = False
        try:
            if os.path.getsize(self._safety_path) > MAX_SAFETY_STATE_BYTES:
                raise OSError('Safety state exceeds bounded fast-check size')
            with open(self._safety_path, encoding='utf-8') as source:
                status = json.load(source)
        except FileNotFoundError:
            pass
        except (OSError, json.JSONDecodeError):
            safety_state_unreadable = True
        required_fields = {
            'storageIdentity', 'databaseIdentity', 'directoryIdentity', 'storageModeVersion',
            'storageEpoch', 'state', 'reason', 'detectedAt', 'reportVersion',
            'recoveryConditions', 'cleanShutdown',
        }
        safety_state_invalid = isinstance(status, dict) and (
            not required_fields.issubset(status)
            or status.get('state') not in SAFETY_STATES
            or status.get('storageModeVersion') != STORAGE_MODE_VERSION
            or status.get('reportVersion') != INTEGRITY_REPORT_VERSION
            or not all(isinstance(status.get(key), str) and status.get(key)
                       for key in ('storageIdentity', 'databaseIdentity', 'directoryIdentity', 'storageEpoch', 'reason'))
            or not isinstance(status.get('detectedAt'), int)
            or not isinstance(status.get('recoveryConditions'), list)
            or not isinstance(status.get('cleanShutdown'), bool)
        )
        if isinstance(status, dict) and not safety_state_invalid:
            optional = {'reportId', 'reportPublishedAt', 'integrityReport'}
            status = {key: status[key] for key in required_fields | optional if key in status}
        if safety_state_invalid:
            status = None
        now = int(time.time() * 1000)
        identity_changed = isinstance(status, dict) and status.get('storageIdentity') != identity
        unclean_shutdown = isinstance(status, dict) and status.get('cleanShutdown') is False
        if not isinstance(status, dict) or identity_changed:
            status = {
                'storageIdentity': identity,
                'databaseIdentity': database_identity,
                'directoryIdentity': directory_identity,
                'storageModeVersion': STORAGE_MODE_VERSION,
                'storageEpoch': str(uuid.uuid4()),
                'state': 'scan_required',
                'reason': 'storage_identity_changed' if identity_changed else 'first_use',
                'detectedAt': now,
                'reportVersion': INTEGRITY_REPORT_VERSION,
                'recoveryConditions': ['complete_integrity_scan'],
            }
        elif unclean_shutdown and status.get('state') in {'healthy', 'scan_required'}:
            status.update({
                'state': 'gc_suspended',
                'reason': 'unclean_shutdown',
                'detectedAt': now,
                'recoveryConditions': ['complete_integrity_scan'],
            })
        status.setdefault('databaseIdentity', database_identity)
        status.setdefault('directoryIdentity', directory_identity)
        if safety_state_unreadable:
            forced_state = ('repair_required', 'safety_state_unreadable')
        elif safety_state_invalid:
            forced_state = ('repair_required', 'safety_state_invalid')
        if forced_state:
            recovery_conditions = ['complete_integrity_scan']
            if forced_state[1] == 'unknown_schema_version':
                recovery_conditions.insert(0, 'use_supported_application_version')
            status.update({
                'state': forced_state[0],
                'reason': forced_state[1],
                'detectedAt': now,
                'recoveryConditions': recovery_conditions,
            })
            if forced_state[1] == 'schema_version_changed':
                status['storageEpoch'] = str(uuid.uuid4())
        status['cleanShutdown'] = False
        self._safety_status = status
        self._write_safety_status(status)

    def get_storage_safety_status(self):
        self.initialize()
        status = {key: value for key, value in self._safety_status.items()
                  if key not in {'cleanShutdown', 'integrityReport'}}
        status['backgroundScanPending'] = self._background_scan_pending
        return status

    def set_background_scan_pending(self, pending):
        self._background_scan_pending = bool(pending)

    def assert_storage_writable(self):
        self.initialize()
        minimum = int(self.get_meta('minimum_compatible_schema_version', '0') or 0)
        if (self._safety_status.get('reason') == 'unknown_schema_version'
                or minimum > self._supported_schema_version):
            raise StorageError('This application version cannot write the upgraded storage schema')

    def get_media_integrity_report(self):
        self.initialize()
        report = self._safety_status.get('integrityReport')
        return dict(report) if isinstance(report, dict) else None

    def mark_clean_shutdown(self):
        self.initialize()
        with self._lock, workflow_service.lock_file(self._safety_path + '.lock'):
            status = self._disk_safety_for_current_epoch()
            if status:
                status['cleanShutdown'] = True
                self._write_safety_status(status)
                self._safety_status = status

    def _write_json_atomic(self, path, value):
        directory = os.path.dirname(path)
        os.makedirs(directory, exist_ok=True)
        fd, temporary_path = tempfile.mkstemp(prefix='media-integrity-', dir=directory)
        try:
            with os.fdopen(fd, 'w', encoding='utf-8') as output:
                json.dump(value, output, ensure_ascii=False, separators=(',', ':'))
                output.flush()
                os.fsync(output.fileno())
            os.replace(temporary_path, path)
        finally:
            if os.path.exists(temporary_path):
                os.remove(temporary_path)

    @staticmethod
    def _commerce_saved_candidates(commerce):
        """Read canonical candidate records emitted by workflow serialization."""
        if not isinstance(commerce, dict):
            return []
        selected = commerce.get('selectedShotIds')
        candidates = commerce.get('candidates')
        if not isinstance(selected, list) or not isinstance(candidates, list):
            return []
        selected_ids = {shot_id for shot_id in selected if isinstance(shot_id, str)}
        aspect_groups = (commerce.get('galleryAspect'), commerce.get('detailAspect'))
        plan = commerce.get('plan')
        plan_shots = plan.get('shots') if isinstance(plan, dict) else None
        planned = None
        if isinstance(plan_shots, list):
            planned = {shot['id']: shot for shot in plan_shots
                       if isinstance(shot, dict) and isinstance(shot.get('id'), str)}
        versions_by_shot = {}
        retained = []
        for candidate in candidates:
            if not isinstance(candidate, dict):
                continue
            shot_id, asset_key, aspect = (candidate.get(field) for field in ('shotId', 'assetKey', 'aspect'))
            if (not isinstance(shot_id, str) or shot_id not in selected_ids
                    or not isinstance(asset_key, str) or not COMMERCE_CANDIDATE_ASSET.fullmatch(asset_key)
                    or not isinstance(aspect, str) or aspect not in aspect_groups):
                continue
            if planned is not None:
                shot = planned.get(shot_id, {})
                if shot.get('source') != 'generate' or shot.get('aspect') != aspect:
                    continue
            draft, plan_key = candidate.get('draft'), candidate.get('planKey')
            prompt = draft.get('prompt') if isinstance(draft, dict) else None
            version_key = candidate.get('key')
            if (not isinstance(prompt, str) or not prompt.strip()
                    or not isinstance(plan_key, str) or not COMMERCE_CANDIDATE_PLAN.fullmatch(plan_key)
                    or version_key != f'{asset_key}:{plan_key}'):
                continue
            versions = versions_by_shot.setdefault(shot_id, set())
            if version_key not in versions and len(versions) < COMMERCE_CANDIDATE_LIMIT:
                versions.add(version_key)
                retained.append(candidate)
        return retained

    @staticmethod
    def _commerce_reference_keys(values):
        if not isinstance(values, list):
            return []
        return list(dict.fromkeys(key for key in values
                                  if isinstance(key, str) and COMMERCE_CANDIDATE_ASSET.fullmatch(key)))[:3]

    @staticmethod
    def _commerce_previous_export_asset_keys(commerce):
        """Read previous export records with explicit ownership distinct from current output."""
        rows = commerce.get('previousExportResults') if isinstance(commerce, dict) else None
        if not isinstance(rows, list):
            return []
        by_slot = {}
        for row in rows:
            if not isinstance(row, dict):
                continue
            platform, slot, key, order = (row.get(field) for field in ('platformId', 'shotId', 'outputKey', 'order'))
            if (not isinstance(platform, str) or platform not in COMMERCE_PRESET_GALLERY_SLOTS
                    or not isinstance(slot, str) or not isinstance(key, str) or not COMMERCE_CANDIDATE_ASSET.fullmatch(key)
                    or type(order) is not int or not 0 <= order <= 2**53 - 1):
                continue
            if slot not in COMMERCE_PRESET_GALLERY_SLOTS[platform] and slot not in COMMERCE_PRESET_DETAIL_SLOTS:
                label = row.get('label')
                if (not COMMERCE_SCENE_ID.fullmatch(slot) or row.get('group') not in ('gallery', 'detail')
                        or not isinstance(label, str) or not label.strip()):
                    continue
            by_slot.setdefault((platform, slot), (key, row.get('retained') is True))
        return list(dict.fromkeys(key for key, retained in by_slot.values() if retained))

    @classmethod
    def _workflow_node_owned_keys(cls, node):
        data = node.get('data') if isinstance(node.get('data'), dict) else {}
        keys = data.get('mediaAssetKeys') if isinstance(data.get('mediaAssetKeys'), list) else node.get('mediaAssetKeys')
        keys = keys if isinstance(keys, list) else []
        if not keys and node.get('type') == 'ImageImport':
            keys = [node.get('imageImportAssetKey') or data.get('imageImportAssetKey')]
        normalized = [key for key in keys if isinstance(key, str) and key.startswith('media:')]
        # Match readMediaAssetKeys: video batches can overlap the manifest,
        # including repeated positions. A legacy single video is its fallback.
        videos = data.get('videos') if data.get('videos') is not None else node.get('videos')
        if isinstance(videos, list) and videos:
            video_keys = [item.get('assetKey') for item in videos if isinstance(item, dict)]
        else:
            single = data.get('video') if data.get('video') is not None else node.get('video')
            key = single.get('assetKey') if isinstance(single, dict) else None
            video_keys = [data.get('audioAssetKey') or node.get('audioAssetKey') or key or data.get('videoAssetKey') or node.get('videoAssetKey')]
        available = Counter(normalized)
        for key in video_keys:
            if isinstance(key, str) and key.startswith('media:'):
                if not available[key]:
                    normalized.append(key)
                else:
                    available[key] -= 1
        if node.get('type') == 'ImageGenerate':
            interrupted = data.get('interruptedMediaResult') or node.get('interruptedMediaResult')
            items = interrupted.get('items') if isinstance(interrupted, dict) else None
            if isinstance(items, list):
                normalized.extend(item['assetId'] for item in items if isinstance(item, dict)
                                  and item.get('status') == 'success' and isinstance(item.get('assetId'), str)
                                  and item['assetId'].startswith('media:'))
        if node.get('type') == 'BatchSweep':
            round_data = node.get('batchSweepRound') or data.get('batchSweepRound') or {}
            references = round_data.get('referenceIdentities') if isinstance(round_data, dict) else []
            if isinstance(references, list):
                for reference in references:
                    key = reference.get('assetKey') if isinstance(reference, dict) else None
                    if isinstance(key, str) and key.startswith('media:') and key not in normalized:
                        normalized.append(key)
            return normalized
        if node.get('type') == 'ECommerceImageSet':
            commerce = node.get('commerceImageSet')
            if commerce is None:
                commerce = data.get('commerceImageSet')
            active = set(normalized)
            results = commerce.get('results') if isinstance(commerce, dict) else None
            detail_sources = [row['assetKey'] for row in results
                              if isinstance(row, dict) and row.get('status') == 'completed'
                              and row.get('detailAssetKind') == 'clean'
                              and isinstance(row.get('detailOutputKey'), str) and row['detailOutputKey'] in active
                              and isinstance(row.get('assetKey'), str) and COMMERCE_CANDIDATE_ASSET.fullmatch(row['assetKey'])
                              ] if isinstance(results, list) else []
            candidates = cls._commerce_saved_candidates(commerce)
            references = commerce.get('shotReferences') if isinstance(commerce, dict) else None
            shot_lists = references.values() if isinstance(references, dict) else ()
            history = dict.fromkeys([
                *(row['assetKey'] for row in candidates), *cls._commerce_previous_export_asset_keys(commerce),
                *detail_sources, *(key for values in shot_lists for key in cls._commerce_reference_keys(values)),
                *(key for row in candidates for field in ('referenceAssetKeys', 'sharedReferenceAssetKeys')
                  for key in cls._commerce_reference_keys(row['draft'].get(field))),
            ])
            normalized.extend(key for key in history if key not in active)
            return normalized
        if node.get('type') != 'ProductRetouch' or len(keys) != 1:
            return normalized
        comparison = node.get('productRetouchComparison')
        if comparison is None:
            comparison = data.get('productRetouchComparison')
        if not isinstance(comparison, dict) or keys[0] != comparison.get('resultAssetKey'):
            return normalized
        original, result = comparison.get('originalAssetKey'), comparison.get('resultAssetKey')
        if all(isinstance(key, str) and key.startswith('media:') and len(key) > 6
               and not any(char.isspace() for char in key) for key in (original, result)):
            normalized.append(original)
        return normalized

    @classmethod
    def _workflow_node_media_reference(cls, workflow, node):
        workflow_id = str(workflow.get('workflowId') or '').strip() if isinstance(workflow, dict) else ''
        node_id = str(node.get('id') or '').strip() if isinstance(node, dict) else ''
        if not workflow_id or not node_id:
            return None
        ordered = cls._workflow_node_owned_keys(node)
        if not ordered and not workflow.get('mediaOwnershipStorageEpoch'):
            # Pre-ownership documents could store results in an explicit output
            # record. Prompt mentions and operation metadata are not outputs.
            output = node.get('output')
            if isinstance(output, dict):
                keys = output.get('assetKeys') or [output.get('assetKey')]
                if isinstance(keys, list):
                    ordered = [key for key in keys if isinstance(key, str) and key]
        if not ordered:
            return None
        return {
            'workflowId': workflow_id, 'revision': int(workflow.get('mediaOwnershipRevision') or 0),
            'ownerType': ('prompt-agent-result' if node.get('type') == 'PromptAgentResult'
                          else 'workflow-import' if node.get('type') == 'ImageImport' else 'workflow-node'),
            'ownerId': node_id, 'assetKeys': ordered,
        }

    @classmethod
    def _workflow_media_references(cls, workflows):
        return [reference for workflow in workflows or [] for node in cls._workflow_media_consumers(workflow)
                if (reference := cls._workflow_node_media_reference(workflow, node))]

    @staticmethod
    def _workflow_media_consumers(workflow):
        nodes = list(workflow.get('nodes') or []) if isinstance(workflow, dict) else []
        conversation = workflow.get('promptAgent') or {} if isinstance(workflow, dict) else {}
        if not isinstance(conversation, dict):
            return nodes
        groups, runs = {}, {}
        for message in [*(conversation.get('archivedMessages') or []), *(conversation.get('messages') or [])]:
            group = message.get('proposalGroup') if isinstance(message, dict) else None
            if isinstance(group, dict) and isinstance(group.get('id'), str) and group['id']:
                groups[f"proposal:{group['id']}"] = group
            for run in (message.get('runs') or []) if isinstance(message, dict) else []:
                if isinstance(run, dict) and isinstance(run.get('runId'), str) and run['runId']:
                    runs.setdefault(run['runId'], run)
        for collection in (groups, runs):
            nodes.extend({'id': identity, 'type': 'PromptAgentResult', 'data': data}
                         for identity, data in collection.items())
        return nodes

    @classmethod
    def _session_agent_references(cls, session):
        references = []
        for tab in (session.get('workflowTabs') or []) if isinstance(session, dict) else []:
            workflow = tab.get('data') if isinstance(tab, dict) else None
            if not isinstance(workflow, dict):
                continue
            workflow = {**workflow, 'workflowId': tab.get('workflowId') or workflow.get('workflowId')}
            for consumer in cls._workflow_media_consumers(workflow):
                if consumer.get('type') != 'PromptAgentResult':
                    continue
                reference = cls._workflow_node_media_reference(workflow, consumer)
                if reference:
                    reference['sessionOwnerId'] = 'session:' + json.dumps(
                        [reference['workflowId'], reference['ownerId']], separators=(',', ':'))
                    references.append(reference)
        return references

    def _integrity_source_page(self, source, cursor, limit, workflows):
        """Read at most one bounded evidence page after a stable source cursor."""
        limit = max(1, min(1000, int(limit)))
        if source == 'workflows':
            state = dict(cursor) if isinstance(cursor, dict) else {'workflowIndex': 0, 'nodeIndex': 0}
            page = []
            inspected = 0
            workflow_list = workflows or []
            while inspected < limit and state['workflowIndex'] < len(workflow_list):
                workflow = workflow_list[state['workflowIndex']]
                nodes = self._workflow_media_consumers(workflow)
                if state['nodeIndex'] >= len(nodes):
                    state['workflowIndex'] += 1
                    state['nodeIndex'] = 0
                    continue
                node = nodes[state['nodeIndex']]
                state['nodeIndex'] += 1
                inspected += 1
                reference = self._workflow_node_media_reference(workflow, node)
                if reference:
                    page.append(reference)
            done = state['workflowIndex'] >= len(workflow_list)
            return page, state, done, {}
        queries = {
            'owners': '''SELECT rowid AS scan_rowid, workflow_id, owner_type, owner_id,
                generation, document_revision, tombstoned FROM media_asset_owners
                WHERE rowid>? ORDER BY rowid LIMIT ?''',
            'ownerItems': '''SELECT rowid AS scan_rowid, workflow_id, owner_type, owner_id,
                position, asset_key FROM media_asset_owner_items WHERE rowid>? ORDER BY rowid LIMIT ?''',
            'references': '''SELECT rowid AS scan_rowid, owner_type, owner_id, asset_key
                FROM media_asset_refs WHERE rowid>? ORDER BY rowid LIMIT ?''',
            'assets': '''SELECT rowid AS scan_rowid, * FROM assets WHERE rowid>? ORDER BY rowid LIMIT ?''',
            'transitions': '''SELECT rowid AS scan_rowid, idempotency_key, workflow_id,
                owner_type, owner_id, operation_id, status FROM media_asset_transitions
                WHERE rowid>? AND status NOT IN ('completed', 'superseded') ORDER BY rowid LIMIT ?''',
        }
        if source in queries:
            with self._connect() as db:
                fetched = [dict(row) for row in db.execute(queries[source], (int(cursor or 0), limit + 1))]
            done = len(fetched) <= limit
            page = fetched[:limit]
            next_cursor = page[-1]['scan_rowid'] if page else int(cursor or 0)
            for row in page:
                row.pop('scan_rowid', None)
            return page, next_cursor, done, {}
        if source == 'files':
            root = os.path.realpath(self.assets_dir)
            state = dict(cursor) if isinstance(cursor, dict) else {
                'pendingDirectories': [''], 'currentDirectory': '', 'afterName': '',
            }
            page = []
            directory_revisions = {}
            work_units = 0
            while (len(page) < limit and work_units < limit
                   and (state['currentDirectory'] or state['afterName'] or state['pendingDirectories'])):
                if not state['currentDirectory'] and not state['afterName']:
                    state['currentDirectory'] = state['pendingDirectories'].pop(0)
                    state['afterName'] = ''
                directory = os.path.realpath(os.path.join(root, state['currentDirectory']))
                if os.path.commonpath((root, directory)) != root:
                    raise StorageError('Unsafe media path encountered during integrity scan')
                # Re-read each page and fingerprint every entry. A same-timestamp
                # insertion before afterName must invalidate this paged traversal.
                entry_limit = max(1, limit - work_units)
                entries, signature = self._integrity_directory_page(
                    directory, state['afterName'], entry_limit)
                directory_revisions[state['currentDirectory']] = signature
                exhausted = len(entries) <= entry_limit
                work_units += 1 + min(len(entries), entry_limit)
                for entry in entries[:entry_limit]:
                    name = entry.name
                    state['afterName'] = name
                    relative = os.path.relpath(entry.path, root).replace(os.sep, '/')
                    if entry.is_dir(follow_symlinks=False):
                        state['pendingDirectories'].append(relative)
                    elif entry.is_file(follow_symlinks=False):
                        page.append(relative)
                if exhausted:
                    state['currentDirectory'] = ''
                    state['afterName'] = ''
                else:
                    break
            done = not state['currentDirectory'] and not state['afterName'] and not state['pendingDirectories']
            return page, state, done, directory_revisions
        if source == 'sourceErrors':
            # File errors are collected alongside the bounded file page.
            return [], cursor, True, {}
        raise StorageError('Unknown Media integrity scan source')

    @staticmethod
    def _integrity_directory_page(directory, after_name, limit):
        count = checksum = 0

        def entries_with_fingerprint(iterator):
            nonlocal count, checksum
            for entry in iterator:
                kind = 'd' if entry.is_dir(follow_symlinks=False) else (
                    'f' if entry.is_file(follow_symlinks=False) else 'o')
                encoded = f'{kind}:{entry.name}'.encode('utf-8', 'surrogatepass')
                checksum = (checksum + int.from_bytes(
                    hashlib.blake2b(encoded, digest_size=16).digest(), 'big')) % (1 << 128)
                count += 1
                if entry.name > after_name:
                    yield entry

        with os.scandir(directory) as iterator:
            page = heapq.nsmallest(limit + 1, entries_with_fingerprint(iterator), key=lambda entry: entry.name)
        modified = os.stat(directory).st_mtime_ns
        return page, f'{modified}:{count}:{checksum:032x}'

    @staticmethod
    def _inspect_integrity_file(path):
        with open(path, 'rb') as source:
            source.read(1)

    def _inspect_integrity_file_with_retry(self, path, attempts=3):
        for attempt in range(max(1, int(attempts))):
            try:
                self._inspect_integrity_file(path)
                return True
            except OSError:
                if attempt + 1 < attempts:
                    time.sleep(0.001 * (2 ** attempt))
        return False

    def _set_scan_failure(self, reason):
        self._safety_status.update({
            'state': 'repair_required', 'reason': reason, 'detectedAt': int(time.time() * 1000),
            'recoveryConditions': ['repair_storage', 'complete_integrity_scan'],
        })
        self._write_safety_status(self._safety_status)

    def _claim_integrity_scan(self):
        now = int(time.time() * 1000)
        token = str(uuid.uuid4())
        with self._connect() as db:
            db.execute('BEGIN IMMEDIATE')
            lease = db.execute('SELECT * FROM media_integrity_coordinator WHERE singleton=1').fetchone()
            if lease and lease['lease_expires_at'] > now:
                raise StorageError('Another Media integrity scan coordinator holds the lease')
            db.execute('''INSERT INTO media_integrity_coordinator(
                    singleton, coordinator_id, lease_token, lease_expires_at) VALUES(1, ?, ?, ?)
                ON CONFLICT(singleton) DO UPDATE SET coordinator_id=excluded.coordinator_id,
                    lease_token=excluded.lease_token, lease_expires_at=excluded.lease_expires_at''',
                (self._integrity_coordinator_id, token, now + 60000))
        return token

    def _release_integrity_scan(self, token):
        with self._connect() as db:
            db.execute('BEGIN IMMEDIATE')
            db.execute('''UPDATE media_integrity_coordinator SET lease_expires_at=0
                WHERE singleton=1 AND coordinator_id=? AND lease_token=?''',
                (self._integrity_coordinator_id, token))

    def _assert_integrity_scan_lease(self, token):
        with self._connect() as db:
            lease = db.execute('SELECT * FROM media_integrity_coordinator WHERE singleton=1').fetchone()
        if (not lease or lease['coordinator_id'] != self._integrity_coordinator_id
                or lease['lease_token'] != token or lease['lease_expires_at'] < int(time.time() * 1000)):
            raise StorageError('Media integrity scan lease was superseded')

    def _write_integrity_checkpoint(self, token, checkpoint):
        """Fence the checkpoint file write inside the coordinator's SQLite lease transaction."""
        with self._connect() as db:
            db.execute('BEGIN IMMEDIATE')
            lease = db.execute('SELECT * FROM media_integrity_coordinator WHERE singleton=1').fetchone()
            if (not lease or lease['coordinator_id'] != self._integrity_coordinator_id
                    or lease['lease_token'] != token or lease['lease_expires_at'] < int(time.time() * 1000)):
                raise StorageError('Media integrity scan lease was superseded')
            db.execute('UPDATE media_integrity_coordinator SET lease_expires_at=? WHERE singleton=1',
                       (int(time.time() * 1000) + 60000,))
            self._write_json_atomic(self._integrity_checkpoint_path, checkpoint)

    def _publish_integrity_report(self, token, cutoff_revision, report, status, directory_revisions):
        """Publish only while ordinary writers are fenced at the declared cutoff."""
        with self._connect() as db:
            db.execute('BEGIN IMMEDIATE')
            lease = db.execute('SELECT * FROM media_integrity_coordinator WHERE singleton=1').fetchone()
            current_revision = int(db.execute(
                'SELECT COALESCE(MAX(revision), 0) FROM media_integrity_changes').fetchone()[0])
            if (not lease or lease['coordinator_id'] != self._integrity_coordinator_id
                    or lease['lease_token'] != token or current_revision != int(cutoff_revision)
                    or str(self._safety_status.get('storageEpoch')) != str(report['storageEpoch'])
                    or not self._integrity_directories_match(directory_revisions)):
                return False
            verification = self._integrity_report_verification(db, report['damageItems'])
            report['verification'] = verification
            guarded = bool(report['damageItems']) or verification['pendingTransitionCount'] > 0 \
                or not verification['quarantineValid']
            status.update({
                'state': 'gc_suspended' if guarded else 'healthy',
                'reason': 'integrity_damage_detected' if guarded else 'integrity_scan_complete',
                'recoveryConditions': (['resolve_integrity_damage', 'complete_integrity_scan']
                                       if guarded else []),
            })
            self._safety_status.update(status)
            self._safety_status['integrityReport'] = report
            self._write_safety_status(self._safety_status)
        return True

    def _integrity_directories_match(self, revisions):
        root = os.path.realpath(self.assets_dir)
        try:
            for relative, expected in revisions.items():
                if not isinstance(expected, str):
                    return False
                directory = os.path.realpath(os.path.join(root, *relative.split('/')))
                if os.path.commonpath((root, directory)) != root:
                    return False
                modified = os.stat(directory).st_mtime_ns
                if not expected.startswith(f'{modified}:'):
                    return False
                _, signature = self._integrity_directory_page(directory, '', 1)
                if signature != expected:
                    return False
            return True
        except (OSError, ValueError):
            return False

    @staticmethod
    def _valid_integrity_checkpoint(checkpoint, epoch, partition_names):
        if not isinstance(checkpoint, dict):
            return False
        required = {
            'scannerVersion': int, 'reportVersion': int, 'storageEpoch': str, 'scanId': str,
            'sourceIndex': int, 'cursor': int, 'partitionRevisions': dict, 'damageCounts': dict,
            'damageItems': list, 'rescanSet': list, 'rescanCount': int, 'startedAt': int,
            'cutoffRevision': int, 'sourceCursors': dict, 'evidence': dict, 'nextBatchSize': int,
            'phase': str, 'validationEvidence': dict,
            'fileDirectoryRevisions': dict, 'validationFileDirectoryRevisions': dict,
        }
        if any(key not in checkpoint or not isinstance(checkpoint[key], expected)
               for key, expected in required.items()):
            return False
        cursors = checkpoint['sourceCursors']
        if set(cursors) != set(partition_names):
            return False
        for name, cursor in cursors.items():
            if name == 'files':
                if (not isinstance(cursor, dict)
                        or not {'pendingDirectories', 'currentDirectory', 'afterName'} <= set(cursor)
                        or not isinstance(cursor['pendingDirectories'], list)
                        or not all(isinstance(path, str) for path in cursor['pendingDirectories'])
                        or not isinstance(cursor['currentDirectory'], str)
                        or not isinstance(cursor['afterName'], str)):
                    return False
            elif name == 'workflows' and isinstance(cursor, dict):
                if (not {'workflowIndex', 'nodeIndex'} <= set(cursor)
                        or not all(isinstance(cursor[key], int) and cursor[key] >= 0
                                   for key in ('workflowIndex', 'nodeIndex'))):
                    return False
            elif not isinstance(cursor, int) or cursor < 0:
                return False
        return (
            checkpoint['scannerVersion'] == INTEGRITY_SCANNER_VERSION
            and checkpoint['reportVersion'] == INTEGRITY_REPORT_VERSION
            and checkpoint['storageEpoch'] == epoch
            and 0 <= checkpoint['sourceIndex'] <= len(partition_names)
            and checkpoint['cursor'] >= 0 and checkpoint['rescanCount'] >= 0
            and 1 <= checkpoint['nextBatchSize'] <= 1000
            and set(checkpoint['partitionRevisions']) == set(partition_names)
            and set(checkpoint['sourceCursors']) == set(partition_names)
            and set(checkpoint['evidence']) == set(partition_names)
            and set(checkpoint['validationEvidence']) == set(partition_names)
            and all(isinstance(rows, list) for rows in checkpoint['evidence'].values())
            and all(isinstance(rows, list) for rows in checkpoint['validationEvidence'].values())
            and checkpoint['phase'] in {'scan', 'validate'}
            and all(isinstance(value, str) for value in checkpoint['partitionRevisions'].values())
            and all(name in partition_names for name in checkpoint['rescanSet'])
        )

    @staticmethod
    def _integrity_checkpoint_progress(checkpoint):
        """Expose scan progress without sending accumulated media evidence to the client."""
        keys = ('scanId', 'scannerVersion', 'reportVersion', 'storageEpoch',
                'phase', 'sourceIndex', 'cursor', 'cutoffRevision',
                'partitionRevisions', 'damageCounts', 'rescanSet')
        return {key: checkpoint[key] for key in keys}

    def scan_saved_media_integrity_page(self, batch_size=100, cancelled=False):
        if cancelled:
            return self.scan_media_integrity_page([], batch_size, cancelled=True)
        self.initialize()
        with (self._lock, workflow_service.lock_workflow_files(self.workflows_dir),
              workflow_service.lock_file(self._safety_path + '.lock')):
            if self.cache_cleanup_blocker():
                raise StorageError('素材目录已变更或索引需要修复，文件已保留。')
            workflows = list(workflow_service.read_saved_workflows(self.workflows_dir))
            return self.scan_media_integrity_page(workflows, batch_size)

    def scan_media_integrity_page(self, workflows, batch_size=100, cancelled=False):
        """Advance a durable, epoch-fenced integrity scan without holding a long write transaction."""
        self.initialize()
        if cancelled:
            return {'complete': False, 'cancelled': True, 'safety': self.get_storage_safety_status()}
        lease_token = self._claim_integrity_scan()
        try:
            batch_size = max(1, min(1000, int(batch_size)))
        except (TypeError, ValueError):
            batch_size = 100
        checkpoint = None
        try:
            with open(self._integrity_checkpoint_path, encoding='utf-8') as source:
                checkpoint = json.load(source)
        except FileNotFoundError:
            pass
        except (OSError, json.JSONDecodeError):
            self._release_integrity_scan(lease_token)
            self._set_scan_failure('integrity_checkpoint_unreadable')
            raise StorageError('Media integrity checkpoint is unreadable')
        epoch = str(self._safety_status['storageEpoch'])
        partition_names = [
            'workflows', 'owners', 'ownerItems', 'references', 'assets', 'files',
            'transitions', 'sourceErrors',
        ]
        if checkpoint and not self._valid_integrity_checkpoint(checkpoint, epoch, partition_names):
            self._release_integrity_scan(lease_token)
            self._set_scan_failure('integrity_checkpoint_invalid')
            raise StorageError('Media integrity checkpoint is invalid')
        names = partition_names
        now = int(time.time() * 1000)
        if not checkpoint:
            checkpoint = {
                'scannerVersion': INTEGRITY_SCANNER_VERSION, 'reportVersion': INTEGRITY_REPORT_VERSION,
                'storageEpoch': epoch, 'scanId': str(uuid.uuid4()), 'sourceIndex': 0, 'cursor': 0,
                'partitionRevisions': {name: '' for name in names},
                'sourceCursors': {name: ({'pendingDirectories': [''], 'currentDirectory': '', 'afterName': ''}
                                         if name == 'files' else 0) for name in names},
                'evidence': {name: [] for name in names}, 'nextBatchSize': batch_size,
                'phase': 'scan', 'validationEvidence': {name: [] for name in names},
                'fileDirectoryRevisions': {}, 'validationFileDirectoryRevisions': {},
                'damageCounts': {}, 'damageItems': [],
                'rescanSet': [], 'rescanCount': 0, 'startedAt': now,
                'cutoffRevision': self._integrity_change_revision(),
            }
        self._safety_status.update({
            'state': 'scanning', 'reason': 'integrity_scan_in_progress', 'detectedAt': now,
            'recoveryConditions': ['complete_integrity_scan'],
        })
        self._write_safety_status(self._safety_status)
        page_started = time.monotonic()
        remaining = checkpoint['nextBatchSize']
        try:
            while remaining > 0 and checkpoint['sourceIndex'] < len(names):
                source = names[checkpoint['sourceIndex']]
                page, next_cursor, done, directory_revisions = self._integrity_source_page(
                    source, checkpoint['sourceCursors'][source], remaining, workflows)
                target = (checkpoint['evidence'] if checkpoint['phase'] == 'scan'
                          else checkpoint['validationEvidence'])
                target[source].extend(page)
                if source == 'files':
                    revision_target = (checkpoint['fileDirectoryRevisions'] if checkpoint['phase'] == 'scan'
                                       else checkpoint['validationFileDirectoryRevisions'])
                    for directory, signature in directory_revisions.items():
                        previous = revision_target.get(directory, signature)
                        revision_target[directory] = signature if previous == signature else None
                checkpoint['sourceCursors'][source] = next_cursor
                if source == 'files':
                    root = os.path.realpath(self.assets_dir)
                    for relative in page:
                        absolute = os.path.join(root, *relative.split('/'))
                        if not self._inspect_integrity_file_with_retry(absolute):
                            target['sourceErrors'].append({
                                'source': 'files', 'item': relative, 'stage': 'inspect'})
                if done:
                    checkpoint['partitionRevisions'][source] = self._integrity_partition_digest(
                        target[source])
                    checkpoint['sourceIndex'] += 1
                    checkpoint['cursor'] = 0
                else:
                    checkpoint['cursor'] += len(page)
                remaining -= len(page)
                if not done:
                    break
        except (OSError, sqlite3.DatabaseError, StorageError):
            self._release_integrity_scan(lease_token)
            self._set_scan_failure('integrity_source_unreadable')
            raise StorageError('Media integrity source is unreadable')
        checkpoint['nextBatchSize'] = self._next_integrity_batch_size(
            checkpoint['nextBatchSize'], time.monotonic() - page_started)
        if checkpoint['sourceIndex'] < len(names):
            self._write_integrity_checkpoint(lease_token, checkpoint)
            self._release_integrity_scan(lease_token)
            return {'complete': False, 'cancelled': False, 'nextBatchSize': checkpoint['nextBatchSize'],
                    'checkpoint': self._integrity_checkpoint_progress(checkpoint)}
        if checkpoint['phase'] == 'scan':
            checkpoint.update({
                'phase': 'validate', 'sourceIndex': 0, 'cursor': 0,
                'sourceCursors': {name: ({'pendingDirectories': [''], 'currentDirectory': '', 'afterName': ''}
                                         if name == 'files' else 0) for name in names},
                'validationEvidence': {name: [] for name in names},
                'validationFileDirectoryRevisions': {},
            })
            self._write_integrity_checkpoint(lease_token, checkpoint)
            self._release_integrity_scan(lease_token)
            return {'complete': False, 'cancelled': False, 'nextBatchSize': checkpoint['nextBatchSize'],
                    'checkpoint': self._integrity_checkpoint_progress(checkpoint)}
        partitions = checkpoint['evidence']
        validation_revisions = {
            name: self._integrity_partition_digest(checkpoint['validationEvidence'][name])
            for name in names
        }
        scan_revisions = {
            name: self._integrity_partition_digest(partitions[name]) for name in names
        }
        checkpoint['damageItems'] = self._classify_integrity_damage(partitions, workflows)
        counts = {}
        for item in checkpoint['damageItems']:
            counts[item['damageClass']] = counts.get(item['damageClass'], 0) + 1
        checkpoint['damageCounts'] = counts
        final_revisions = validation_revisions
        changed = [name for name in names if validation_revisions[name] != scan_revisions[name]]
        changed.extend(self._integrity_changed_partitions_after(checkpoint['cutoffRevision']))
        if (None in checkpoint['fileDirectoryRevisions'].values()
                or None in checkpoint['validationFileDirectoryRevisions'].values()):
            changed.append('files')
        changed = sorted(set(changed))
        if changed:
            checkpoint.update({'sourceIndex': 0, 'cursor': 0,
                               'partitionRevisions': {name: '' for name in names},
                               'sourceCursors': {name: ({'pendingDirectories': [''], 'currentDirectory': '', 'afterName': ''}
                                                        if name == 'files' else 0) for name in names},
                               'evidence': {name: [] for name in names},
                               'phase': 'scan', 'validationEvidence': {name: [] for name in names},
                               'fileDirectoryRevisions': {}, 'validationFileDirectoryRevisions': {},
                               'rescanSet': changed, 'rescanCount': checkpoint['rescanCount'] + 1,
                               'cutoffRevision': self._integrity_change_revision()})
            self._write_integrity_checkpoint(lease_token, checkpoint)
            self._release_integrity_scan(lease_token)
            return {'complete': False, 'cancelled': False,
                    'checkpoint': self._integrity_checkpoint_progress(checkpoint)}
        repairs_applied = self._repair_integrity_damage(
            workflows, partitions, checkpoint['damageItems'], checkpoint['scanId'])
        if repairs_applied:
            checkpoint.update({
                'sourceIndex': 0, 'cursor': 0,
                'partitionRevisions': {name: '' for name in names},
                'sourceCursors': {name: ({'pendingDirectories': [''], 'currentDirectory': '', 'afterName': ''}
                                         if name == 'files' else 0) for name in names},
                'evidence': {name: [] for name in names}, 'damageItems': [],
                'phase': 'scan', 'validationEvidence': {name: [] for name in names},
                'fileDirectoryRevisions': {}, 'validationFileDirectoryRevisions': {},
                'damageCounts': {}, 'rescanSet': ['owners', 'ownerItems', 'references'],
                'rescanCount': checkpoint['rescanCount'] + 1,
                'cutoffRevision': self._integrity_change_revision(),
            })
            self._write_integrity_checkpoint(lease_token, checkpoint)
            self._release_integrity_scan(lease_token)
            return {'complete': False, 'cancelled': False, 'repairsApplied': repairs_applied,
                    'checkpoint': self._integrity_checkpoint_progress(checkpoint)}
        if any(item['damageClass'] == 'unregistered_file' for item in checkpoint['damageItems']):
            cleanup = self.cleanup_orphan_files(detailed=True, validated_scan=True)
            if cleanup['deleted']:
                # The file evidence changed after deletion; publish only a fresh scan.
                checkpoint.update({
                    'sourceIndex': 0, 'cursor': 0,
                    'partitionRevisions': {name: '' for name in names},
                    'sourceCursors': {name: ({'pendingDirectories': [''], 'currentDirectory': '', 'afterName': ''}
                                             if name == 'files' else 0) for name in names},
                    'evidence': {name: [] for name in names}, 'damageItems': [],
                    'phase': 'scan', 'validationEvidence': {name: [] for name in names},
                    'fileDirectoryRevisions': {}, 'validationFileDirectoryRevisions': {},
                    'damageCounts': {}, 'rescanSet': ['files'],
                    'rescanCount': checkpoint['rescanCount'] + 1,
                    'cutoffRevision': self._integrity_change_revision(),
                })
                self._write_integrity_checkpoint(lease_token, checkpoint)
                self._release_integrity_scan(lease_token)
                return {'complete': False, 'cancelled': False,
                        'orphanFilesDeleted': cleanup['deleted'],
                        'orphanFilesFailed': cleanup['failed'],
                        'checkpoint': self._integrity_checkpoint_progress(checkpoint)}
        report = {
            'reportId': checkpoint['scanId'], 'reportVersion': INTEGRITY_REPORT_VERSION,
            'scannerVersion': INTEGRITY_SCANNER_VERSION, 'storageEpoch': epoch,
            'startedAt': checkpoint['startedAt'], 'completedAt': now,
            'cutoffRevision': checkpoint['cutoffRevision'],
            'partitionRevisions': final_revisions, 'damageCounts': counts,
            'damageItems': checkpoint['damageItems'], 'rescanSet': changed,
        }
        published_status = {
            'detectedAt': now, 'reportId': report['reportId'], 'reportPublishedAt': now,
        }
        if not self._publish_integrity_report(
                lease_token, checkpoint['cutoffRevision'], report, published_status,
                checkpoint['validationFileDirectoryRevisions']):
            checkpoint.update({'sourceIndex': 0, 'cursor': 0, 'partitionRevisions': final_revisions,
                               'sourceCursors': {name: ({'pendingDirectories': [''], 'currentDirectory': '', 'afterName': ''}
                                                        if name == 'files' else 0) for name in names},
                               'evidence': {name: [] for name in names},
                               'phase': 'scan', 'validationEvidence': {name: [] for name in names},
                               'fileDirectoryRevisions': {}, 'validationFileDirectoryRevisions': {},
                               'rescanSet': names, 'rescanCount': checkpoint['rescanCount'] + 1,
                               'cutoffRevision': self._integrity_change_revision()})
            self._write_integrity_checkpoint(lease_token, checkpoint)
            self._release_integrity_scan(lease_token)
            return {'complete': False, 'cancelled': False,
                    'checkpoint': self._integrity_checkpoint_progress(checkpoint)}
        try:
            os.remove(self._integrity_checkpoint_path)
        except FileNotFoundError:
            pass
        self._release_integrity_scan(lease_token)
        return {'complete': True, 'cancelled': False, 'report': report}

    @staticmethod
    def _integrity_partition_digest(rows):
        return hashlib.sha256(json.dumps(
            rows, sort_keys=True, separators=(',', ':')).encode()).hexdigest()

    @staticmethod
    def _next_integrity_batch_size(current_size, elapsed_seconds):
        if elapsed_seconds > 0.05:
            return max(1, int(current_size) // 2)
        if elapsed_seconds < 0.01:
            return min(1000, max(int(current_size) + 1, int(current_size) * 2))
        return max(1, min(1000, int(current_size)))

    def _integrity_change_revision(self):
        with self._connect() as db:
            return int(db.execute('SELECT COALESCE(MAX(revision), 0) FROM media_integrity_changes').fetchone()[0])

    def _integrity_changed_partitions_after(self, revision):
        with self._connect() as db:
            return [row[0] for row in db.execute('''SELECT DISTINCT partition_name
                FROM media_integrity_changes WHERE revision>?''', (int(revision),))]

    def _verified_quarantine_item(self, db, row):
        key = row['asset_key']
        quarantine = db.execute('SELECT * FROM media_asset_quarantine WHERE asset_key=?', (key,)).fetchone()
        if not quarantine or quarantine['state'] not in ('quarantined', 'releasing') or self._asset_has_consumers(db, key):
            return False
        try:
            raw = db.execute('SELECT value FROM meta WHERE key=?', (f'media_quarantine:{key}',)).fetchone()
            record = json.loads(raw[0]) if raw and raw[0] else {}
            digest = hashlib.sha256(key.encode()).hexdigest()
            path = os.path.join(self._media_quarantine_dir, digest)
            if (record.get('version') != 1 or record.get('sha256') != row['sha256']
                    or record.get('storageEpoch') != self._safety_status['storageEpoch']
                    or os.path.realpath(path) != os.path.join(os.path.realpath(self._media_quarantine_dir), digest)
                    or os.path.abspath(record.get('quarantinePath', '')) != os.path.abspath(path)):
                return False
            if os.path.isfile(path):
                return self._sha256_file(path) == row['sha256']
            raw_audit = db.execute('SELECT value FROM meta WHERE key=?', (f'media_gc_release:{digest}',)).fetchone()
            audit = json.loads(raw_audit[0]) if raw_audit else {}
            return (quarantine['state'] == 'releasing' and audit.get('version') == 1
                    and audit.get('phase') == 'releasing' and audit.get('identity') == digest[:16]
                    and audit.get('storageEpoch') == record['storageEpoch'])
        except (OSError, ValueError, TypeError, KeyError):
            return False

    def _integrity_report_verification(self, db, damage_items):
        pending = int(db.execute('''SELECT COUNT(*) FROM media_asset_transitions
            WHERE status NOT IN ('completed', 'superseded')''').fetchone()[0])
        invalid_quarantine = int(db.execute('''SELECT COUNT(*) FROM media_asset_quarantine AS quarantine
            LEFT JOIN assets ON assets.asset_key=quarantine.asset_key
            WHERE assets.asset_key IS NULL OR quarantine.state NOT IN ('pending', 'quarantined', 'restoring', 'releasing')''').fetchone()[0])
        invalid_quarantine += sum(not self._verified_quarantine_item(db, row) for row in db.execute(
            'SELECT assets.* FROM assets JOIN media_asset_quarantine USING(asset_key)'))
        quarantined = int(db.execute('SELECT COUNT(*) FROM media_asset_quarantine').fetchone()[0])
        candidate_count = int(db.execute('''SELECT COUNT(*) FROM assets
            WHERE NOT EXISTS(SELECT 1 FROM media_asset_refs WHERE media_asset_refs.asset_key=assets.asset_key)
              AND NOT EXISTS(SELECT 1 FROM media_asset_owner_items WHERE media_asset_owner_items.asset_key=assets.asset_key)
              AND NOT EXISTS(SELECT 1 FROM media_asset_quarantine WHERE media_asset_quarantine.asset_key=assets.asset_key)''').fetchone()[0])
        return {
            'pendingTransitionCount': pending,
            'highRiskDamageCount': len(damage_items),
            'quarantineValid': invalid_quarantine == 0,
            'quarantineItemCount': quarantined,
            'collectionCandidateCount': candidate_count,
        }

    def _repair_integrity_damage(self, workflows, partitions, damage_items, scan_id):
        """Add only formal protection proven by a durable workflow; never release or fetch media."""
        missing_identities = {item['identity'] for item in damage_items
                              if item['damageClass'] == 'missing_owner'}
        if not missing_identities:
            return 0
        assets = {row['asset_key']: row for row in partitions['assets']}
        files = set(partitions['files'])
        unreadable_files = {error['item'] for error in partitions['sourceErrors'] if error['source'] == 'files'}
        expected = partitions['workflows']
        repaired = 0
        epoch = str(self._safety_status['storageEpoch'])
        repair_groups = {}
        for item in expected:
            identity = (item['workflowId'], item['ownerType'], item['ownerId'])
            digest = hashlib.sha256(str(identity).encode()).hexdigest()[:16]
            valid_files = all(
                key in assets and assets[key]['relative_path'] in files
                and assets[key]['relative_path'] not in unreadable_files for key in item['assetKeys'])
            if digest in missing_identities and item['revision'] and valid_files:
                repair_groups.setdefault((item['workflowId'], item['revision']), []).append(item)
        now = int(time.time() * 1000)
        for (workflow_id, revision), repairs in repair_groups.items():
            bound_repairs = []
            with self._connect() as db:
                db.execute('BEGIN IMMEDIATE')
                current = db.execute('SELECT document_revision, storage_epoch FROM media_workflow_revisions WHERE workflow_id=?',
                                     (workflow_id,)).fetchone()
                if current and (current['document_revision'] > revision or current['storage_epoch'] != epoch):
                    continue
                if db.execute('SELECT 1 FROM meta WHERE key=?', (f'media_workflow_tombstone:{workflow_id}',)).fetchone():
                    continue
                for item in repairs:
                    if current and current['document_revision'] == revision:
                        bound = db.execute('''SELECT target_digest FROM media_workflow_owner_lists
                            WHERE workflow_id=? AND document_revision=? AND owner_type=? AND owner_id=?''',
                            (workflow_id, revision, item['ownerType'], item['ownerId'])).fetchone()
                        if not bound or bound[0] != self._reference_list_digest(item['assetKeys']):
                            continue
                    existing_owner = db.execute('''SELECT generation, document_revision, tombstoned
                        FROM media_asset_owners WHERE workflow_id=? AND owner_type=? AND owner_id=?''',
                        (workflow_id, item['ownerType'], item['ownerId'])).fetchone()
                    if existing_owner:
                        continue
                    if current and current['document_revision'] == revision:
                        bound_repairs.append(item)
                        continue
                    db.execute('''INSERT INTO media_asset_owners(
                        workflow_id, owner_type, owner_id, generation, document_revision, tombstoned, updated_at)
                        VALUES(?, ?, ?, 1, ?, 0, ?)''',
                        (workflow_id, item['ownerType'], item['ownerId'], revision, now))
                    db.executemany('''INSERT INTO media_asset_owner_items(
                        workflow_id, owner_type, owner_id, position, asset_key) VALUES(?, ?, ?, ?, ?)''', [
                        (workflow_id, item['ownerType'], item['ownerId'], position, key)
                        for position, key in enumerate(item['assetKeys'])])
                    reference_owner_id = self._formal_reference_owner_id(
                        workflow_id, item['ownerType'], item['ownerId'])
                    db.executemany('''INSERT OR IGNORE INTO media_asset_refs(
                        owner_type, owner_id, asset_key, created_at) VALUES(?, ?, ?, ?)''', [
                        (item['ownerType'], reference_owner_id, key, now) for key in item['assetKeys']])
                    repaired += 1
            for item in bound_repairs:
                kind, node_id = item['ownerType'], item['ownerId']
                operation = f'workflow-save:{revision}'
                result = self.replace_media_owner_references(
                    workflow_id=workflow_id, owner_type=kind, owner_id=node_id, operation_id=operation,
                    idempotency_key=f'{workflow_id}:{operation}:{kind}:{node_id}', expected_generation=0,
                    document_revision=revision, storage_epoch=epoch, asset_keys=item['assetKeys'])
                repaired += result['status'] == 'committed'
        return repaired

    def _classify_integrity_damage(self, partitions, workflows):
        damages = []
        assets = {row['asset_key']: row for row in partitions['assets']}
        files = set(partitions['files'])
        file_paths = {self._filesystem_relative_key(path) for path in files}
        expected_files = {self._filesystem_relative_key(row['relative_path'])
                          for row in partitions['assets']}
        workflow_ids = {str(item.get('workflowId') or '') for item in workflows or [] if isinstance(item, dict)}
        session_references = self._session_agent_references(self.get_document('session')['value'])
        session_owners = {item['sessionOwnerId'] for item in session_references}
        workflow_ids.update(item['workflowId'] for item in session_references)
        item_groups = {}
        for item in partitions['ownerItems']:
            identity = (item['workflow_id'], item['owner_type'], item['owner_id'])
            item_groups.setdefault(identity, []).append(item['asset_key'])
        def add(kind, identity, **details):
            damages.append({'damageClass': kind, 'identity': hashlib.sha256(str(identity).encode()).hexdigest()[:16], **details})
        for expected in partitions['workflows']:
            identity = (expected['workflowId'], expected['ownerType'], expected['ownerId'])
            actual = item_groups.get(identity)
            if actual is None:
                add('missing_owner', identity)
            elif actual != expected['assetKeys']:
                add('partial_reference_list', identity, expectedCount=len(expected['assetKeys']), actualCount=len(actual))
        with self._connect() as db:
            for row in partitions['assets']:
                if (self._filesystem_relative_key(row['relative_path']) not in file_paths
                        and not self._verified_quarantine_item(db, row)):
                    add('missing_file', row['asset_key'])
        referenced_keys = {row['asset_key'] for row in partitions['references']} | {
            row['asset_key'] for row in partitions['ownerItems']
        }
        for key in sorted(referenced_keys - set(assets)):
            add('missing_metadata', key)
        for path in sorted(files):
            if self._filesystem_relative_key(path) not in expected_files:
                add('unregistered_file', path)
        for owner in partitions['owners']:
            if owner['workflow_id'] not in workflow_ids and not owner['tombstoned']:
                add('unassociated_owner', (owner['workflow_id'], owner['owner_type'], owner['owner_id']))
        for ref in partitions['references']:
            if ref['owner_type'] == 'prompt-agent-result' and str(ref['owner_id']).startswith('session:'):
                if ref['owner_id'] not in session_owners:
                    add('unassociated_owner', (ref['owner_type'], ref['owner_id']))
                continue
            if ref['owner_type'] not in {'workflow-node', 'workflow-import', 'prompt-agent-result', 'workflow-undo', 'workflow-operation', 'workflow-snapshot'}:
                continue
            if ref['owner_type'] != 'workflow-operation' and str(ref['owner_id']).startswith('owner:'):
                continue
            try:
                identity = json.loads(ref['owner_id'])
                ref_workflow = identity[0]
            except (TypeError, ValueError, json.JSONDecodeError, IndexError):
                ref_workflow = str(ref['owner_id']).split(':', 1)[0]
            if ref_workflow and ref_workflow not in workflow_ids:
                add('unassociated_owner', (ref['owner_type'], ref['owner_id']))
        for transition in partitions['transitions']:
            add('interrupted_transition', transition['idempotency_key'], stage=transition['status'])
        for error in partitions['sourceErrors']:
            add('source_item_failure', (error['source'], error['item']), stage=error['stage'])
        unique = {(item['damageClass'], item['identity'], item.get('stage')): item for item in damages}
        return sorted(unique.values(), key=lambda item: (item['damageClass'], item['identity']))

    def _physical_reclamation_allowed(self):
        return bool(self._safety_status and self._safety_status.get('state') == 'healthy')

    @contextmanager
    def _connect(self):
        connection = sqlite3.connect(self.database_path, timeout=15)
        try:
            connection.create_function('cainflow_writer_schema_version', 0,
                                       lambda: self._supported_schema_version)
            connection.row_factory = sqlite3.Row
            connection.execute('PRAGMA journal_mode=WAL')
            connection.execute('PRAGMA foreign_keys=ON')
            connection.execute('PRAGMA synchronous=NORMAL')
            yield connection
            connection.commit()
        except Exception:
            connection.rollback()
            raise
        finally:
            connection.close()

    def _create_schema(self):
        with self._connect() as db:
            db.executescript('''
                CREATE TABLE IF NOT EXISTS meta (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS documents (
                    name TEXT PRIMARY KEY,
                    value_json TEXT NOT NULL,
                    updated_at INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS assets (
                    asset_key TEXT PRIMARY KEY,
                    sha256 TEXT NOT NULL,
                    kind TEXT NOT NULL,
                    mime_type TEXT NOT NULL,
                    size_bytes INTEGER NOT NULL,
                    relative_path TEXT NOT NULL,
                    created_at INTEGER NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_assets_sha256 ON assets(sha256);
                CREATE TABLE IF NOT EXISTS history (
                    id INTEGER PRIMARY KEY,
                    timestamp INTEGER NOT NULL,
                    media_type TEXT NOT NULL,
                    asset_key TEXT NOT NULL,
                    thumb_asset_key TEXT,
                    metadata_json TEXT NOT NULL,
                    FOREIGN KEY(asset_key) REFERENCES assets(asset_key) ON DELETE CASCADE,
                    FOREIGN KEY(thumb_asset_key) REFERENCES assets(asset_key) ON DELETE SET NULL
                );
                CREATE INDEX IF NOT EXISTS idx_history_timestamp ON history(timestamp DESC);
                CREATE TABLE IF NOT EXISTS media_asset_refs (
                    owner_type TEXT NOT NULL,
                    owner_id TEXT NOT NULL,
                    asset_key TEXT NOT NULL,
                    created_at INTEGER NOT NULL,
                    PRIMARY KEY(owner_type, owner_id, asset_key),
                    FOREIGN KEY(asset_key) REFERENCES assets(asset_key) ON DELETE CASCADE
                );
                CREATE INDEX IF NOT EXISTS idx_media_asset_refs_asset ON media_asset_refs(asset_key);
                CREATE TABLE IF NOT EXISTS asset_kit (
                    id TEXT PRIMARY KEY,
                    identity TEXT NOT NULL UNIQUE,
                    record TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS workflow_snapshots (
                    workflow_id TEXT NOT NULL,
                    id TEXT NOT NULL,
                    created_at INTEGER NOT NULL,
                    kind TEXT NOT NULL,
                    content_hash TEXT NOT NULL,
                    record TEXT NOT NULL,
                    PRIMARY KEY(workflow_id, id)
                );
                CREATE TABLE IF NOT EXISTS media_asset_owners (
                    workflow_id TEXT NOT NULL,
                    owner_type TEXT NOT NULL,
                    owner_id TEXT NOT NULL,
                    generation INTEGER NOT NULL,
                    document_revision INTEGER NOT NULL,
                    tombstoned INTEGER NOT NULL DEFAULT 0,
                    updated_at INTEGER NOT NULL,
                    PRIMARY KEY(workflow_id, owner_type, owner_id)
                );
                CREATE TABLE IF NOT EXISTS media_asset_owner_items (
                    workflow_id TEXT NOT NULL,
                    owner_type TEXT NOT NULL,
                    owner_id TEXT NOT NULL,
                    position INTEGER NOT NULL,
                    asset_key TEXT NOT NULL,
                    PRIMARY KEY(workflow_id, owner_type, owner_id, position),
                    FOREIGN KEY(workflow_id, owner_type, owner_id)
                        REFERENCES media_asset_owners(workflow_id, owner_type, owner_id) ON DELETE CASCADE,
                    FOREIGN KEY(asset_key) REFERENCES assets(asset_key) ON DELETE RESTRICT
                );
                CREATE INDEX IF NOT EXISTS idx_media_asset_owner_items_asset
                    ON media_asset_owner_items(asset_key);
                CREATE TABLE IF NOT EXISTS media_asset_transitions (
                    idempotency_key TEXT PRIMARY KEY,
                    workflow_id TEXT NOT NULL,
                    owner_type TEXT NOT NULL,
                    owner_id TEXT NOT NULL,
                    operation_id TEXT NOT NULL,
                    intent TEXT NOT NULL DEFAULT 'save',
                    target_digest TEXT NOT NULL,
                    expected_generation INTEGER NOT NULL,
                    document_revision INTEGER NOT NULL,
                    storage_epoch TEXT NOT NULL,
                    status TEXT NOT NULL,
                    result_generation INTEGER,
                    created_at INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS media_workflow_revisions (
                    workflow_id TEXT PRIMARY KEY,
                    document_revision INTEGER NOT NULL,
                    storage_epoch TEXT NOT NULL,
                    updated_at INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS media_operation_owner_items (
                    owner_id TEXT NOT NULL,
                    position INTEGER NOT NULL,
                    asset_key TEXT NOT NULL,
                    storage_epoch TEXT NOT NULL,
                    PRIMARY KEY(owner_id, position),
                    FOREIGN KEY(asset_key) REFERENCES assets(asset_key) ON DELETE RESTRICT
                );
                CREATE TABLE IF NOT EXISTS media_cancelled_operation_owners (
                    owner_id TEXT PRIMARY KEY,
                    cancelled_at INTEGER NOT NULL
                );
                CREATE TRIGGER IF NOT EXISTS reject_cancelled_operation_owner_reference
                BEFORE INSERT ON media_asset_refs
                WHEN NEW.owner_type='workflow-operation' AND EXISTS(
                    SELECT 1 FROM media_cancelled_operation_owners WHERE owner_id=NEW.owner_id
                )
                BEGIN
                    SELECT RAISE(ABORT, 'Media operation was cancelled');
                END;
                CREATE TABLE IF NOT EXISTS media_workflow_owner_lists (
                    workflow_id TEXT NOT NULL,
                    document_revision INTEGER NOT NULL,
                    owner_type TEXT NOT NULL,
                    owner_id TEXT NOT NULL,
                    target_digest TEXT NOT NULL,
                    PRIMARY KEY(workflow_id, document_revision, owner_type, owner_id),
                    FOREIGN KEY(workflow_id) REFERENCES media_workflow_revisions(workflow_id) ON DELETE CASCADE
                );
                CREATE TABLE IF NOT EXISTS media_integrity_changes (
                    revision INTEGER PRIMARY KEY AUTOINCREMENT,
                    partition_name TEXT NOT NULL,
                    changed_at INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS cache_stats_revision (
                    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
                    revision INTEGER NOT NULL DEFAULT 0
                );
                INSERT OR IGNORE INTO cache_stats_revision(singleton, revision) VALUES(1, 0);
                CREATE TRIGGER IF NOT EXISTS cache_stats_documents_insert AFTER INSERT ON documents
                BEGIN UPDATE cache_stats_revision SET revision=revision+1 WHERE singleton=1; END;
                CREATE TRIGGER IF NOT EXISTS cache_stats_documents_update AFTER UPDATE ON documents
                BEGIN UPDATE cache_stats_revision SET revision=revision+1 WHERE singleton=1; END;
                CREATE TRIGGER IF NOT EXISTS cache_stats_documents_delete AFTER DELETE ON documents
                BEGIN UPDATE cache_stats_revision SET revision=revision+1 WHERE singleton=1; END;
                CREATE TRIGGER IF NOT EXISTS cache_stats_history_insert AFTER INSERT ON history
                BEGIN UPDATE cache_stats_revision SET revision=revision+1 WHERE singleton=1; END;
                CREATE TRIGGER IF NOT EXISTS cache_stats_history_update AFTER UPDATE ON history
                BEGIN UPDATE cache_stats_revision SET revision=revision+1 WHERE singleton=1; END;
                CREATE TRIGGER IF NOT EXISTS cache_stats_history_delete AFTER DELETE ON history
                BEGIN UPDATE cache_stats_revision SET revision=revision+1 WHERE singleton=1; END;
                CREATE TABLE IF NOT EXISTS media_integrity_coordinator (
                    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
                    coordinator_id TEXT NOT NULL,
                    lease_token TEXT NOT NULL,
                    lease_expires_at INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS media_asset_quarantine (
                    asset_key TEXT PRIMARY KEY,
                    state TEXT NOT NULL,
                    quarantined_at INTEGER NOT NULL,
                    FOREIGN KEY(asset_key) REFERENCES assets(asset_key) ON DELETE RESTRICT
                );
                CREATE TABLE IF NOT EXISTS media_gc_candidate_provenance (
                    asset_key TEXT NOT NULL,
                    workflow_id TEXT NOT NULL,
                    observed_at INTEGER NOT NULL,
                    PRIMARY KEY(asset_key, workflow_id),
                    FOREIGN KEY(asset_key) REFERENCES assets(asset_key) ON DELETE CASCADE
                );
                CREATE TRIGGER IF NOT EXISTS media_integrity_assets_insert AFTER INSERT ON assets
                BEGIN INSERT INTO media_integrity_changes(partition_name, changed_at) VALUES('assets', unixepoch()*1000); END;
                CREATE TRIGGER IF NOT EXISTS media_integrity_assets_update AFTER UPDATE ON assets
                BEGIN INSERT INTO media_integrity_changes(partition_name, changed_at) VALUES('assets', unixepoch()*1000); END;
                CREATE TRIGGER IF NOT EXISTS media_integrity_assets_delete AFTER DELETE ON assets
                BEGIN INSERT INTO media_integrity_changes(partition_name, changed_at) VALUES('assets', unixepoch()*1000); END;
                CREATE TRIGGER IF NOT EXISTS media_integrity_refs_insert AFTER INSERT ON media_asset_refs
                BEGIN INSERT INTO media_integrity_changes(partition_name, changed_at) VALUES('references', unixepoch()*1000); END;
                CREATE TRIGGER IF NOT EXISTS media_integrity_refs_delete AFTER DELETE ON media_asset_refs
                BEGIN INSERT INTO media_integrity_changes(partition_name, changed_at) VALUES('references', unixepoch()*1000); END;
                CREATE TRIGGER IF NOT EXISTS media_integrity_refs_update AFTER UPDATE ON media_asset_refs
                BEGIN INSERT INTO media_integrity_changes(partition_name, changed_at) VALUES('references', unixepoch()*1000); END;
                CREATE TRIGGER IF NOT EXISTS media_integrity_owners_insert AFTER INSERT ON media_asset_owners
                BEGIN INSERT INTO media_integrity_changes(partition_name, changed_at) VALUES('owners', unixepoch()*1000); END;
                CREATE TRIGGER IF NOT EXISTS media_integrity_owners_update AFTER UPDATE ON media_asset_owners
                BEGIN INSERT INTO media_integrity_changes(partition_name, changed_at) VALUES('owners', unixepoch()*1000); END;
                CREATE TRIGGER IF NOT EXISTS media_integrity_owners_delete AFTER DELETE ON media_asset_owners
                BEGIN INSERT INTO media_integrity_changes(partition_name, changed_at) VALUES('owners', unixepoch()*1000); END;
                CREATE TRIGGER IF NOT EXISTS media_integrity_owner_items_insert AFTER INSERT ON media_asset_owner_items
                BEGIN INSERT INTO media_integrity_changes(partition_name, changed_at) VALUES('ownerItems', unixepoch()*1000); END;
                CREATE TRIGGER IF NOT EXISTS media_integrity_owner_items_delete AFTER DELETE ON media_asset_owner_items
                BEGIN INSERT INTO media_integrity_changes(partition_name, changed_at) VALUES('ownerItems', unixepoch()*1000); END;
                CREATE TRIGGER IF NOT EXISTS media_integrity_transitions_insert AFTER INSERT ON media_asset_transitions
                BEGIN INSERT INTO media_integrity_changes(partition_name, changed_at) VALUES('transitions', unixepoch()*1000); END;
                CREATE TRIGGER IF NOT EXISTS media_integrity_transitions_update AFTER UPDATE ON media_asset_transitions
                BEGIN INSERT INTO media_integrity_changes(partition_name, changed_at) VALUES('transitions', unixepoch()*1000); END;
                CREATE TRIGGER IF NOT EXISTS media_integrity_transitions_delete AFTER DELETE ON media_asset_transitions
                BEGIN INSERT INTO media_integrity_changes(partition_name, changed_at) VALUES('transitions', unixepoch()*1000); END;
                CREATE TRIGGER IF NOT EXISTS require_current_writer_documents_insert BEFORE INSERT ON documents
                WHEN cainflow_writer_schema_version() < 10 BEGIN SELECT RAISE(ABORT, 'CainFlow writer upgrade required'); END;
                CREATE TRIGGER IF NOT EXISTS require_current_writer_documents_update BEFORE UPDATE ON documents
                WHEN cainflow_writer_schema_version() < 10 BEGIN SELECT RAISE(ABORT, 'CainFlow writer upgrade required'); END;
                CREATE TRIGGER IF NOT EXISTS require_current_writer_assets_insert BEFORE INSERT ON assets
                WHEN cainflow_writer_schema_version() < 10 BEGIN SELECT RAISE(ABORT, 'CainFlow writer upgrade required'); END;
                CREATE TRIGGER IF NOT EXISTS require_current_writer_assets_update BEFORE UPDATE ON assets
                WHEN cainflow_writer_schema_version() < 10 BEGIN SELECT RAISE(ABORT, 'CainFlow writer upgrade required'); END;
                CREATE TRIGGER IF NOT EXISTS require_current_writer_refs_insert BEFORE INSERT ON media_asset_refs
                WHEN cainflow_writer_schema_version() < 10 BEGIN SELECT RAISE(ABORT, 'CainFlow writer upgrade required'); END;
                CREATE TRIGGER IF NOT EXISTS require_current_writer_owners_insert BEFORE INSERT ON media_asset_owners
                WHEN cainflow_writer_schema_version() < 10 BEGIN SELECT RAISE(ABORT, 'CainFlow writer upgrade required'); END;
                CREATE TRIGGER IF NOT EXISTS require_current_writer_owner_items_insert BEFORE INSERT ON media_asset_owner_items
                WHEN cainflow_writer_schema_version() < 10 BEGIN SELECT RAISE(ABORT, 'CainFlow writer upgrade required'); END;
                CREATE TRIGGER IF NOT EXISTS require_current_writer_documents_delete BEFORE DELETE ON documents
                WHEN cainflow_writer_schema_version() < 10 BEGIN SELECT RAISE(ABORT, 'CainFlow writer upgrade required'); END;
                CREATE TRIGGER IF NOT EXISTS require_current_writer_assets_delete BEFORE DELETE ON assets
                WHEN cainflow_writer_schema_version() < 10 BEGIN SELECT RAISE(ABORT, 'CainFlow writer upgrade required'); END;
                CREATE TRIGGER IF NOT EXISTS require_current_writer_refs_update BEFORE UPDATE ON media_asset_refs
                WHEN cainflow_writer_schema_version() < 10 BEGIN SELECT RAISE(ABORT, 'CainFlow writer upgrade required'); END;
                CREATE TRIGGER IF NOT EXISTS require_current_writer_refs_delete BEFORE DELETE ON media_asset_refs
                WHEN cainflow_writer_schema_version() < 10 BEGIN SELECT RAISE(ABORT, 'CainFlow writer upgrade required'); END;
                CREATE TRIGGER IF NOT EXISTS require_current_writer_owners_update BEFORE UPDATE ON media_asset_owners
                WHEN cainflow_writer_schema_version() < 10 BEGIN SELECT RAISE(ABORT, 'CainFlow writer upgrade required'); END;
                CREATE TRIGGER IF NOT EXISTS require_current_writer_owners_delete BEFORE DELETE ON media_asset_owners
                WHEN cainflow_writer_schema_version() < 10 BEGIN SELECT RAISE(ABORT, 'CainFlow writer upgrade required'); END;
                CREATE TRIGGER IF NOT EXISTS require_current_writer_owner_items_update BEFORE UPDATE ON media_asset_owner_items
                WHEN cainflow_writer_schema_version() < 10 BEGIN SELECT RAISE(ABORT, 'CainFlow writer upgrade required'); END;
                CREATE TRIGGER IF NOT EXISTS require_current_writer_owner_items_delete BEFORE DELETE ON media_asset_owner_items
                WHEN cainflow_writer_schema_version() < 10 BEGIN SELECT RAISE(ABORT, 'CainFlow writer upgrade required'); END;
            ''')
            transition_columns = {
                row[1] for row in db.execute('PRAGMA table_info(media_asset_transitions)')
            }
            if 'intent' not in transition_columns:
                db.execute("ALTER TABLE media_asset_transitions ADD COLUMN intent TEXT NOT NULL DEFAULT 'save'")
            operation_columns = {row[1] for row in db.execute('PRAGMA table_info(media_operation_owner_items)')}
            if 'storage_epoch' not in operation_columns:
                db.execute("ALTER TABLE media_operation_owner_items ADD COLUMN storage_epoch TEXT NOT NULL DEFAULT ''")
            # Existing history rows predate the reference index.  Backfill them
            # idempotently so an upgrade never makes retained history collectible.
            now = int(time.time() * 1000)
            db.execute('''
                INSERT OR IGNORE INTO media_asset_refs(owner_type, owner_id, asset_key, created_at)
                SELECT 'history', CAST(id AS TEXT), asset_key, ? FROM history
            ''', (now,))
            db.execute('''
                INSERT OR IGNORE INTO media_asset_refs(owner_type, owner_id, asset_key, created_at)
                SELECT 'history-thumbnail', CAST(id AS TEXT), thumb_asset_key, ? FROM history
                WHERE thumb_asset_key IS NOT NULL
            ''', (now,))
            db.execute(
                'INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
                ('schema_version', str(SCHEMA_VERSION)),
            )
            db.execute(
                'INSERT OR IGNORE INTO meta(key, value) VALUES(?, ?)',
                ('storage_instance_id', str(uuid.uuid4())),
            )

    def _replace_corrupt_database(self):
        repair = ('repair_required', 'database_unreadable')
        self._initialize_safety_status(repair)
        self._quarantine_corrupt_database()
        self._create_schema()
        # Bind the latch to the replacement database too, so restarting still preserves unknown originals.
        self._initialize_safety_status(repair)

    def _quarantine_corrupt_database(self):
        if not os.path.exists(self.database_path):
            return
        stamp = datetime.now().strftime('%Y%m%d-%H%M%S')
        destination = f'{self.database_path}.corrupt-{stamp}'
        os.replace(self.database_path, destination)
        for suffix in ('-wal', '-shm'):
            source = self.database_path + suffix
            if os.path.exists(source):
                os.replace(source, destination + suffix)

    def _ensure_document_name(self, name):
        if name not in DOCUMENT_NAMES:
            raise StorageError('Unknown storage document')

    def get_document(self, name, default=None):
        self.initialize()
        self._ensure_document_name(name)
        with self._connect() as db:
            row = db.execute('SELECT value_json, updated_at FROM documents WHERE name=?', (name,)).fetchone()
        if not row:
            return {'value': default, 'updatedAt': 0}
        return {'value': json.loads(row['value_json']), 'updatedAt': row['updated_at']}

    def record_model_deliveries(self, configuration, receipts):
        from backend.services.model_delivery import merge_model_deliveries
        self.initialize()
        self.assert_storage_writable()
        with self._lock, self._connect() as db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute("SELECT value_json, updated_at FROM documents WHERE name='session'").fetchone()
            if row:
                session = json.loads(row[0])
                if merge_model_deliveries(configuration, session, receipts):
                    db.execute("UPDATE documents SET value_json=?, updated_at=? WHERE name='session'",
                               (json.dumps(session, ensure_ascii=False, separators=(',', ':')),
                                max(row[1] + 1, int(time.time() * 1000))))

    def put_document(self, name, value, *, expected_updated_at=None):
        self.initialize()
        self.assert_storage_writable()
        self._ensure_document_name(name)
        if expected_updated_at is not None and (
            name != 'prompt_library' or type(expected_updated_at) is not int or expected_updated_at < 0
        ):
            raise StorageError('Invalid prompt library revision')
        serialized = json.dumps(value, ensure_ascii=False, separators=(',', ':'))
        updated_at = int(time.time() * 1000)
        with self._lock, self._connect() as db:
            db.execute('BEGIN IMMEDIATE')
            if name == 'prompt_library':
                previous = db.execute('SELECT updated_at FROM documents WHERE name=?', (name,)).fetchone()
                previous_revision = previous['updated_at'] if previous else 0
                if expected_updated_at is not None and previous_revision != expected_updated_at:
                    raise StorageDocumentConflict('The prompt library changed before it could be saved')
                updated_at = max(updated_at, previous_revision + 1)
            if name == 'session':
                from backend.services.model_delivery import merge_model_deliveries
                row = db.execute('SELECT value_json, updated_at FROM documents WHERE name=?', (name,)).fetchone()
                previous = json.loads(row[0]) if row else {}
                updated_at = max(updated_at, row[1] + 1) if row else updated_at
                migration = value.get('modelMigration') if isinstance(value, dict) else None
                providers = value.get('providers') if isinstance(value, dict) else None
                if (isinstance(migration, dict) and migration.get('removed') or
                    isinstance(providers, list) and any(isinstance(p, dict) and isinstance(p.get('modelAccess'), dict)
                                                        and p['modelAccess'].get('revision') for p in providers)):
                    from backend.services.model_credentials import apply_session_grants
                    grants = os.path.join(os.path.dirname(self.database_path), 'model-grants.sqlite3')
                    if os.path.isfile(grants):
                        apply_session_grants(db, grants, previous, value)
                restored = json.loads(serialized)
                if 'cf-local-ref-' in serialized:
                    from backend.services.legacy_model_access import restore_session
                    try:
                        restore_session(restored, previous)
                    except ValueError as error:
                        raise StorageError('供应商凭据已变化，请重新加载或重新授权') from error
                if merge_model_deliveries(previous, restored) or 'cf-local-ref-' in serialized:
                    serialized = json.dumps(restored, ensure_ascii=False, separators=(',', ':'))
                desired = set()
                for reference in self._session_agent_references(value):
                    if db.execute('SELECT 1 FROM meta WHERE key=?',
                                  (f"media_workflow_tombstone:{reference['workflowId']}",)).fetchone():
                        raise StorageError('Deleted workflow cannot receive Agent results')
                    for key in reference['assetKeys']:
                        # Keep missing identities visible in the document. Existing
                        # media gains protection in the same transaction as the session.
                        desired.add((reference['sessionOwnerId'], key))
                        if not db.execute('SELECT 1 FROM assets WHERE asset_key=?', (key,)).fetchone():
                            continue
                        self._restore_before_reference(db, key)
                        db.execute('''INSERT OR IGNORE INTO media_asset_refs(owner_type, owner_id, asset_key, created_at)
                            VALUES('prompt-agent-result', ?, ?, ?)''',
                                   (reference['sessionOwnerId'], key, updated_at))
                for row in db.execute("SELECT owner_id, asset_key FROM media_asset_refs WHERE owner_type='prompt-agent-result' AND owner_id LIKE 'session:%'").fetchall():
                    if (row['owner_id'], row['asset_key']) not in desired:
                        db.execute("DELETE FROM media_asset_refs WHERE owner_type='prompt-agent-result' AND owner_id=? AND asset_key=?",
                                   (row['owner_id'], row['asset_key']))
            db.execute('''
                INSERT INTO documents(name, value_json, updated_at) VALUES(?, ?, ?)
                ON CONFLICT(name) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at
            ''', (name, serialized, updated_at))
        return updated_at

    def get_meta(self, key, default=''):
        self.initialize()
        with self._connect() as db:
            row = db.execute('SELECT value FROM meta WHERE key=?', (key,)).fetchone()
        return row['value'] if row else default

    def set_meta(self, key, value):
        self.initialize()
        self.assert_storage_writable()
        with self._lock, self._connect() as db:
            db.execute(
                'INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
                (key, str(value)),
            )

    def has_user_data(self):
        self.initialize()
        with self._connect() as db:
            document_count = db.execute('SELECT COUNT(*) FROM documents').fetchone()[0]
            history_count = db.execute('SELECT COUNT(*) FROM history').fetchone()[0]
            asset_count = db.execute('SELECT COUNT(*) FROM assets').fetchone()[0]
        return document_count + history_count + asset_count > 0

    def backup_database(self, label='backup'):
        self.initialize()
        stamp = datetime.now().strftime('%Y%m%d-%H%M%S')
        destination = f'{self.database_path}.{label}-{stamp}'
        target = sqlite3.connect(destination)
        try:
            with self._lock, self._connect() as source:
                source.backup(target)
                target.commit()
        finally:
            target.close()
        return destination

    @staticmethod
    def _sha256_file(path):
        digest = hashlib.sha256()
        with open(path, 'rb') as source:
            for chunk in iter(lambda: source.read(1024 * 1024), b''):
                digest.update(chunk)
        return digest.hexdigest()

    def create_media_migration_backup(self):
        """Create one verified recovery identity for the database and its external media."""
        self.initialize()
        database_path = self.backup_database('pre-media-migration')
        with self._connect() as db:
            documents = [(row['name'], json.loads(row['value_json'])) for row in db.execute(
                'SELECT name, value_json FROM documents ORDER BY name')]
            inventory = [dict(row) for row in db.execute('''SELECT asset_key, sha256, size_bytes, relative_path
                FROM assets ORDER BY asset_key''')]
        for item in inventory:
            path = os.path.join(self.assets_dir, *item['relative_path'].split('/'))
            if not os.path.isfile(path) or self._sha256_file(path) != item['sha256']:
                self._open_gc_circuit_breaker('migration_backup_media_mismatch')
                raise StorageError('Media migration backup inventory verification failed')
        canonical = lambda value: json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode('utf-8')
        manifest = {
            'backupId': str(uuid.uuid4()), 'createdAt': int(time.time() * 1000),
            'databasePath': database_path, 'databaseSha256': self._sha256_file(database_path),
            'documentsSha256': hashlib.sha256(canonical(documents)).hexdigest(),
            'mediaInventorySha256': hashlib.sha256(canonical(inventory)).hexdigest(),
            'storageEpoch': self._safety_status['storageEpoch'], 'minimumCompatibleSchemaVersion': SCHEMA_VERSION,
        }
        manifest_path = f'{database_path}.manifest.json'
        self._write_json_atomic(manifest_path, manifest)
        self.set_meta('media_migration_backup_manifest', manifest_path)
        return manifest

    @property
    def _media_migration_lock_path(self):
        return f'{self.database_path}.media-migration.lock'

    @contextmanager
    def _media_migration_lock(self):
        try:
            descriptor = os.open(self._media_migration_lock_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
        except FileExistsError as error:
            raise StorageError('Media asset migration is active in another process') from error
        try:
            os.write(descriptor, json.dumps({'pid': os.getpid(), 'createdAt': int(time.time() * 1000)}).encode())
            os.fsync(descriptor)
            yield
        finally:
            os.close(descriptor)
            try:
                os.remove(self._media_migration_lock_path)
            except FileNotFoundError:
                pass

    def migrate_legacy_media_workflows_page(self, workflows, storage_epoch, batch_size=25):
        with self._media_migration_lock():
            return self._migrate_legacy_media_workflows_page(workflows, storage_epoch, batch_size)

    def _migrate_legacy_media_workflows_page(self, workflows, storage_epoch, batch_size=25):
        """Idempotently backfill only owners proven by durable Workflow identities."""
        self.initialize()
        if str(storage_epoch) != str(self._safety_status['storageEpoch']):
            raise StorageError('Media asset storage epoch changed')
        if not self.get_meta('media_migration_backup_manifest'):
            raise StorageError('Verified Media asset migration backup is required')
        cursor = int(self.get_meta('media_migration_global_cursor', '0') or 0)
        migrated = json.loads(self.get_meta('media_migration_workflow_ids', '[]') or '[]')
        workflow_list = list(workflows or [])
        if cursor >= len(workflow_list):
            cursor = 0
        page = workflow_list[cursor:cursor + max(1, int(batch_size))]
        with self._lock:
            for workflow in page:
                workflow_id = str(workflow.get('workflowId') or '').strip() if isinstance(workflow, dict) else ''
                revision = int(workflow.get('mediaOwnershipRevision') or 0) if isinstance(workflow, dict) else 0
                if not workflow_id or revision < 1:
                    continue
                references = [self._workflow_node_media_reference(workflow, node)
                              for node in workflow.get('nodes', []) if isinstance(node, dict)]
                references = [item for item in references if item]
                with self._connect() as db:
                    db.execute('BEGIN IMMEDIATE')
                    for item in references:
                        identity = (workflow_id, item['ownerType'], item['ownerId'])
                        existing = db.execute('''SELECT document_revision FROM media_asset_owners
                            WHERE workflow_id=? AND owner_type=? AND owner_id=?''', identity).fetchone()
                        if existing and existing['document_revision'] >= revision:
                            continue
                        valid_keys = [key for key in item['assetKeys'] if db.execute(
                            'SELECT 1 FROM assets WHERE asset_key=?', (key,)).fetchone()]
                        if len(valid_keys) != len(item['assetKeys']):
                            continue
                        now = int(time.time() * 1000)
                        if existing:
                            formal_id = self._formal_reference_owner_id(*identity)
                            db.execute('DELETE FROM media_asset_refs WHERE owner_type=? AND owner_id=?',
                                       (item['ownerType'], formal_id))
                            db.execute('''DELETE FROM media_asset_owner_items
                                WHERE workflow_id=? AND owner_type=? AND owner_id=?''', identity)
                            db.execute('''UPDATE media_asset_owners SET generation=generation+1,
                                document_revision=?, updated_at=? WHERE workflow_id=? AND owner_type=? AND owner_id=?''',
                                       (revision, now, *identity))
                        else:
                            db.execute('''INSERT INTO media_asset_owners VALUES(?, ?, ?, 1, ?, 0, ?)''',
                                       (*identity, revision, now))
                        db.executemany('''INSERT INTO media_asset_owner_items VALUES(?, ?, ?, ?, ?)''',
                                       [(*identity, position, key) for position, key in enumerate(valid_keys)])
                        formal_id = self._formal_reference_owner_id(*identity)
                        db.executemany('''INSERT OR IGNORE INTO media_asset_refs VALUES(?, ?, ?, ?)''',
                                       [(item['ownerType'], formal_id, key, now) for key in valid_keys])
                if workflow_id not in migrated:
                    migrated.append(workflow_id)
            cursor += len(page)
            self.set_meta('media_migration_global_cursor', 0 if cursor >= len(workflow_list) else cursor)
            self.set_meta('media_migration_workflow_ids', json.dumps(migrated, separators=(',', ':')))
        complete = cursor >= len(workflow_list)
        if complete:
            self.set_meta('minimum_compatible_schema_version', SCHEMA_VERSION)
        return {'complete': complete, 'cursor': cursor, 'migratedWorkflowIds': migrated,
                'storageEpoch': self._safety_status['storageEpoch']}

    def activate_formal_media_authority(self, backup_id):
        self.initialize()
        with self._lock, workflow_service.lock_file(self._safety_path + '.lock'):
            manifest_path = self.get_meta('media_migration_backup_manifest')
            if not manifest_path or not os.path.isfile(manifest_path):
                raise StorageError('Verified Media asset migration backup is required')
            with open(manifest_path, encoding='utf-8') as source:
                manifest = json.load(source)
            status = self._disk_safety_for_current_epoch()
            report = status.get('integrityReport')
            if (status.get('state') != 'healthy' or manifest.get('backupId') != backup_id
                    or self.get_meta('minimum_compatible_schema_version') != str(SCHEMA_VERSION)
                    or not report or report.get('damageItems')):
                raise StorageError('Media asset authority switch gates are not satisfied')
            self._safety_status['storageEpoch'] = str(uuid.uuid4())
            self._safety_status.update({'state': 'scan_required', 'reason': 'formal_authority_activated',
                                        'detectedAt': int(time.time() * 1000),
                                        'recoveryConditions': ['complete_integrity_scan']})
            self._write_safety_status(self._safety_status)
            self.set_meta('media_gc_authority', 'formal')
            return {'authority': 'formal', 'storageEpoch': self._safety_status['storageEpoch']}

    @property
    def _media_quarantine_dir(self):
        return f'{self.assets_dir}.quarantine'

    def _open_gc_circuit_breaker(self, reason):
        self.initialize()
        self._safety_status.update({'state': 'gc_suspended', 'reason': str(reason),
                                    'detectedAt': int(time.time() * 1000),
                                    'recoveryConditions': ['forward_repair', 'complete_integrity_scan']})
        self._write_safety_status(self._safety_status)

    def quarantine_media_candidates(self, asset_keys, reason='canary', now_ms=None):
        self.initialize()
        if not self._cache_reclamation_verified():
            raise StorageError('Physical media reclamation is suspended until integrity verification completes')
        now = int(now_ms or time.time() * 1000)
        os.makedirs(self._media_quarantine_dir, exist_ok=True)
        moved = 0
        records = []
        try:
            with self._lock, self._connect() as db:
                db.execute('BEGIN IMMEDIATE')
                for key in list(dict.fromkeys(str(value) for value in asset_keys if value)):
                    row = db.execute('''SELECT * FROM assets WHERE asset_key=? AND NOT EXISTS(
                        SELECT 1 FROM media_asset_refs WHERE asset_key=assets.asset_key) AND NOT EXISTS(
                        SELECT 1 FROM media_asset_owner_items WHERE asset_key=assets.asset_key)''', (key,)).fetchone()
                    if not row:
                        continue
                    # A different identity may still own the same physical file.
                    if db.execute('SELECT 1 FROM assets WHERE relative_path=? AND asset_key<>?',
                                  (row['relative_path'], key)).fetchone():
                        continue
                    source = os.path.join(self.assets_dir, *row['relative_path'].split('/'))
                    destination = os.path.join(self._media_quarantine_dir, hashlib.sha256(key.encode()).hexdigest())
                    if not os.path.isfile(source) or self._sha256_file(source) != row['sha256']:
                        raise StorageError('Quarantine candidate changed during verification')
                    record = {
                        'version': 1, 'storageEpoch': self._safety_status['storageEpoch'],
                        'relativePath': row['relative_path'], 'sha256': row['sha256'], 'reason': reason,
                        'quarantinePath': destination, 'releaseAfter': now + MEDIA_QUARANTINE_RETENTION_MS,
                    }
                    self._write_json_atomic(f'{destination}.recovery.json', record)
                    db.execute('''INSERT OR REPLACE INTO media_asset_quarantine(asset_key, state, quarantined_at)
                        VALUES(?, 'pending', ?)''', (key, now))
                    self._transition_fault_injector('quarantine_pending')
                    os.replace(source, destination)
                    self._transition_fault_injector('quarantine_moved')
                    db.execute("UPDATE media_asset_quarantine SET state='quarantined' WHERE asset_key=?", (key,))
                    records.append((key, record))
                    moved += 1
            for key, record in records:
                self.set_meta(f'media_quarantine:{key}', json.dumps(record, separators=(',', ':')))
        except Exception:
            self._open_gc_circuit_breaker('quarantine_failed')
            raise
        return {'quarantined': moved, 'recoverable': moved, 'reason': reason}

    def restore_quarantined_media(self, asset_key):
        self.initialize()
        with self._lock, self._connect() as db:
            db.execute('BEGIN IMMEDIATE')
            return self._restore_quarantined_media(db, asset_key)

    def _restore_quarantined_media(self, db, asset_key):
        record = json.loads(self.get_meta(f'media_quarantine:{asset_key}', '{}') or '{}')
        if not record:
            recovery_path = os.path.join(
                self._media_quarantine_dir, f'{hashlib.sha256(str(asset_key).encode()).hexdigest()}.recovery.json')
            try:
                with open(recovery_path, encoding='utf-8') as source:
                    record = json.load(source)
            except (FileNotFoundError, OSError, json.JSONDecodeError):
                record = {}
        if not record:
            raise StorageError('Media asset is not quarantined')
        source = record['quarantinePath']
        destination = os.path.join(self.assets_dir, *record['relativePath'].split('/'))
        expected_source = os.path.join(self._media_quarantine_dir, hashlib.sha256(str(asset_key).encode()).hexdigest())
        if (os.path.abspath(source) != os.path.abspath(expected_source)
                or os.path.islink(source)
                or not os.path.realpath(destination).startswith(os.path.realpath(self.assets_dir) + os.sep)):
            raise StorageError('Unsafe Media asset quarantine path')
        if os.path.exists(destination) and self._sha256_file(destination) != record['sha256']:
            self._open_gc_circuit_breaker('quarantine_restore_conflict')
            raise StorageError('Quarantine restore conflicts with different content')
        os.makedirs(os.path.dirname(destination), exist_ok=True)
        if os.path.isfile(source):
            if self._sha256_file(source) != record['sha256']:
                raise StorageError('Media asset quarantine cannot be restored')
            # A matching republished original is safe to replace with identical
            # verified content; do not leave a second untracked quarantine copy.
            os.replace(source, destination)
        elif not os.path.isfile(destination):
            raise StorageError('Media asset quarantine cannot be restored')
        db.execute('DELETE FROM media_asset_quarantine WHERE asset_key=?', (asset_key,))
        db.execute('DELETE FROM meta WHERE key=?', (f'media_quarantine:{asset_key}',))
        recovery = f'{expected_source}.recovery.json'
        if os.path.isfile(recovery) and not os.path.islink(recovery):
            os.remove(recovery)
        return {'restored': True, 'assetKey': asset_key}

    def _restore_before_reference(self, db, asset_key):
        if db.execute('SELECT 1 FROM media_asset_quarantine WHERE asset_key=?', (asset_key,)).fetchone():
            self._restore_quarantined_media(db, asset_key)

    def audit_media_gc_candidates(self, workflow_ids, now_ms=None):
        self.initialize()
        report = self.get_media_integrity_report()
        if not workflow_ids or not report or report.get('damageItems'):
            return {'eligible': False, 'candidateCount': 0, 'candidateBytes': 0,
                    'reason': 'audit_gates_not_met'}
        try:
            with self._connect() as db:
                if db.execute("SELECT 1 FROM media_asset_transitions WHERE status NOT IN ('completed','superseded')").fetchone():
                    return {'eligible': False, 'candidateCount': 0, 'candidateBytes': 0,
                            'reason': 'active_transition'}
                rows = self._media_gc_candidate_rows(db, workflow_ids)
            threshold = int(self.get_meta('media_gc_abnormal_candidate_threshold', '10000') or 0)
            if len(rows) > threshold:
                self._open_gc_circuit_breaker('abnormal_candidate_spike')
                raise StorageError('Abnormal Media asset candidate spike')
            if not self.get_meta('media_gc_observation_started_at'):
                self.set_meta('media_gc_observation_started_at', int(now_ms or time.time() * 1000))
            self._transition_fault_injector('audit_recorded')
            return {'eligible': True, 'auditOnly': True, 'candidateCount': len(rows),
                    'candidateBytes': sum(row['size_bytes'] for row in rows)}
        except StorageError:
            raise
        except Exception as error:
            self._open_gc_circuit_breaker('media_gc_audit_failed')
            raise StorageError('Media asset GC audit failed') from error

    @staticmethod
    def _media_gc_candidate_rows(db, workflow_ids):
        placeholders = ','.join('?' for _ in workflow_ids) or "''"
        return db.execute('''SELECT asset_key, size_bytes FROM assets WHERE kind='media'
            AND NOT EXISTS(SELECT 1 FROM media_asset_refs WHERE media_asset_refs.asset_key=assets.asset_key)
            AND NOT EXISTS(SELECT 1 FROM media_asset_owner_items WHERE media_asset_owner_items.asset_key=assets.asset_key)
            AND NOT EXISTS(SELECT 1 FROM media_asset_quarantine WHERE media_asset_quarantine.asset_key=assets.asset_key)
            AND EXISTS(SELECT 1 FROM media_gc_candidate_provenance provenance
                WHERE provenance.asset_key=assets.asset_key AND provenance.workflow_id IN (''' + placeholders + ''') )
            ORDER BY created_at, asset_key''', tuple(workflow_ids)).fetchall()

    def record_media_gc_candidate_provenance(self, workflow_id, asset_keys):
        self.initialize()
        if not workflow_id:
            raise StorageError('Workflow identity is required for a GC candidate')
        with self._connect() as db:
            db.executemany('''INSERT OR IGNORE INTO media_gc_candidate_provenance(asset_key, workflow_id, observed_at)
                VALUES(?, ?, ?)''', [(key, workflow_id, int(time.time() * 1000)) for key in asset_keys])

    def run_media_gc_canary(self, workflow_ids, max_count=25, max_bytes=256 * 1024 * 1024, now_ms=None):
        self.initialize()
        now = int(now_ms or time.time() * 1000)
        report = self.get_media_integrity_report()
        observation = int(self.get_meta('media_gc_observation_started_at', '0') or 0)
        if (not workflow_ids or not report or report.get('damageItems') or
                now - observation < 7 * 24 * 60 * 60 * 1000):
            return {'eligible': False, 'quarantined': 0, 'reason': 'canary_gates_not_met'}
        audit = self.audit_media_gc_candidates(workflow_ids, now_ms=now)
        if not audit.get('eligible'):
            return {**audit, 'quarantined': 0}
        with self._connect() as db:
            rows = self._media_gc_candidate_rows(db, workflow_ids)
        count, byte_count = len(rows), sum(row['size_bytes'] for row in rows)
        if count > max(0, int(max_count)) or byte_count > max(0, int(max_bytes)):
            return {'eligible': True, 'limitExceeded': True, 'candidateCount': count,
                    'candidateBytes': byte_count, 'quarantined': 0}
        result = self.quarantine_media_candidates([row['asset_key'] for row in rows], reason='workflow_canary', now_ms=now)
        return {'eligible': True, 'limitExceeded': False, 'candidateCount': count,
                'candidateBytes': byte_count, **result}

    def _disk_safety_for_current_epoch(self):
        try:
            if os.path.getsize(self._safety_path) <= MAX_SAFETY_STATE_BYTES:
                with open(self._safety_path, encoding='utf-8') as source:
                    status = json.load(source)
                if isinstance(status, dict) and status.get('storageEpoch') == self._safety_status['storageEpoch']:
                    return status
        except (OSError, ValueError):
            pass
        return {}

    def cache_cleanup_blocker(self):
        self.initialize()
        status = self._disk_safety_for_current_epoch()
        if not status:
            return 'storage_changed'
        if 'repair_required' in (status.get('state'), self._safety_status.get('state')):
            return 'repair_required'
        if self._read_schema_version() != self._supported_schema_version:
            return 'repair_required'
        return None

    def _cache_reclamation_verified(self):
        return self._physical_reclamation_allowed() and self._disk_safety_for_current_epoch().get('state') == 'healthy'

    @staticmethod
    def _asset_has_consumers(db, key):
        return any(db.execute(sql, (key,)).fetchone() for sql in (
            'SELECT 1 FROM media_asset_refs WHERE asset_key=?',
            'SELECT 1 FROM media_asset_owner_items WHERE asset_key=?',
            'SELECT 1 FROM media_operation_owner_items WHERE asset_key=?',
            'SELECT 1 FROM history WHERE asset_key=?',
            'SELECT 1 FROM history WHERE thumb_asset_key=?',
        ))

    def release_expired_media_quarantine(self, now_ms=None, max_count=25, max_bytes=256 * 1024 * 1024):
        """Finalize only previously approved canary items, never unknown/migration media.

        A durable audited releasing intent precedes unlink. SQLite's writer lock
        fences owner establishment and makes a retry after unlink idempotent.
        """
        self.initialize()
        now = int(time.time() * 1000) if now_ms is None else int(now_ms)
        released = released_bytes = 0
        if not self._cache_reclamation_verified():
            return {'quarantineReleased': 0, 'gcSuspended': True}
        with self._connect() as db:
            keys = [row[0] for row in db.execute('''SELECT asset_key FROM media_asset_quarantine
                WHERE state IN ('quarantined', 'releasing') AND quarantined_at <= ?
                ORDER BY quarantined_at, asset_key LIMIT ?''',
                (now - MEDIA_QUARANTINE_RETENTION_MS, max(0, int(max_count))))]
        for key in keys:
            try:
                with self._lock, self._connect() as db:
                    db.execute('BEGIN IMMEDIATE')
                    if not self._cache_reclamation_verified():
                        break
                    if db.execute("SELECT 1 FROM media_asset_transitions WHERE status NOT IN ('completed','superseded')").fetchone():
                        break
                    row = db.execute('''SELECT a.*, q.state, q.quarantined_at FROM assets a
                        JOIN media_asset_quarantine q USING(asset_key) WHERE asset_key=?''', (key,)).fetchone()
                    if not row or self._asset_has_consumers(db, key):
                        continue
                    raw = db.execute('SELECT value FROM meta WHERE key=?', (f'media_quarantine:{key}',)).fetchone()
                    record = json.loads(raw[0]) if raw and raw[0] else {}
                    if (record.get('version') != 1 or record.get('reason') != 'workflow_canary'
                            or record.get('storageEpoch') != self._safety_status['storageEpoch']
                            or record.get('releaseAfter', now + 1) > now
                            or row['quarantined_at'] + MEDIA_QUARANTINE_RETENTION_MS > now):
                        continue
                    if released_bytes + row['size_bytes'] > max_bytes:
                        continue
                    digest = hashlib.sha256(key.encode()).hexdigest()
                    path = os.path.join(self._media_quarantine_dir, digest)
                    recovery_path = f'{path}.recovery.json'
                    root = os.path.realpath(self._media_quarantine_dir)
                    if (os.path.realpath(path) != os.path.join(root, digest)
                            or os.path.realpath(recovery_path) != os.path.join(root, f'{digest}.recovery.json')
                            or os.path.abspath(record.get('quarantinePath', '')) != os.path.abspath(path)
                            or record.get('sha256') != row['sha256']):
                        raise StorageError('Unsafe Media asset quarantine evidence')
                    # An original republished after quarantine is not ours to delete.
                    original = os.path.join(self.assets_dir, *row['relative_path'].split('/'))
                    if os.path.lexists(original):
                        continue
                    if os.path.isfile(path):
                        if self._sha256_file(path) != row['sha256']:
                            raise StorageError('Media asset quarantine content changed')
                    elif row['state'] != 'releasing':
                        raise StorageError('Media asset quarantine content is missing')
                    audit_key = f'media_gc_release:{digest}'
                    if row['state'] == 'releasing':
                        prior = db.execute('SELECT value FROM meta WHERE key=?', (audit_key,)).fetchone()
                        audit = json.loads(prior[0]) if prior else {}
                        if (audit.get('version') != 1 or audit.get('phase') != 'releasing'
                                or audit.get('storageEpoch') != record['storageEpoch']):
                            raise StorageError('Missing Media asset release audit')
                    if row['state'] != 'releasing':
                        audit = {'version': 1, 'identity': digest[:16], 'phase': 'releasing',
                                 'storageEpoch': record['storageEpoch'], 'bytes': row['size_bytes'], 'at': now}
                        db.execute('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)',
                                   (audit_key, json.dumps(audit, separators=(',', ':'))))
                        db.execute("UPDATE media_asset_quarantine SET state='releasing' WHERE asset_key=?", (key,))
                        self._transition_fault_injector('gc_release_audited')
                    # Commit the intent before physical deletion; reacquire and recheck
                    # the row because another process may have restored it meanwhile.
                with self._lock, self._connect() as db:
                    db.execute('BEGIN IMMEDIATE')
                    state = db.execute('SELECT state FROM media_asset_quarantine WHERE asset_key=?', (key,)).fetchone()
                    if (not self._cache_reclamation_verified() or not state or state[0] != 'releasing'
                            or self._asset_has_consumers(db, key) or os.path.lexists(original)
                            or db.execute("SELECT 1 FROM media_asset_transitions WHERE status NOT IN ('completed','superseded')").fetchone()):
                        continue
                    if os.path.isfile(path):
                        if os.path.realpath(path) != os.path.join(root, digest):
                            raise StorageError('Unsafe Media asset quarantine path')
                        if self._sha256_file(path) != row['sha256']:
                            raise StorageError('Media asset quarantine content changed')
                        os.remove(path)
                    self._transition_fault_injector('gc_release_unlinked')
                    if os.path.exists(recovery_path):
                        if os.path.realpath(recovery_path) != os.path.join(root, f'{digest}.recovery.json'):
                            raise StorageError('Unsafe Media asset recovery path')
                        os.remove(recovery_path)
                    db.execute('DELETE FROM media_asset_quarantine WHERE asset_key=?', (key,))
                    db.execute('DELETE FROM assets WHERE asset_key=?', (key,))
                    db.execute('DELETE FROM meta WHERE key=?', (f'media_quarantine:{key}',))
                    audit = {'version': 1, 'identity': digest[:16], 'phase': 'released',
                             'storageEpoch': record['storageEpoch'], 'bytes': row['size_bytes'], 'at': now}
                    db.execute('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)',
                               (audit_key, json.dumps(audit, separators=(',', ':'))))
                    released += 1
                    released_bytes += row['size_bytes']
            except Exception:
                self._open_gc_circuit_breaker('media_quarantine_release_failed')
                raise
        return {'quarantineReleased': released, 'quarantineBytesReleased': released_bytes,
                'gcSuspended': not self._cache_reclamation_verified()}

    def compact_database(self, *, background=False):
        """Reclaim SQLite free pages without changing any consumer or media owner."""
        if not self._lock.acquire(blocking=False):
            self._database_compaction_pending = True
            return {'status': 'deferred', 'reason': 'busy', 'reclaimedBytes': 0}
        try:
            def can_compact(db):
                if self._background_scan_pending or not self._cache_reclamation_verified():
                    return 'storage-not-healthy'
                versions = dict(db.execute("SELECT key, value FROM meta WHERE key IN "
                                           "('schema_version', 'minimum_compatible_schema_version')"))
                try:
                    minimum_version = int(versions.get('minimum_compatible_schema_version', '0'))
                except (ValueError, TypeError):
                    return 'schema-version'
                if (versions.get('schema_version') != str(self._supported_schema_version)
                        or minimum_version > self._supported_schema_version):
                    return 'schema-version'
                if os.path.exists(self._integrity_checkpoint_path):
                    return 'integrity-scan'
                lease = db.execute('SELECT lease_expires_at FROM media_integrity_coordinator WHERE singleton=1').fetchone()
                if lease and lease[0] > int(time.time() * 1000):
                    return 'integrity-scan'
                return None

            result = compact_sqlite_database(
                self.database_path, can_compact=can_compact,
                background=background and not self._database_compaction_pending)
            self._database_compaction_pending = result['status'] == 'deferred'
            return result
        finally:
            self._lock.release()

    def run_cache_maintenance(self, now_ms=None):
        """Bound registered-media work, then sweep every unregistered physical file."""
        self.initialize()
        self.recover_undo_sessions()
        now = int(time.time() * 1000) if now_ms is None else int(now_ms)
        temporary = self.clear_temporary(now_ms=now, managed_only=True, max_count=100)
        operation_owners_released = self.cleanup_superseded_operation_owners(now_ms=now)
        undo_owners_released = self.release_legacy_undo_media_references()
        self.trim_history(now_ms=now, max_deletions=100, cleanup=False)
        result = {**temporary, 'assetsDeleted': 0, 'quarantineReleased': 0,
                  'operationOwnersReleased': operation_owners_released,
                  'undoOwnersReleased': undo_owners_released}
        if self._cache_reclamation_verified():
            result.update(self.release_expired_media_quarantine(now_ms=now))
            cleanup = self.cleanup_unreferenced_media_assets(
                max_count=100, older_than_ms=now - CACHE_MAINTENANCE_INTERVAL_SECONDS * 1000)
            result.update(cleanup)
            result['undoOwnersReleased'] += undo_owners_released
        else:
            result['gcSuspended'] = True
        orphan_cleanup = self.cleanup_orphan_files(detailed=True)
        result['orphanFilesDeleted'] = result.get('orphanFilesDeleted', 0) + orphan_cleanup['deleted']
        result['orphanFilesFailed'] = result.get('orphanFilesFailed', 0) + orphan_cleanup['failed']
        result['orphanAssetsDeleted'] = result['orphanFilesDeleted']
        result['gcSuspended'] = not self._cache_reclamation_verified()
        # Completed deletion audits have a 90-day retention, not an unbounded log.
        with self._connect() as db:
            db.execute('''DELETE FROM meta WHERE key IN (SELECT key FROM meta
                WHERE key LIKE 'media_gc_release:%' AND json_valid(value)
                AND json_extract(value, '$.phase')='released' AND json_extract(value, '$.at') < ?
                LIMIT 100)''', (now - 90 * 86400000,))
        result['databaseCompaction'] = self.compact_database(background=True)
        return result

    def _asset_relative_path(self, digest, mime_type):
        extension = mimetypes.guess_extension(mime_type or '') or '.bin'
        extension = '.jpg' if extension == '.jpe' else extension
        return os.path.join(digest[:2], f'{digest}{extension}').replace(os.sep, '/')

    def put_asset(self, asset_key, body, mime_type='application/octet-stream', kind='asset', media_owner=None):
        self.assert_storage_writable()
        if media_owner is not None:
            owner_type, owner_id = (str(value or '').strip() for value in media_owner)
            if owner_type != 'history-thumbnail' or not owner_id or kind != 'thumbnail':
                raise StorageError('Only history thumbnail uploads may attach a history-thumbnail owner')
            media_owner = (owner_type, owner_id)
        return self._put_asset(asset_key, body, mime_type, kind, media_owner=media_owner)

    def _put_asset(self, asset_key, body, mime_type, kind, media_owner=None):
        self.initialize()
        asset_key = str(asset_key or '').strip()
        if not asset_key or len(asset_key) > 300:
            raise StorageError('Invalid asset key')
        if not isinstance(body, (bytes, bytearray)) or not body:
            raise StorageError('Asset body is empty')
        body = bytes(body)
        mime_type = _validate_asset_mime(body, mime_type)
        digest = hashlib.sha256(body).hexdigest()
        relative_path = self._asset_relative_path(digest, mime_type)
        destination = os.path.join(self.assets_dir, *relative_path.split('/'))
        now = int(time.time() * 1000)
        with self._lock, self._connect() as db:
            db.execute('BEGIN IMMEDIATE')
            if media_owner:
                self._assert_legacy_workflow_owner_alive(db, *media_owner)
            self._restore_before_reference(db, asset_key)
            # Budget every asset class, including thumbnails and legacy uploads.
            # Aliases of the same physical file consume the budget only once.
            exists = db.execute('SELECT 1 FROM assets WHERE relative_path=?', (relative_path,)).fetchone()
            additional_bytes = 0 if exists else len(body)
            if additional_bytes and self._media_cache_bytes(db) + additional_bytes > self.get_media_cache_limit():
                raise StorageError('Media cache limit reached; no unreferenced media asset could be reclaimed')
            old = db.execute('SELECT * FROM assets WHERE asset_key=?', (asset_key,)).fetchone()
            if old and old['relative_path'] != relative_path:
                # Keep superseded physical files accounted for until maintenance
                # can reclaim them, instead of hiding their bytes from the quota.
                retired_key = 'retired:' + hashlib.sha256(old['relative_path'].encode()).hexdigest()
                db.execute('''INSERT OR IGNORE INTO assets
                    (asset_key,sha256,kind,mime_type,size_bytes,relative_path,created_at)
                    VALUES(?,?,'retired',?,?,?,?)''',
                    (retired_key, old['sha256'], old['mime_type'], old['size_bytes'], old['relative_path'], now))
            os.makedirs(os.path.dirname(destination), exist_ok=True)
            if not os.path.exists(destination):
                fd, temporary_path = tempfile.mkstemp(prefix='asset-', dir=self.temp_dir)
                try:
                    with os.fdopen(fd, 'wb') as output:
                        output.write(body)
                        output.flush()
                        os.fsync(output.fileno())
                    os.replace(temporary_path, destination)
                finally:
                    if os.path.exists(temporary_path):
                        os.remove(temporary_path)
            db.execute('''
                INSERT INTO assets(asset_key, sha256, kind, mime_type, size_bytes, relative_path, created_at)
                VALUES(?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(asset_key) DO UPDATE SET
                    sha256=excluded.sha256, kind=excluded.kind, mime_type=excluded.mime_type,
                    size_bytes=excluded.size_bytes, relative_path=excluded.relative_path
            ''', (asset_key, digest, kind, mime_type or 'application/octet-stream', len(body), relative_path, now))
            if media_owner:
                self._transition_fault_injector('media_materialized')
                db.execute('''INSERT OR IGNORE INTO media_asset_refs(owner_type, owner_id, asset_key, created_at)
                    VALUES(?, ?, ?, ?)''', (*media_owner, asset_key, now))
        return self.get_asset_info(asset_key)

    def get_asset_info(self, asset_key):
        self.initialize()
        with self._connect() as db:
            row = db.execute('SELECT * FROM assets WHERE asset_key=?', (str(asset_key),)).fetchone()
        return dict(row) if row else None

    def get_asset(self, asset_key, *, read_body=True):
        info = self.get_asset_info(asset_key)
        if not info:
            return None
        path = os.path.join(self.assets_dir, *info['relative_path'].split('/'))
        try:
            with open(path, 'rb') as file:
                if read_body:
                    return info, file.read()
                return {**info, 'size_bytes': os.fstat(file.fileno()).st_size}, b''
        except OSError:
            return None

    def delete_asset(self, asset_key):
        self.initialize()
        self.assert_storage_writable()
        with (self._lock, workflow_service.lock_workflow_files(self.workflows_dir),
              workflow_service.lock_file(self._safety_path + '.lock'), self._connect() as db):
            db.execute('BEGIN IMMEDIATE')
            return bool(self._delete_cache_candidates(db, [str(asset_key)]))

    def _delete_cache_candidates(self, db, keys, max_count=None, *, saved_keys=None):
        if not keys or not self._cache_reclamation_verified():
            return 0
        try:
            protected = self._saved_cache_references(db, set(keys))
            if saved_keys is not None:
                saved_keys.update(protected)
        except (ValueError, OSError):
            # An unreadable or concurrently renamed canvas keeps its files until a later pass.
            return 0
        deleted = 0
        for key in keys:
            if max_count is not None and deleted >= max_count:
                break
            if key not in protected and self._delete_unowned_asset(db, key):
                deleted += 1
        return deleted

    def _delete_unowned_asset(self, db, key):
        """Check owners and unlink the final copy under the asset publication lock."""
        if not self._cache_reclamation_verified() or db.execute(
                "SELECT 1 FROM meta WHERE key='media_gc_authority' AND value='formal'").fetchone():
            return False
        row = db.execute('SELECT relative_path FROM assets WHERE asset_key=?', (key,)).fetchone()
        if not row or self._asset_has_consumers(db, key) or db.execute(
                'SELECT 1 FROM media_asset_quarantine WHERE asset_key=?', (key,)).fetchone():
            return False
        # A save can move the same image between nodes. The target lists are
        # committed one at a time after the document has already been published.
        if db.execute('''SELECT 1 FROM media_gc_candidate_provenance p
                JOIN media_workflow_owner_lists m ON m.workflow_id=p.workflow_id
                LEFT JOIN media_asset_owners o USING(workflow_id, owner_type, owner_id)
                WHERE p.asset_key=? AND m.target_digest<>?
                    AND (o.document_revision IS NULL OR o.document_revision<>m.document_revision)
                LIMIT 1''', (key, self._reference_list_digest([]))).fetchone():
            return False
        relative = row['relative_path']
        path = os.path.realpath(os.path.join(self.assets_dir, *relative.split('/')))
        if not path.startswith(os.path.realpath(self.assets_dir) + os.sep):
            raise StorageError('Unsafe Media asset path')
        db.execute('SAVEPOINT unlink_asset')
        try:
            db.execute('DELETE FROM assets WHERE asset_key=?', (key,))
            if not db.execute('SELECT 1 FROM assets WHERE relative_path=? LIMIT 1', (relative,)).fetchone():
                try:
                    os.remove(path)
                except FileNotFoundError:
                    pass
        except (OSError, sqlite3.IntegrityError) as error:
            db.execute('ROLLBACK TO unlink_asset')
            if isinstance(error, OSError):
                self._open_gc_circuit_breaker('media_asset_delete_failed')
            return False
        finally:
            db.execute('RELEASE unlink_asset')
        return True

    def _collect_released_workflow_assets(self, db, workflow_id):
        # A save can move files between owners. Collect once after the entire revision is durable.
        if db.execute("""SELECT 1 FROM media_workflow_owner_lists m
                LEFT JOIN media_asset_owners o USING(workflow_id, owner_type, owner_id)
                WHERE m.workflow_id=? AND (o.document_revision IS NULL OR o.document_revision<>m.document_revision)
                LIMIT 1""", (workflow_id,)).fetchone():
            return
        keys = [row['asset_key'] for row in self._media_gc_candidate_rows(db, [workflow_id])]
        self._delete_cache_candidates(db, keys)

    def get_media_cache_limit(self):
        value = self.get_meta('media_cache_limit_bytes', DEFAULT_MEDIA_CACHE_LIMIT_BYTES)
        try:
            return max(0, int(value))
        except (TypeError, ValueError):
            return DEFAULT_MEDIA_CACHE_LIMIT_BYTES

    def set_media_cache_limit(self, limit_bytes):
        try:
            limit = int(limit_bytes)
        except (TypeError, ValueError) as error:
            raise StorageError('Media cache limit must be a whole number of bytes') from error
        if limit < 0:
            raise StorageError('Media cache limit cannot be negative')
        self.set_meta('media_cache_limit_bytes', limit)
        return limit

    def _media_cache_bytes(self, db):
        return db.execute('''
            SELECT COALESCE(SUM(size_bytes), 0) FROM (
                SELECT relative_path, MAX(size_bytes) AS size_bytes FROM assets GROUP BY relative_path
            )
        ''').fetchone()[0]

    @staticmethod
    def _assert_legacy_workflow_owner_alive(db, owner_type, owner_id):
        if owner_type not in {'workflow-node', 'workflow-import', 'prompt-agent-result', 'workflow-undo', 'workflow-operation'}:
            return
        if owner_type == 'workflow-operation':
            try:
                identity = json.loads(owner_id)
                workflow_id = identity[0] if isinstance(identity, list) and len(identity) == 3 else ''
            except json.JSONDecodeError:
                workflow_id = ''
            if not workflow_id:
                raise StorageError('Invalid workflow operation owner identity')
            if db.execute('SELECT 1 FROM media_cancelled_operation_owners WHERE owner_id=?', (owner_id,)).fetchone():
                raise StorageError('Media operation was cancelled')
            if db.execute('SELECT 1 FROM meta WHERE key=?',
                          (f'media_workflow_tombstone:{workflow_id}',)).fetchone():
                raise StorageError('Deleted Workflow identity cannot receive media references')
            return
        # Legacy consumers encode Workflow identity as a colon-delimited prefix.
        # An ambiguous legacy identity fails closed rather than reviving a deleted consumer.
        parts = owner_id.split(':')
        for end in range(1, len(parts)):
            workflow_id = ':'.join(parts[:end])
            if db.execute('SELECT 1 FROM meta WHERE key=?',
                          (f'media_workflow_tombstone:{workflow_id}',)).fetchone():
                raise StorageError('Deleted Workflow identity cannot receive media references')
        if owner_type in {'workflow-node', 'workflow-import'} and len(parts) == 2 and parts[0] != 'owner':
            if db.execute('''SELECT 1 FROM media_asset_owners
                WHERE workflow_id=? AND owner_type=? AND owner_id=? AND tombstoned=1''',
                          (parts[0], owner_type, parts[1])).fetchone():
                raise StorageError('Deleted node cannot receive legacy media references')

    def add_media_reference(self, owner_type, owner_id, asset_key):
        self.initialize()
        self.assert_storage_writable()
        owner_type, owner_id, asset_key = (str(value or '').strip() for value in (owner_type, owner_id, asset_key))
        if not owner_type or not owner_id or not asset_key:
            raise StorageError('Media asset reference owner and asset key are required')
        if owner_type == 'workflow-undo':
            raise StorageError('Undo snapshots cannot own Media assets')
        with self._lock, self._connect() as db:
            db.execute('BEGIN IMMEDIATE')
            self._assert_legacy_workflow_owner_alive(db, owner_type, owner_id)
            self._restore_before_reference(db, asset_key)
            if not db.execute('SELECT 1 FROM assets WHERE asset_key=?', (asset_key,)).fetchone():
                raise StorageError('Media asset does not exist')
            db.execute('''
                INSERT OR IGNORE INTO media_asset_refs(owner_type, owner_id, asset_key, created_at)
                VALUES(?, ?, ?, ?)
            ''', (owner_type, owner_id, asset_key, int(time.time() * 1000)))
        return self.get_asset_info(asset_key)

    def _published_operation_asset(self, db, guard, operation_id, asset_key):
        try:
            identity = json.loads(operation_id)
        except ValueError:
            return False
        if (not isinstance(identity, list) or len(identity) != 3 or identity[0] != guard.get('workflowId')
                or not isinstance(identity[1], str) or not asset_key):
            return False
        # A file may carry stale temporary owners. Only the matching consumer's
        # committed, ordered manifest proves that it now protects this asset.
        rows = db.execute('''
            SELECT intent.target_digest, item.asset_key
            FROM media_workflow_owner_lists intent
            JOIN media_asset_owners owner USING(workflow_id, owner_type, owner_id, document_revision)
            JOIN media_asset_owner_items item USING(workflow_id, owner_type, owner_id)
            WHERE intent.workflow_id=? AND intent.document_revision=? AND owner.tombstoned=0
              AND CASE WHEN intent.owner_type='prompt-agent-result' THEN 'prompt-agent-result:' || intent.owner_id
                       ELSE intent.owner_id END=?
            ORDER BY item.position
        ''', (identity[0], guard.get('documentRevision'), identity[1])).fetchall()
        keys = [row['asset_key'] for row in rows]
        return asset_key in keys and self._reference_list_digest(keys) == rows[0]['target_digest']

    def remove_media_reference(self, owner_type, owner_id, asset_key=None, *, workflow_guard=None):
        self.initialize()
        self.assert_storage_writable()
        owner_type, owner_id = str(owner_type), str(owner_id)
        with self._lock, self._connect() as db:
            db.execute('BEGIN IMMEDIATE')
            if workflow_guard is not None:
                # A release can arrive after a newer publication or an authority
                # change. Check the fence in the same transaction as the delete.
                if not isinstance(workflow_guard, dict) or owner_type != 'workflow-operation':
                    raise StorageError('Invalid Workflow media release')
                epoch = workflow_guard.get('storageEpoch')
                revision = db.execute('''SELECT document_revision, storage_epoch
                    FROM media_workflow_revisions WHERE workflow_id=?''',
                    (workflow_guard.get('workflowId'),)).fetchone()
                if (not revision or epoch != self._safety_status['storageEpoch']
                        or revision['storage_epoch'] != epoch
                        or revision['document_revision'] != workflow_guard.get('documentRevision')):
                    raise StorageError('Workflow revision or storage epoch changed')
                if not self._published_operation_asset(db, workflow_guard, owner_id, asset_key):
                    raise StorageError('Temporary asset does not match the published Workflow owner')
            query = 'DELETE FROM media_asset_refs WHERE owner_type=? AND owner_id=?'
            parameters = [owner_type, owner_id]
            if asset_key:
                query += ' AND asset_key=?'
                parameters.append(str(asset_key))
            history_column = {'history': 'asset_key', 'history-thumbnail': 'thumb_asset_key'}.get(owner_type)
            if history_column:
                # Compensation may arrive after a committed response was lost or
                # another update succeeded. Only the matching durable consumer
                # may keep this owner; another history ID cannot retain it.
                query += f''' AND NOT EXISTS (SELECT 1 FROM history
                    WHERE CAST(history.id AS TEXT)=media_asset_refs.owner_id
                    AND history.{history_column}=media_asset_refs.asset_key)'''
            db.execute(query, parameters)
            if owner_type == 'workflow-operation':
                if asset_key:
                    db.execute('DELETE FROM media_operation_owner_items WHERE owner_id=? AND asset_key=?',
                               (owner_id, str(asset_key)))
                else:
                    db.execute('DELETE FROM media_operation_owner_items WHERE owner_id=?', (owner_id,))
        return self.cleanup_unreferenced_media_assets()

    def get_media_owner_reference_list(self, workflow_id, owner_type, owner_id):
        self.initialize()
        with self._connect() as db:
            db.execute('BEGIN')
            owner = db.execute('''
                SELECT generation, document_revision, workflow_id, tombstoned
                FROM media_asset_owners WHERE workflow_id=? AND owner_type=? AND owner_id=?
            ''', (str(workflow_id), str(owner_type), str(owner_id))).fetchone()
            if not owner:
                return None
            asset_keys = [row[0] for row in db.execute('''
                SELECT asset_key FROM media_asset_owner_items
                WHERE workflow_id=? AND owner_type=? AND owner_id=? ORDER BY position
            ''', (str(workflow_id), str(owner_type), str(owner_id)))]
        return {
            'workflowId': owner['workflow_id'],
            'generation': owner['generation'],
            'documentRevision': owner['document_revision'],
            'tombstoned': bool(owner['tombstoned']),
            'assetKeys': asset_keys,
        }

    def list_media_owner_reference_lists(self, workflow_id):
        self.initialize()
        workflow_id = str(workflow_id)
        with self._connect() as db:
            db.execute('BEGIN')
            owners = {}
            for row in db.execute('''SELECT o.owner_type, o.owner_id, o.generation, o.document_revision,
                    o.tombstoned, i.asset_key FROM media_asset_owners o LEFT JOIN media_asset_owner_items i
                    USING (workflow_id, owner_type, owner_id) WHERE o.workflow_id=?
                    ORDER BY o.owner_type, o.owner_id, i.position''', (workflow_id,)):
                identity = row['owner_type'], row['owner_id']
                if identity not in owners:
                    owners[identity] = {'workflowId': workflow_id, 'ownerType': identity[0], 'ownerId': identity[1],
                        'generation': row['generation'], 'documentRevision': row['document_revision'],
                        'tombstoned': bool(row['tombstoned']), 'assetKeys': []}
                if row['asset_key'] is not None:
                    owners[identity]['assetKeys'].append(row['asset_key'])
            # A legacy node may be deleted before its first formal save. Include
            # its exact, unambiguous identity so the normal save protocol can
            # commit a tombstone instead of leaving an undiscoverable alias.
            legacy = []
            if workflow_id and ':' not in workflow_id and workflow_id != 'owner':
                prefix = workflow_id + ':'
                legacy = db.execute('''SELECT DISTINCT owner_type, substr(owner_id, ?) AS node_id
                    FROM media_asset_refs WHERE owner_type IN ('workflow-node', 'workflow-import')
                        AND substr(owner_id, 1, ?)=? AND length(owner_id)>?
                        AND instr(substr(owner_id, ?), ':')=0''',
                                    (len(prefix) + 1, len(prefix), prefix, len(prefix), len(prefix) + 1)).fetchall()
        result = list(owners.values())
        result.extend({'workflowId': workflow_id, 'ownerType': owner['owner_type'], 'ownerId': owner['node_id'],
                       'generation': 0, 'documentRevision': 0, 'tombstoned': False, 'assetKeys': []}
                      for owner in legacy if (owner['owner_type'], owner['node_id']) not in owners)
        return result

    @staticmethod
    def _reference_list_digest(asset_keys):
        return hashlib.sha256(
            json.dumps(list(asset_keys), ensure_ascii=False, separators=(',', ':')).encode('utf-8')
        ).hexdigest()

    def record_media_workflow_revision(self, workflow_id, document_revision, storage_epoch,
                                       owner_reference_lists):
        self.initialize()
        self.assert_storage_writable()
        workflow_id = str(workflow_id or '').strip()
        if not workflow_id or str(storage_epoch) != str(self._safety_status['storageEpoch']):
            raise StorageError('Current workflow identity and storage epoch are required')
        revision = int(document_revision)
        manifests = []
        for item in owner_reference_lists or []:
            owner_type = str(item.get('ownerType') or '').strip()
            owner_id = str(item.get('ownerId') or '').strip()
            keys = [str(key or '').strip() for key in (item.get('assetKeys') or [])]
            if not owner_type or not owner_id or any(not key for key in keys):
                raise StorageError('Workflow Media asset manifest is invalid')
            if owner_type == 'workflow-undo':
                raise StorageError('Undo snapshots cannot own Media assets')
            manifests.append((owner_type, owner_id, self._reference_list_digest(keys)))
        with self._lock, self._connect() as db:
            db.execute('BEGIN IMMEDIATE')
            if db.execute('SELECT 1 FROM meta WHERE key=?',
                          (f'media_workflow_tombstone:{workflow_id}',)).fetchone():
                raise StorageError('Deleted Workflow identity cannot receive media revisions')
            if storage_epoch != self._safety_status['storageEpoch']:
                raise StorageError('Workflow storage epoch changed')
            current = db.execute('SELECT document_revision, storage_epoch FROM media_workflow_revisions WHERE workflow_id=?',
                                 (workflow_id,)).fetchone()
            if current and revision < current['document_revision']:
                raise StorageError('Workflow document revision cannot move backwards')
            if current and revision == current['document_revision']:
                existing = {
                    (row['owner_type'], row['owner_id'], row['target_digest'])
                    for row in db.execute('''SELECT owner_type, owner_id, target_digest
                        FROM media_workflow_owner_lists
                        WHERE workflow_id=? AND document_revision=?''', (workflow_id, revision))
                }
                if existing == set(manifests) and current['storage_epoch'] == storage_epoch:
                    return revision
                # Earlier integrity scans could replace this index with a list
                # of nonempty references. Restore it only when the entire request
                # independently matches the completed journal and current owners.
                committed = {tuple(row) for row in db.execute('''
                    SELECT t.owner_type, t.owner_id, t.target_digest FROM media_asset_transitions t
                    JOIN media_asset_owners o USING(workflow_id, owner_type, owner_id, document_revision)
                    WHERE t.workflow_id=? AND t.document_revision=? AND t.storage_epoch=?
                        AND t.status='completed' AND t.result_generation=o.generation
                        AND o.tombstoned=(t.intent='delete')''', (workflow_id, revision, storage_epoch))}
                if (not committed or current['storage_epoch'] != storage_epoch or committed != set(manifests)
                        or {row[:2] for row in existing} - {row[:2] for row in committed}):
                    raise StorageError('Workflow document revision is already bound to different media references')
            db.execute('''INSERT INTO media_workflow_revisions(workflow_id, document_revision, storage_epoch, updated_at)
                VALUES(?, ?, ?, ?) ON CONFLICT(workflow_id) DO UPDATE SET
                    document_revision=excluded.document_revision, storage_epoch=excluded.storage_epoch,
                    updated_at=CASE WHEN excluded.document_revision > media_workflow_revisions.document_revision
                        THEN excluded.updated_at ELSE media_workflow_revisions.updated_at END''',
                (workflow_id, revision, str(storage_epoch), int(time.time() * 1000)))
            db.execute('DELETE FROM media_workflow_owner_lists WHERE workflow_id=?', (workflow_id,))
            db.executemany('''INSERT INTO media_workflow_owner_lists(
                    workflow_id, document_revision, owner_type, owner_id, target_digest
                ) VALUES(?, ?, ?, ?, ?)''', [
                    (workflow_id, revision, owner_type, owner_id, digest)
                    for owner_type, owner_id, digest in manifests
                ])
        return revision

    @staticmethod
    def _formal_reference_owner_id(workflow_id, owner_type, owner_id):
        identity = json.dumps([workflow_id, owner_type, owner_id], ensure_ascii=False, separators=(',', ':'))
        return f'owner:{hashlib.sha256(identity.encode("utf-8")).hexdigest()}'

    def _release_replaced_legacy_node_references(self, db, identity, cutoff=None):
        """Retire only the unambiguous alias of a committed formal node owner.

        Old migration/copy code also registered ``workflow:node``. Those rows
        are not removed by replacing the hashed formal owner. Never use a
        workflow prefix or an asset key alone: other consumers can share both.
        """
        workflow_id, owner_type, owner_id = identity
        if (owner_type not in {'workflow-node', 'workflow-import'}
                or workflow_id == 'owner' or ':' in workflow_id or ':' in owner_id):
            return 0
        alias = f'{workflow_id}:{owner_id}'
        # Inline-only migrations may survive a restart with just the canonical
        # keys in the file. Retire their staging refs once these exact keys
        # belong to this node, including repeated output positions.
        db.execute('''DELETE FROM media_asset_refs WHERE owner_type='workflow-migration' AND owner_id=?
            AND (? IS NULL OR created_at<=?) AND asset_key IN (SELECT asset_key FROM media_asset_owner_items
                WHERE workflow_id=? AND owner_type=? AND owner_id=?)''', ('migration:' + alias, cutoff, cutoff, *identity))
        rows = db.execute('''SELECT asset_key FROM media_asset_refs
            WHERE owner_type=? AND owner_id=? AND (? IS NULL OR created_at<=?)''',
                          (owner_type, alias, cutoff, cutoff)).fetchall()
        now = int(time.time() * 1000)
        for row in rows:
            db.execute('''INSERT OR IGNORE INTO media_gc_candidate_provenance(asset_key, workflow_id, observed_at)
                SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM media_asset_owner_items
                    WHERE workflow_id=? AND owner_type=? AND owner_id=? AND asset_key=?)''',
                       (row['asset_key'], workflow_id, now, *identity, row['asset_key']))
            db.execute('DELETE FROM media_asset_refs WHERE owner_type=? AND owner_id=? AND asset_key=?',
                       (owner_type, alias, row['asset_key']))
        return len(rows)

    def release_deleted_node_legacy_references(self):
        """Repair old aliases left after an already completed node deletion.

        Tombstones and the current durable manifest establish deletion; an
        unfinished restore keeps its protection. Physical collection still
        goes through the existing storage safety and shared-owner checks.
        """
        self.initialize()
        self.assert_storage_writable()
        with self._lock, self._connect() as db:
            db.execute('BEGIN IMMEDIATE')
            owners = db.execute('''SELECT o.workflow_id, o.owner_type, o.owner_id
                FROM media_asset_owners o
                WHERE o.tombstoned=1 AND o.owner_type IN ('workflow-node', 'workflow-import')
                    AND EXISTS (SELECT 1 FROM media_asset_refs r WHERE r.owner_type=o.owner_type
                        AND r.owner_id=o.workflow_id || ':' || o.owner_id)
                    AND NOT EXISTS (SELECT 1 FROM media_asset_owner_items i WHERE i.workflow_id=o.workflow_id
                        AND i.owner_type=o.owner_type AND i.owner_id=o.owner_id)
                    AND NOT EXISTS (SELECT 1 FROM media_workflow_owner_lists m WHERE m.workflow_id=o.workflow_id
                        AND m.owner_type=o.owner_type AND m.owner_id=o.owner_id AND m.target_digest<>?)
                    AND NOT EXISTS (SELECT 1 FROM media_asset_transitions t WHERE t.workflow_id=o.workflow_id
                        AND t.owner_type=o.owner_type AND t.owner_id=o.owner_id
                        AND t.status NOT IN ('completed', 'superseded', 'stale', 'cancelled'))''',
                                (self._reference_list_digest([]),)).fetchall()
            return sum(self._release_replaced_legacy_node_references(db, tuple(owner)) for owner in owners)

    def _finish_promoted_media_transition(self, db, transition):
        identity = (transition['workflow_id'], transition['owner_type'], transition['owner_id'])
        owner = db.execute('''SELECT * FROM media_asset_owners
            WHERE workflow_id=? AND owner_type=? AND owner_id=?''', identity).fetchone()
        manifest = db.execute('''SELECT lists.target_digest, revisions.storage_epoch,
                revisions.document_revision FROM media_workflow_owner_lists AS lists
            JOIN media_workflow_revisions AS revisions ON lists.workflow_id=revisions.workflow_id
            WHERE lists.workflow_id=? AND lists.owner_type=? AND lists.owner_id=?
                AND lists.document_revision=revisions.document_revision''', identity).fetchone()
        keys = [row[0] for row in db.execute('''SELECT asset_key FROM media_asset_owner_items
            WHERE workflow_id=? AND owner_type=? AND owner_id=? ORDER BY position''', identity)]
        expects_tombstone = transition['intent'] == 'delete'
        if (not owner or bool(owner['tombstoned']) != expects_tombstone or not manifest
                or owner['generation'] != transition['result_generation']
                or owner['document_revision'] != transition['document_revision']
                or manifest['document_revision'] != transition['document_revision']
                or manifest['storage_epoch'] != transition['storage_epoch']
                or str(self._safety_status['storageEpoch']) != transition['storage_epoch']
                or manifest['target_digest'] != transition['target_digest']
                or self._reference_list_digest(keys) != transition['target_digest']):
            return {'status': 'needs-reconciliation', 'generation': transition['result_generation']}
        reference_owner_id = self._formal_reference_owner_id(*identity)
        now = int(time.time() * 1000)
        db.executemany('''INSERT OR IGNORE INTO media_asset_refs(owner_type, owner_id, asset_key, created_at)
            VALUES(?, ?, ?, ?)''', [(identity[1], reference_owner_id, key, now) for key in set(keys)])
        db.execute('''INSERT OR IGNORE INTO media_gc_candidate_provenance(asset_key, workflow_id, observed_at)
            SELECT asset_key, ?, ? FROM media_asset_refs WHERE owner_type=? AND owner_id=?
            AND asset_key NOT IN (SELECT asset_key FROM media_asset_owner_items
                WHERE workflow_id=? AND owner_type=? AND owner_id=?)''',
            (identity[0], now, identity[1], reference_owner_id, *identity))
        db.execute('''DELETE FROM media_asset_refs WHERE owner_type=? AND owner_id=?
            AND asset_key NOT IN (SELECT asset_key FROM media_asset_owner_items
                WHERE workflow_id=? AND owner_type=? AND owner_id=?)''',
            (identity[1], reference_owner_id, *identity))
        self._release_replaced_legacy_node_references(db, identity, transition['created_at'])
        transition_owner_id = 'transition:' + hashlib.sha256(transition['idempotency_key'].encode('utf-8')).hexdigest()
        db.execute("DELETE FROM media_asset_refs WHERE owner_type='media-transition' AND owner_id=?",
                   (transition_owner_id,))
        db.execute("UPDATE media_asset_transitions SET status='completed' WHERE idempotency_key=?",
                   (transition['idempotency_key'],))
        self._collect_released_workflow_assets(db, identity[0])
        return {'status': 'already-committed', 'generation': transition['result_generation']}

    def _replay_media_transition(self, db, transition):
        status = transition['status']
        if status == 'prepared':
            return None
        if status == 'completed':
            return {'status': 'already-committed', 'generation': transition['result_generation']}
        if (status in {'owner-promoted', 'old-references-released', 'needs-reconciliation'}
                and transition['result_generation'] is not None):
            return self._finish_promoted_media_transition(db, transition)
        return {'status': status, 'generation': transition['result_generation']}

    def recover_media_owner_transitions(self, limit=100, after_cursor=''):
        """Replay a bounded page of durable intents; uncertain records retain their protection."""
        self.initialize()
        if self._read_schema_version() != SCHEMA_VERSION:
            return {'completed': 0, 'unresolved': 1, 'nextCursor': ''}
        limit = min(100, max(1, int(limit)))
        with self._connect() as db:
            pending = db.execute('''SELECT * FROM media_asset_transitions
                WHERE status IN ('prepared', 'owner-promoted', 'old-references-released', 'needs-reconciliation')
                AND idempotency_key>? ORDER BY idempotency_key LIMIT ?''', (after_cursor, limit)).fetchall()
        result = {'completed': 0, 'unresolved': 0, 'nextCursor': ''}
        for transition in pending:
            result['nextCursor'] = transition['idempotency_key']
            try:
                payload = json.loads(self.get_meta(f"media_transition_target:{transition['idempotency_key']}", '{}'))
                if payload.get('version') != 1 or not isinstance(payload.get('assetKeys'), list):
                    result['unresolved'] += 1
                    continue
                outcome = self.replace_media_owner_references(
                    workflow_id=transition['workflow_id'], owner_type=transition['owner_type'],
                    owner_id=transition['owner_id'], operation_id=transition['operation_id'],
                    intent=transition['intent'],
                    idempotency_key=transition['idempotency_key'], expected_generation=transition['expected_generation'],
                    document_revision=transition['document_revision'], storage_epoch=transition['storage_epoch'],
                    asset_keys=payload['assetKeys'],
                )
                if outcome['status'] in {'committed', 'already-committed', 'superseded'}:
                    result['completed'] += 1
                else:
                    result['unresolved'] += 1
            except (StorageError, ValueError, TypeError, AttributeError):
                result['unresolved'] += 1
        return result

    def _recover_snapshot_restores(self, workflow_id, revision, workflow):
        """Older named restores saved the graph without the matching undo transition."""
        with self._connect() as db:
            candidates = db.execute('''
                SELECT o.owner_type, o.owner_id, o.generation, o.updated_at AS deleted_at,
                       m.target_digest, r.storage_epoch, r.updated_at AS saved_at
                FROM media_workflow_owner_lists m
                JOIN media_workflow_revisions r USING (workflow_id, document_revision)
                JOIN media_asset_owners o USING (workflow_id, owner_type, owner_id)
                WHERE m.workflow_id=? AND m.document_revision=? AND o.tombstoned=1
                  AND o.document_revision < m.document_revision
            ''', (workflow_id, revision)).fetchall()
            if not candidates:
                return
            # Require both the original node and a later pre-restore safety snapshot
            # without it. A reused node id alone never authorizes resurrection.
            snapshots = []
            for row in db.execute('''SELECT kind, created_at, record FROM workflow_snapshots
                                     WHERE workflow_id=? ORDER BY created_at''', (workflow_id,)):
                nodes = json.loads(row['record']).get('document', {}).get('nodes', [])
                snapshots.append((row['kind'], row['created_at'] // 1000000,
                                  {n.get('id'): n.get('type') for n in nodes}))
        live = {n.get('id'): n for n in workflow.get('nodes', [])}
        for row in candidates:
            kind, node_id = row['owner_type'], row['owner_id']
            node = live.get(node_id)
            if not node or not node.get('type'):
                continue
            if kind != ('workflow-import' if node['type'] == 'ImageImport' else 'workflow-node'):
                continue
            keys = self._workflow_node_owned_keys(node)
            if self._reference_list_digest(keys) != row['target_digest']:
                continue
            if not any(at <= row['deleted_at'] and nodes.get(node_id) == node['type']
                       for _, at, nodes in snapshots):
                continue
            if not any(k == 'auto_safety' and row['deleted_at'] <= at <= row['saved_at']
                       and node_id not in nodes for k, at, nodes in snapshots):
                continue
            self.replace_media_owner_references(
                workflow_id=workflow_id, owner_type=kind, owner_id=node_id,
                operation_id=f'workflow-undo:{revision}',
                idempotency_key=f'{workflow_id}:workflow-undo:{revision}:{kind}:{node_id}',
                expected_generation=row['generation'], document_revision=revision,
                storage_epoch=row['storage_epoch'], asset_keys=keys, intent='undo')

    def _workflow_recovery_consumers(self, workflow):
        for node in self._workflow_media_consumers(workflow):
            node_id = str(node.get('id') or '').strip()
            data = node.get('data') if isinstance(node.get('data'), dict) else {}
            keys = self._workflow_node_owned_keys(node)
            if not node_id or (node.get('type') not in MEDIA_OWNER_NODE_TYPES and node.get('type') != 'PromptAgentResult' and not keys):
                continue
            owner_type = ('prompt-agent-result' if node.get('type') == 'PromptAgentResult'
                          else 'workflow-import' if node.get('type') == 'ImageImport' else 'workflow-node')
            yield node, (owner_type, node_id), keys, data.get('mediaOwnershipTemporaryOwners') or []

    def commit_workflow_media_owners(self, workflow, epoch, owner_lists):
        """Publish one manifest and replay the same per-owner operations as the editor."""
        workflow_id = workflow['workflowId']
        revision = workflow['mediaOwnershipRevision']
        self.record_media_workflow_revision(workflow_id, revision, epoch, owner_lists)
        restores = {marker['ownerId']: marker['intent'] for marker in workflow.get('mediaOwnershipRestoreOwnerIds') or []
                    if isinstance(marker, dict) and isinstance(marker.get('ownerId'), str)
                    and marker.get('documentRevision') == revision and marker.get('intent') in ('undo', 'redo')}
        for owner in owner_lists:
            kind, node_id = owner['ownerType'], owner['ownerId']
            current = self.get_media_owner_reference_list(workflow_id, kind, node_id) or {}
            same_revision = current.get('documentRevision') == revision
            intent = 'delete' if owner.get('deleted') else 'save'
            if intent == 'save' and (current.get('tombstoned') or same_revision):
                intent = restores.get(f'{kind}:{node_id}', intent)
            operation = f'workflow-{intent}:{revision}'
            result = self.replace_media_owner_references(
                workflow_id=workflow_id, owner_type=kind, owner_id=node_id, operation_id=operation,
                idempotency_key=f'{workflow_id}:{operation}:{kind}:{node_id}',
                expected_generation=max(0, current.get('generation', 0) - int(same_revision)),
                document_revision=revision, storage_epoch=epoch, asset_keys=owner['assetKeys'], intent=intent)
            if result['status'] not in ('committed', 'already-committed'):
                return False
        return True

    @staticmethod
    def _workflow_operation_keys(workflow_id, identity, node, keys, temporary):
        owner_type, node_id = identity
        owned_keys = set(keys)
        temporary_keys = temporary.get('assetKeys') if isinstance(temporary, dict) else None
        # One commerce run may materialize a subset of the images retained by the document.
        commerce_subset = (node.get('type') == 'ECommerceImageSet' and isinstance(temporary_keys, list)
                           and bool(temporary_keys) and all(isinstance(key, str) and key in owned_keys
                                                           for key in temporary_keys))
        if temporary_keys != keys and not commerce_subset:
            return None
        try:
            identity = json.loads(str(temporary.get('ownerId') or ''))
        except ValueError:
            return None
        consumer_id = f'prompt-agent-result:{node_id}' if owner_type == 'prompt-agent-result' else node_id
        if not isinstance(identity, list) or identity[:2] != [workflow_id, consumer_id] or len(identity) != 3:
            return None
        return temporary_keys

    def workflow_media_protected(self, workflow):
        """Read-only proof that the saved revision can survive closing its editor view."""
        self.initialize()
        workflow_id = workflow.get('workflowId')
        revision = workflow.get('mediaOwnershipRevision')
        epoch = self._published_storage_epoch(workflow)
        if not workflow_id or type(revision) is not int or revision < 1 or not epoch:
            return False
        with self._lock, self._connect() as db:
            db.execute('BEGIN')
            if epoch != self._safety_status.get('storageEpoch'):
                return False
            version = db.execute('''SELECT document_revision, storage_epoch
                FROM media_workflow_revisions WHERE workflow_id=?''', (workflow_id,)).fetchone()
            if not version or tuple(version) != (revision, epoch):
                return False
            for node, identity, keys, operations in self._workflow_recovery_consumers(workflow):
                if not keys:
                    continue
                owner = (workflow_id, *identity)
                target = db.execute('''SELECT target_digest FROM media_workflow_owner_lists
                    WHERE workflow_id=? AND owner_type=? AND owner_id=? AND document_revision=?''',
                                    (*owner, revision)).fetchone()
                if not target or target[0] != self._reference_list_digest(keys):
                    return False
                if any(not self.get_asset(key, read_body=False) for key in set(keys)):
                    return False
                committed = [row[0] for row in db.execute('''SELECT i.asset_key FROM media_asset_owner_items i
                    JOIN media_asset_owners o USING(workflow_id, owner_type, owner_id)
                    WHERE workflow_id=? AND owner_type=? AND owner_id=? AND o.document_revision=?
                    AND o.tombstoned=0 ORDER BY position''', (*owner, revision))]
                if committed == keys:
                    continue
                # The exact operation must still be both restart-recoverable and protected from cleanup.
                protected = set()
                for operation in operations:
                    expected = self._workflow_operation_keys(workflow_id, identity, node, keys, operation)
                    if not expected:
                        continue
                    durable = [row[0] for row in db.execute('''SELECT i.asset_key FROM media_operation_owner_items i
                        JOIN media_asset_refs r ON r.owner_id=i.owner_id AND r.asset_key=i.asset_key
                        WHERE i.owner_id=? AND i.storage_epoch=? AND r.owner_type='workflow-operation'
                        ORDER BY i.position''', (operation['ownerId'], epoch))]
                    if durable == expected:
                        protected.update(durable)
                if not protected.issuperset(keys):
                    return False
            return True

    def _published_storage_epoch(self, workflow):
        epoch = workflow.get('mediaOwnershipStorageEpoch')
        revision = workflow.get('mediaOwnershipRevision')
        if epoch or not revision or workflow.get('canvasMcpWriteRevision') != revision:
            return epoch
        # Earlier MCP publications omitted the epoch from JSON. Their exact
        # revision must already be bound by this store before it can be replayed.
        with self._connect() as db:
            saved = db.execute('''SELECT storage_epoch FROM media_workflow_revisions
                WHERE workflow_id=? AND document_revision=?''', (workflow['workflowId'], revision)).fetchone()
        return saved[0] if saved else None

    def recover_workflow_operation_owners(self, workflows):
        """Promote operation owners proven by durable workflow documents; retain all uncertain owners."""
        self.initialize()
        result = {'completed': 0, 'unresolved': 0}
        identities = Counter(w.get('workflowId') for w in workflows or []
                             if isinstance(w, dict) and isinstance(w.get('workflowId'), str))
        for workflow in workflows or []:
            try:
                workflow_id = str(workflow.get('workflowId') or '').strip()
                revision = int(workflow.get('mediaOwnershipRevision') or 0)
                if not workflow_id or revision < 1 or identities[workflow_id] != 1:
                    continue
                published_epoch = self._published_storage_epoch(workflow)
                owner_lists = []
                recoverable = []
                for node, identity, keys, operations in self._workflow_recovery_consumers(workflow):
                    owner_type, node_id = identity
                    owner_lists.append({'ownerType': owner_type, 'ownerId': node_id, 'assetKeys': keys})
                    for temporary in operations:
                        temporary_keys = self._workflow_operation_keys(workflow_id, identity, node, keys, temporary)
                        if temporary_keys is None:
                            result['unresolved'] += 1
                            continue
                        with self._connect() as operation_db:
                            epochs = {row[0] for row in operation_db.execute(
                                'SELECT storage_epoch FROM media_operation_owner_items WHERE owner_id=?',
                                (temporary['ownerId'],))}
                        if not epochs and published_epoch:
                            # An immutable document can mention a staging operation
                            # already released by the successful foreground commit.
                            continue
                        if len(epochs) != 1:
                            result['unresolved'] += 1
                            continue
                        recoverable.append((owner_type, node_id, temporary['ownerId'], temporary_keys, epochs.pop()))
                if not recoverable and not published_epoch:
                    self._recover_snapshot_restores(workflow_id, revision, workflow)
                    continue
                epoch = str(self.get_storage_safety_status()['storageEpoch'])
                if ((published_epoch and published_epoch != epoch)
                        or any(operation_epoch != epoch for *_, operation_epoch in recoverable)):
                    result['unresolved'] += max(1, len(recoverable))
                    continue
                self._recover_snapshot_restores(workflow_id, revision, workflow)
                live_owners = {(owner['ownerType'], owner['ownerId']) for owner in owner_lists}
                for previous in self.list_media_owner_reference_lists(workflow_id):
                    identity = (previous['ownerType'], previous['ownerId'])
                    if identity not in live_owners and (not previous['tombstoned'] or previous['documentRevision'] == revision):
                        owner_lists.append({'ownerType': identity[0], 'ownerId': identity[1],
                                            'assetKeys': [], 'deleted': True})
                if not self.commit_workflow_media_owners(workflow, epoch, owner_lists):
                    result['unresolved'] += 1
                    continue
                release_guard = {'workflowId': workflow_id, 'documentRevision': revision, 'storageEpoch': epoch}
                for temporary_owner in recoverable:
                    for key in dict.fromkeys(temporary_owner[3]):
                        self.remove_media_reference('workflow-operation', temporary_owner[2], key, workflow_guard=release_guard)
                result['completed'] += len(owner_lists)
            except (StorageError, ValueError, TypeError, AttributeError, json.JSONDecodeError):
                result['unresolved'] += 1
        return result

    def transition_media_owner(self, request):
        """Translate the ownership intent contract onto the durable transition journal."""
        if not isinstance(request, dict) or 'previousAssetKeys' in request:
            return {'status': 'rejected', 'reason': 'invalid-intent'}
        owner = request.get('owner')
        if not isinstance(owner, dict) or owner.get('ownerType') not in ('workflow-node', 'workflow-import', 'prompt-agent-result'):
            return {'status': 'rejected', 'reason': 'persistent-owner-required'}
        required = (request.get('workflowId'), request.get('operationId'), owner.get('ownerId'), request.get('storageEpoch'))
        revision, document_revision = request.get('expectedOwnerRevision'), request.get('documentRevision')
        keys = request.get('nextAssetKeys')
        if (any(not isinstance(value, str) or not value.strip() for value in required)
                or type(revision) is not int or revision < 0
                or type(document_revision) is not int or document_revision < 1
                or not isinstance(keys, list)
                or any(not isinstance(key, str) or not key.startswith('media:') for key in keys)):
            return {'status': 'rejected', 'reason': 'invalid-intent'}
        self.initialize()
        if str(request['storageEpoch']) != str(self._safety_status['storageEpoch']):
            return {'status': 'stale-epoch'}
        identity = json.dumps([request['workflowId'], owner['ownerType'], owner['ownerId'], request['operationId']], separators=(',', ':'))
        try:
            result = self.replace_media_owner_references(
                workflow_id=request['workflowId'], owner_type=owner['ownerType'], owner_id=owner['ownerId'],
                operation_id=request['operationId'], idempotency_key=identity,
                expected_generation=revision, document_revision=document_revision,
                storage_epoch=request['storageEpoch'], asset_keys=keys, intent=request.get('intent', 'save'),
            )
        except StorageError:
            return {'status': 'rejected', 'reason': 'transition-rejected'}
        except (OSError, sqlite3.Error):
            return {'status': 'retryable', 'reason': 'storage-unavailable'}
        status = {'stale': 'conflict', 'cancelled': 'rejected'}.get(result.get('status'), result.get('status'))
        if status not in ('committed', 'already-committed', 'conflict', 'stale-epoch', 'retryable', 'needs-reconciliation', 'rejected'):
            status = 'retryable'
        return {**result, 'status': status}

    def replace_media_owner_references(self, *, workflow_id, owner_type, owner_id,
                                       operation_id, idempotency_key, expected_generation,
                                       document_revision, storage_epoch, asset_keys, intent='save', cancelled=False):
        self.initialize()
        self.assert_storage_writable()
        workflow_id, owner_type, owner_id, operation_id, idempotency_key = (
            str(value or '').strip() for value in
            (workflow_id, owner_type, owner_id, operation_id, idempotency_key)
        )
        keys = [str(key or '').strip() for key in (asset_keys or [])]
        intent = str(intent or '').strip()
        if not all((workflow_id, owner_type, owner_id, operation_id, idempotency_key)) or any(not key for key in keys):
            raise StorageError('Complete Media asset owner transition identity is required')
        if owner_type == 'workflow-undo':
            raise StorageError('Undo snapshots cannot own Media assets')
        if intent not in MEDIA_TRANSITION_INTENTS:
            raise StorageError('Unknown Media asset owner transition intent')
        expected_generation = int(expected_generation)
        document_revision = int(document_revision)
        deleting_consumer = intent == 'delete'
        restoring_consumer = intent in ('undo', 'redo')
        if deleting_consumer and keys:
            raise StorageError('A consumer deletion transition must have an empty reference list')
        now = int(time.time() * 1000)
        target_digest = self._reference_list_digest(keys)
        with self._lock, self._connect() as db:
            db.execute('BEGIN IMMEDIATE')
            transition = db.execute('''SELECT * FROM media_asset_transitions
                WHERE idempotency_key=?''', (idempotency_key,)).fetchone()
            if transition:
                binding = (
                    workflow_id, owner_type, owner_id, operation_id, intent, target_digest,
                    expected_generation, document_revision, str(storage_epoch),
                )
                persisted_binding = tuple(transition[key] for key in (
                    'workflow_id', 'owner_type', 'owner_id', 'operation_id', 'intent', 'target_digest',
                    'expected_generation', 'document_revision', 'storage_epoch',
                ))
                if binding != persisted_binding:
                    raise StorageError('Idempotency key is already bound to different transition content')
                if transition['status'] == 'needs-reconciliation' and transition['result_generation'] is None:
                    # No promotion took place. Recheck the epoch, current target
                    # and asset availability just as on the original attempt.
                    if storage_epoch == self._safety_status['storageEpoch'] and db.execute('''
                        SELECT 1 FROM media_workflow_revisions
                        WHERE workflow_id=? AND document_revision>? AND storage_epoch=?
                        UNION ALL SELECT 1 FROM meta WHERE key=?''',
                        (workflow_id, document_revision, storage_epoch, f'media_workflow_tombstone:{workflow_id}')).fetchone():
                        db.execute("UPDATE media_asset_transitions SET status='superseded' WHERE idempotency_key=?",
                                   (idempotency_key,))
                        return {'status': 'superseded', 'generation': None}
                    db.execute("UPDATE media_asset_transitions SET status='prepared' WHERE idempotency_key=?",
                               (idempotency_key,))
                else:
                    replay = self._replay_media_transition(db, transition)
                    if replay is not None:
                        return replay
            else:
                db.execute('''INSERT INTO media_asset_transitions(
                        idempotency_key, workflow_id, owner_type, owner_id, operation_id, intent, target_digest,
                        expected_generation, document_revision, storage_epoch, status, result_generation, created_at
                    ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'prepared', NULL, ?)''',
                    (idempotency_key, workflow_id, owner_type, owner_id, operation_id, intent, target_digest,
                     expected_generation, document_revision, str(storage_epoch), now))
                db.execute('INSERT INTO meta(key, value) VALUES(?, ?)',
                           (f'media_transition_target:{idempotency_key}',
                            json.dumps({'version': 1, 'assetKeys': keys}, ensure_ascii=False)))
            owner = db.execute('''SELECT generation, document_revision, tombstoned FROM media_asset_owners
                WHERE workflow_id=? AND owner_type=? AND owner_id=?''',
                (workflow_id, owner_type, owner_id)).fetchone()
            generation = owner['generation'] if owner else 0
            workflow_revision = db.execute('''SELECT document_revision, storage_epoch
                FROM media_workflow_revisions WHERE workflow_id=?''', (workflow_id,)).fetchone()
            manifest = db.execute('''SELECT target_digest FROM media_workflow_owner_lists
                WHERE workflow_id=? AND document_revision=? AND owner_type=? AND owner_id=?''',
                (workflow_id, document_revision, owner_type, owner_id)).fetchone()
            stale = (
                str(storage_epoch) != str(self._safety_status['storageEpoch'])
                or not workflow_revision
                or workflow_revision['storage_epoch'] != str(storage_epoch)
                or workflow_revision['document_revision'] != document_revision
                or not manifest or manifest['target_digest'] != target_digest
                or generation != expected_generation
                or (owner and document_revision <= owner['document_revision'])
                or (owner and owner['tombstoned'] and not restoring_consumer)
            )
            if stale:
                db.execute("UPDATE media_asset_transitions SET status='stale', result_generation=? WHERE idempotency_key=?",
                           (generation, idempotency_key))
                return {'status': 'stale', 'generation': generation}
            if cancelled:
                db.execute("UPDATE media_asset_transitions SET status='cancelled' WHERE idempotency_key=?",
                           (idempotency_key,))
                return {'status': 'cancelled', 'generation': generation}
            missing = [key for key in set(keys) if not db.execute(
                'SELECT 1 FROM assets WHERE asset_key=?', (key,)
            ).fetchone()]
            if missing:
                db.execute("UPDATE media_asset_transitions SET status='needs-reconciliation' WHERE idempotency_key=?",
                           (idempotency_key,))
                return {'status': 'needs-reconciliation', 'generation': generation, 'reason': 'missing-asset'}
            for key in dict.fromkeys(keys):
                self._restore_before_reference(db, key)
            transition_owner_id = f'transition:{hashlib.sha256(idempotency_key.encode("utf-8")).hexdigest()}'
            db.executemany('''INSERT OR IGNORE INTO media_asset_refs(owner_type, owner_id, asset_key, created_at)
                VALUES('media-transition', ?, ?, ?)''', [
                    (transition_owner_id, key, now) for key in dict.fromkeys(keys)
                ])
        self._transition_fault_injector('new_owner_established')

        reference_owner_id = self._formal_reference_owner_id(workflow_id, owner_type, owner_id)
        with self._lock, self._connect() as db:
            db.execute('BEGIN IMMEDIATE')
            current_owner = db.execute('''SELECT generation, document_revision, tombstoned FROM media_asset_owners
                WHERE workflow_id=? AND owner_type=? AND owner_id=?''',
                (workflow_id, owner_type, owner_id)).fetchone()
            current_generation = current_owner['generation'] if current_owner else 0
            current_revision = db.execute('''SELECT document_revision, storage_epoch
                FROM media_workflow_revisions WHERE workflow_id=?''', (workflow_id,)).fetchone()
            current_manifest = db.execute('''SELECT target_digest FROM media_workflow_owner_lists
                WHERE workflow_id=? AND document_revision=? AND owner_type=? AND owner_id=?''',
                (workflow_id, document_revision, owner_type, owner_id)).fetchone()
            current_transition = db.execute('SELECT * FROM media_asset_transitions WHERE idempotency_key=?',
                                            (idempotency_key,)).fetchone()
            if current_transition:
                replay = self._replay_media_transition(db, current_transition)
                if replay is not None:
                    return replay
            if (current_generation != expected_generation or not current_revision
                    or current_revision['document_revision'] != document_revision
                    or current_revision['storage_epoch'] != str(storage_epoch)
                    or not current_manifest or current_manifest['target_digest'] != target_digest
                    or not current_transition or current_transition['status'] != 'prepared'
                    or (current_owner and current_owner['tombstoned'] and not restoring_consumer)):
                db.execute("UPDATE media_asset_transitions SET status='stale', result_generation=? WHERE idempotency_key=?",
                           (current_generation, idempotency_key))
                db.execute("DELETE FROM media_asset_refs WHERE owner_type='media-transition' AND owner_id=?",
                           (transition_owner_id,))
                return {'status': 'stale', 'generation': current_generation}
            old_keys = [row[0] for row in db.execute('''SELECT asset_key FROM media_asset_refs
                WHERE owner_type=? AND owner_id=?''', (owner_type, reference_owner_id))]
            next_generation = generation + 1
            db.execute('''INSERT INTO media_asset_owners(
                    owner_type, owner_id, workflow_id, generation, document_revision, tombstoned, updated_at
                ) VALUES(?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(workflow_id, owner_type, owner_id) DO UPDATE SET
                    generation=excluded.generation,
                    document_revision=excluded.document_revision, tombstoned=excluded.tombstoned,
                    updated_at=excluded.updated_at
            ''', (owner_type, owner_id, workflow_id, next_generation, document_revision,
                  1 if deleting_consumer else 0, now))
            db.execute('''DELETE FROM media_asset_owner_items
                WHERE workflow_id=? AND owner_type=? AND owner_id=?''',
                (workflow_id, owner_type, owner_id))
            db.executemany('''INSERT INTO media_asset_owner_items(
                    workflow_id, owner_type, owner_id, position, asset_key
                ) VALUES(?, ?, ?, ?, ?)''', [
                    (workflow_id, owner_type, owner_id, position, key) for position, key in enumerate(keys)
                ])
            db.executemany('''INSERT INTO media_asset_refs(owner_type, owner_id, asset_key, created_at)
                VALUES(?, ?, ?, ?) ON CONFLICT(owner_type, owner_id, asset_key) DO NOTHING''', [
                    (owner_type, reference_owner_id, key, now) for key in dict.fromkeys(keys)
                ])
            db.executemany('DELETE FROM media_gc_candidate_provenance WHERE asset_key=?',
                           [(key,) for key in dict.fromkeys(keys)])
            db.execute('''UPDATE media_asset_transitions
                SET status='owner-promoted', result_generation=? WHERE idempotency_key=?''',
                (next_generation, idempotency_key))
        self._transition_fault_injector('owner_promoted')

        target_set = set(keys)
        for old_key in old_keys:
            if old_key in target_set:
                continue
            with self._lock, self._connect() as db:
                db.execute('''INSERT OR IGNORE INTO media_gc_candidate_provenance(
                    asset_key, workflow_id, observed_at) VALUES(?, ?, ?)''',
                           (old_key, workflow_id, now))
                db.execute('''DELETE FROM media_asset_refs
                    WHERE owner_type=? AND owner_id=? AND asset_key=?
                    AND NOT EXISTS (
                        SELECT 1 FROM media_asset_owner_items
                        WHERE workflow_id=? AND owner_type=? AND owner_id=? AND asset_key=?
                    )''',
                    (owner_type, reference_owner_id, old_key,
                     workflow_id, owner_type, owner_id, old_key))
            self._transition_fault_injector('partial_old_reference_released')
        with self._lock, self._connect() as db:
            db.execute("UPDATE media_asset_transitions SET status='old-references-released' WHERE idempotency_key=?",
                       (idempotency_key,))
            db.execute("DELETE FROM media_asset_refs WHERE owner_type='media-transition' AND owner_id=?",
                       (transition_owner_id,))
            db.execute("UPDATE media_asset_transitions SET status='completed' WHERE idempotency_key=?",
                       (idempotency_key,))
            # A concurrent save may already have promoted a newer owner. In
            # that case its transition, not this older one, retires the alias.
            if db.execute('''SELECT 1 FROM media_asset_owners o
                JOIN media_workflow_revisions w ON w.workflow_id=o.workflow_id
                WHERE o.workflow_id=? AND o.owner_type=? AND o.owner_id=?
                    AND o.generation=? AND o.document_revision=?
                    AND w.document_revision=o.document_revision AND w.storage_epoch=?''',
                          (workflow_id, owner_type, owner_id, next_generation, document_revision, str(storage_epoch))).fetchone():
                self._release_replaced_legacy_node_references(
                    db, (workflow_id, owner_type, owner_id), now)
                self._collect_released_workflow_assets(db, workflow_id)
        return {'status': 'committed', 'generation': next_generation}

    def put_media_asset(self, body, mime_type, owner_type, owner_id):
        """Store one canonical Media asset and atomically attach an owner reference."""
        owner_type, owner_id = (str(value or '').strip() for value in (owner_type, owner_id))
        if not owner_type or not owner_id:
            raise StorageError('Media asset reference owner and asset key are required')
        if owner_type == 'workflow-undo':
            raise StorageError('Undo snapshots cannot own Media assets')
        if not isinstance(body, (bytes, bytearray)) or not body:
            raise StorageError('Asset body is empty')
        digest = hashlib.sha256(bytes(body)).hexdigest()
        asset_key = f'media:{digest}'
        self.initialize()
        self.assert_storage_writable()
        # A cache write may reclaim only assets with no durable owner first;
        # referenced results are never evicted to make room for another result.
        self.cleanup_unreferenced_media_assets()
        return self._put_asset(asset_key, body, mime_type, 'media', media_owner=(owner_type, owner_id))

    def put_media_asset_list(self, values, owner_type, owner_id):
        """Materialize one operation's complete ordered list and owner refs in one DB transaction."""
        owner_type, owner_id = (str(value or '').strip() for value in (owner_type, owner_id))
        if not owner_type or not owner_id or not isinstance(values, list) or not values:
            raise StorageError('Complete Media asset operation owner list is required')
        if owner_type == 'workflow-undo':
            raise StorageError('Undo snapshots cannot own Media assets')
        decoded = []
        for value in values:
            source = str(value or '')
            if not source.startswith('data:') or ',' not in source:
                raise StorageError('Invalid Media asset data URL')
            header, payload = source.split(',', 1)
            mime_type = header[5:].split(';', 1)[0] or 'application/octet-stream'
            try:
                if ';base64' in header.lower():
                    # Match browser atob for folded and unpadded data URLs. Never
                    # discard invalid alphabet characters or repair broken padding.
                    encoded = payload.encode('ascii').translate(None, b' \t\r\n\f')
                    if b'=' not in encoded and len(encoded) % 4 in (2, 3):
                        encoded += b'=' * (-len(encoded) % 4)
                    body = base64.b64decode(encoded, validate=True)
                else:
                    body = unquote_to_bytes(payload)
            except (ValueError, TypeError) as error:
                raise StorageError('Invalid Media asset data URL') from error
            if not body:
                raise StorageError('Asset body is empty')
            mime_type = _validate_asset_mime(body, mime_type)
            digest = hashlib.sha256(body).hexdigest()
            decoded.append((f'media:{digest}', body, mime_type, digest))
        self.initialize()
        self.assert_storage_writable()
        self.cleanup_unreferenced_media_assets()
        now = int(time.time() * 1000)
        with self._lock, self._connect() as db:
            db.execute('BEGIN IMMEDIATE')
            self._assert_legacy_workflow_owner_alive(db, owner_type, owner_id)
            existing_keys = [row[0] for row in db.execute('''SELECT asset_key
                FROM media_operation_owner_items WHERE owner_id=? ORDER BY position''', (owner_id,))]
            target_keys = [item[0] for item in decoded]
            for key in target_keys:
                self._restore_before_reference(db, key)
            if existing_keys:
                if existing_keys != target_keys:
                    raise StorageError('Media operation owner is already bound to a different ordered list')
                referenced_keys = {row[0] for row in db.execute('''SELECT asset_key FROM media_asset_refs
                    WHERE owner_type=? AND owner_id=?''', (owner_type, owner_id))}
                if referenced_keys != set(target_keys):
                    raise StorageError('Media operation owner requires reconciliation')
                return [self.get_asset_info(key) for key in target_keys]
            unique_paths = {self._asset_relative_path(digest, mime): len(body)
                            for _, body, mime, digest in decoded}
            additional_bytes = sum(size for path, size in unique_paths.items()
                                   if not db.execute('SELECT 1 FROM assets WHERE relative_path=?', (path,)).fetchone())
            if additional_bytes and self._media_cache_bytes(db) + additional_bytes > self.get_media_cache_limit():
                raise StorageError('Media cache limit reached; no unreferenced media asset could be reclaimed')
            for asset_key, body, mime_type, digest in decoded:
                relative_path = self._asset_relative_path(digest, mime_type)
                destination = os.path.join(self.assets_dir, *relative_path.split('/'))
                os.makedirs(os.path.dirname(destination), exist_ok=True)
                if not os.path.exists(destination):
                    fd, temporary_path = tempfile.mkstemp(prefix='asset-', dir=self.temp_dir)
                    try:
                        with os.fdopen(fd, 'wb') as output:
                            output.write(body)
                            output.flush()
                            os.fsync(output.fileno())
                        os.replace(temporary_path, destination)
                    finally:
                        if os.path.exists(temporary_path):
                            os.remove(temporary_path)
                db.execute('''INSERT INTO assets(asset_key, sha256, kind, mime_type, size_bytes, relative_path, created_at)
                    VALUES(?, ?, 'media', ?, ?, ?, ?) ON CONFLICT(asset_key) DO UPDATE SET
                    sha256=excluded.sha256, kind=excluded.kind, mime_type=excluded.mime_type,
                    size_bytes=excluded.size_bytes, relative_path=excluded.relative_path''',
                    (asset_key, digest, mime_type, len(body), relative_path, now))
            self._transition_fault_injector('media_materialized')
            db.executemany('''INSERT OR IGNORE INTO media_asset_refs(owner_type, owner_id, asset_key, created_at)
                VALUES(?, ?, ?, ?)''', [(owner_type, owner_id, key, now) for key, *_ in decoded])
            epoch = str(self._safety_status['storageEpoch'])
            db.executemany('''INSERT INTO media_operation_owner_items(owner_id, position, asset_key, storage_epoch)
                VALUES(?, ?, ?, ?)''', [(owner_id, position, item[0], epoch) for position, item in enumerate(decoded)])
        return [self.get_asset_info(key) for key, *_ in decoded]

    def cancel_media_operation_owner(self, owner_id):
        self.initialize()
        try:
            identity = json.loads(str(owner_id or ''))
        except (TypeError, ValueError, json.JSONDecodeError):
            identity = []
        if (not isinstance(identity, list) or len(identity) != 3
                or any(not str(value or '').strip() for value in identity)):
            raise StorageError('Invalid workflow operation owner identity')
        workflow_id = str(identity[0]).strip()
        with self._lock, self._connect() as db:
            db.execute('BEGIN IMMEDIATE')
            db.execute('''INSERT OR IGNORE INTO media_cancelled_operation_owners(owner_id, cancelled_at)
                VALUES(?, ?)''', (owner_id, int(time.time() * 1000)))
            db.execute('''INSERT OR IGNORE INTO media_gc_candidate_provenance(asset_key, workflow_id, observed_at)
                SELECT asset_key, ?, ? FROM media_asset_refs WHERE owner_type='workflow-operation' AND owner_id=?''',
                (workflow_id, int(time.time() * 1000), owner_id))
            db.execute('''DELETE FROM media_asset_refs
                WHERE owner_type='workflow-operation' AND owner_id=?''', (owner_id,))
            db.execute('DELETE FROM media_operation_owner_items WHERE owner_id=?', (owner_id,))
            self._collect_released_workflow_assets(db, workflow_id)
        return {'cancelled': True, 'workflowId': workflow_id}

    def cleanup_superseded_operation_owners(self, now_ms=None):
        """Release temporary writes superseded by a fully committed Workflow revision.

        A newer manifest alone is insufficient: all of its formal owner lists
        must match the committed target digests before older operations can be
        ruled out. The write transaction fences new references to a cancelled
        operation while the evidence is checked.
        """
        self.initialize()
        if not self._cache_reclamation_verified():
            return 0
        now = int(time.time() * 1000) if now_ms is None else int(now_ms)
        released = 0
        with self._lock, self._connect() as db:
            db.execute('BEGIN IMMEDIATE')
            if not self._cache_reclamation_verified():
                return 0
            operations_by_workflow = {}
            for row in db.execute('''SELECT owner_id, MAX(created_at) AS last_created_at
                    FROM media_asset_refs WHERE owner_type='workflow-operation'
                    GROUP BY owner_id'''):
                try:
                    identity = json.loads(row['owner_id'])
                except (TypeError, ValueError, json.JSONDecodeError):
                    continue
                if (not isinstance(identity, list) or len(identity) != 3
                        or any(not isinstance(part, str) or not part for part in identity)):
                    continue
                operations_by_workflow.setdefault(identity[0], []).append(row)
            if not operations_by_workflow:
                return 0
            revisions = db.execute('''SELECT workflow_id, document_revision, storage_epoch, updated_at
                FROM media_workflow_revisions''').fetchall()
            for revision in revisions:
                workflow_id = revision['workflow_id']
                operation_rows = operations_by_workflow.get(workflow_id, [])
                if not operation_rows:
                    continue
                if revision['storage_epoch'] != self._safety_status['storageEpoch']:
                    continue
                if db.execute('''SELECT 1 FROM media_asset_transitions
                    WHERE workflow_id=? AND status NOT IN ('completed','superseded','stale','cancelled')
                    LIMIT 1''', (workflow_id,)).fetchone():
                    continue
                manifests = db.execute('''SELECT owner_type, owner_id, target_digest
                    FROM media_workflow_owner_lists
                    WHERE workflow_id=? AND document_revision=?''',
                    (workflow_id, revision['document_revision'])).fetchall()
                committed = True
                for manifest in manifests:
                    identity = (workflow_id, manifest['owner_type'], manifest['owner_id'])
                    owner = db.execute('''SELECT document_revision, tombstoned, updated_at
                        FROM media_asset_owners
                        WHERE workflow_id=? AND owner_type=? AND owner_id=?''', identity).fetchone()
                    keys = [row[0] for row in db.execute('''SELECT asset_key
                        FROM media_asset_owner_items
                        WHERE workflow_id=? AND owner_type=? AND owner_id=? ORDER BY position''', identity)]
                    if (not owner or owner['document_revision'] != revision['document_revision']
                            or owner['updated_at'] < revision['updated_at']
                            or (owner['tombstoned'] and keys)
                            or self._reference_list_digest(keys) != manifest['target_digest']):
                        committed = False
                        break
                if not committed:
                    continue
                for row in operation_rows:
                    if (row['last_created_at'] >= revision['updated_at']
                            or row['last_created_at'] > now - MEDIA_OPERATION_OWNER_GRACE_MS):
                        continue
                    db.execute('''INSERT OR IGNORE INTO media_cancelled_operation_owners(owner_id, cancelled_at)
                        VALUES(?, ?)''', (row['owner_id'], now))
                    db.execute("DELETE FROM media_asset_refs WHERE owner_type='workflow-operation' AND owner_id=?",
                               (row['owner_id'],))
                    db.execute('DELETE FROM media_operation_owner_items WHERE owner_id=?', (row['owner_id'],))
                    released += 1
        return released

    def release_legacy_undo_media_references(self):
        """Undo snapshots are metadata only; drop references made by older clients."""
        self.initialize()
        self.assert_storage_writable()
        with self._connect() as db:
            if not db.execute("SELECT 1 FROM media_asset_refs WHERE owner_type='workflow-undo' LIMIT 1").fetchone():
                return 0
        with self._lock, self._connect() as db:
            db.execute('BEGIN IMMEDIATE')
            if not db.execute("SELECT 1 FROM media_asset_refs WHERE owner_type='workflow-undo' LIMIT 1").fetchone():
                return 0
            now = int(time.time() * 1000)
            # Preserve the workflow origin required by formal GC audits. Shared
            # media remains protected by any other surviving owner reference.
            db.execute('''INSERT OR IGNORE INTO media_gc_candidate_provenance(
                    asset_key, workflow_id, observed_at)
                SELECT DISTINCT ref.asset_key, workflow.workflow_id, ?
                FROM media_asset_refs ref JOIN media_workflow_revisions workflow
                    ON substr(ref.owner_id, 1, length(workflow.workflow_id) + 1)
                        = workflow.workflow_id || ':'
                WHERE ref.owner_type='workflow-undo' ''', (now,))
            return db.execute("DELETE FROM media_asset_refs WHERE owner_type='workflow-undo'").rowcount

    def cleanup_unreferenced_media_assets(self, max_count=None, older_than_ms=None):
        self.initialize()
        self.release_deleted_node_legacy_references()
        undo_owners_released = self.release_legacy_undo_media_references()
        with self._connect() as db:
            keys = [row[0] for row in db.execute('''
                SELECT asset_key FROM assets WHERE (kind IN ('media', 'history', 'thumbnail', 'retired')
                    OR (? IS NOT NULL AND (kind='image-import' OR asset_key LIKE 'image-import:%')))
                AND NOT EXISTS (SELECT 1 FROM media_asset_refs WHERE media_asset_refs.asset_key=assets.asset_key)
                AND NOT EXISTS (SELECT 1 FROM media_asset_owner_items WHERE asset_key=assets.asset_key)
                AND NOT EXISTS (SELECT 1 FROM media_asset_quarantine WHERE asset_key=assets.asset_key)
                AND (? IS NULL OR created_at <= ?)
                ORDER BY created_at, asset_key
            ''', (older_than_ms, older_than_ms, older_than_ms))]
        if (not self._physical_reclamation_allowed()
                or self.get_meta('media_gc_authority') == 'formal'):
            return {
                'assetsDeleted': 0,
                'orphanFilesDeleted': 0,
                'orphanFilesFailed': 0,
                'gcSuspended': True,
                'candidatesRetained': len(keys),
                'undoOwnersReleased': undo_owners_released,
            }
        deleted = retained = 0
        if keys:
            with self._lock, self._connect() as db:
                db.execute('BEGIN IMMEDIATE')
                deleted = self._delete_cache_candidates(db, keys, max_count=max_count)
                retained = sum(1 for key in keys if db.execute(
                    'SELECT 1 FROM assets WHERE asset_key=?', (key,)).fetchone())
        return {
            'assetsDeleted': deleted,
            'orphanFilesDeleted': 0,
            'orphanFilesFailed': 0,
            'gcSuspended': not self._cache_reclamation_verified(),
            'candidatesRetained': retained,
            'undoOwnersReleased': undo_owners_released,
        }

    def save_history(self, entry):
        self.initialize()
        self.assert_storage_writable()
        history_id = int(entry.get('id') or int(time.time() * 1000) * 1000)
        timestamp = int(entry.get('timestamp') or time.time() * 1000)
        media_type = 'video' if entry.get('mediaType') == 'video' else 'image'
        asset_key = str(entry.get('videoAssetKey') or entry.get('imageAssetKey') or f'history:{history_id}')
        thumb_asset_key = str(entry.get('thumbAssetKey') or '') or None
        if not self.get_asset_info(asset_key):
            raise StorageError('History media asset does not exist')
        metadata = dict(entry)
        metadata.update({'id': history_id, 'timestamp': timestamp, 'mediaType': media_type})
        metadata.pop('image', None)
        metadata.pop('video', None)
        metadata.pop('videoBlob', None)
        metadata.pop('thumb', None)
        with self._lock, self._connect() as db:
            db.execute('BEGIN IMMEDIATE')
            db.execute('''
                INSERT INTO history(id, timestamp, media_type, asset_key, thumb_asset_key, metadata_json)
                VALUES(?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET timestamp=excluded.timestamp, media_type=excluded.media_type,
                    asset_key=excluded.asset_key, thumb_asset_key=excluded.thumb_asset_key,
                    metadata_json=excluded.metadata_json
            ''', (history_id, timestamp, media_type, asset_key, thumb_asset_key,
                  json.dumps(metadata, ensure_ascii=False, separators=(',', ':'))))
            db.execute('INSERT OR IGNORE INTO media_asset_refs(owner_type, owner_id, asset_key, created_at) VALUES(?, ?, ?, ?)',
                       ('history', str(history_id), asset_key, int(time.time() * 1000)))
            if thumb_asset_key:
                db.execute('INSERT OR IGNORE INTO media_asset_refs(owner_type, owner_id, asset_key, created_at) VALUES(?, ?, ?, ?)',
                           ('history-thumbnail', str(history_id), thumb_asset_key, int(time.time() * 1000)))
            db.execute("DELETE FROM media_asset_refs WHERE owner_type='history' AND owner_id=? AND asset_key<>?",
                       (str(history_id), asset_key))
            db.execute("DELETE FROM media_asset_refs WHERE owner_type='history-thumbnail' AND owner_id=? AND asset_key<>?",
                       (str(history_id), thumb_asset_key or ''))
        self.trim_history()
        return history_id

    def _history_row_to_dict(self, row):
        item = json.loads(row['metadata_json'])
        thumb_info = self.get_asset_info(row['thumb_asset_key']) if row['thumb_asset_key'] else None
        item.update({
            'id': row['id'], 'timestamp': row['timestamp'], 'mediaType': row['media_type'],
            'imageAssetKey': row['asset_key'] if row['media_type'] == 'image' else '',
            'videoAssetKey': row['asset_key'] if row['media_type'] == 'video' else '',
            'thumbAssetKey': row['thumb_asset_key'] or '',
            'thumbSizeBytes': int(thumb_info['size_bytes']) if thumb_info else 0,
        })
        if row['thumb_asset_key']:
            item['thumb'] = f"/api/storage/assets/{quote(row['thumb_asset_key'], safe='')}"
        return item

    def list_history(self, limit=0):
        self.initialize()
        sql = 'SELECT * FROM history ORDER BY timestamp DESC'
        params = ()
        if limit > 0:
            sql += ' LIMIT ?'
            params = (int(limit),)
        with self._connect() as db:
            rows = db.execute(sql, params).fetchall()
        return [self._history_row_to_dict(row) for row in rows]

    def get_history(self, history_id):
        self.initialize()
        with self._connect() as db:
            row = db.execute('SELECT * FROM history WHERE id=?', (int(history_id),)).fetchone()
        return self._history_row_to_dict(row) if row else None

    def delete_history(self, history_id, cleanup=True):
        entry = self.get_history(history_id)
        if not entry:
            return False
        with self._lock, self._connect() as db:
            db.execute('DELETE FROM history WHERE id=?', (int(history_id),))
            db.execute("DELETE FROM media_asset_refs WHERE owner_id=? AND owner_type IN ('history', 'history-thumbnail')", (str(history_id),))
        if cleanup:
            self.cleanup_unreferenced_media_assets()
        return True

    def clear_history(self):
        self.initialize()
        self.assert_storage_writable()
        with self._lock, self._connect() as db:
            db.execute('BEGIN IMMEDIATE')
            deleted = db.execute('DELETE FROM history').rowcount
            db.execute("DELETE FROM media_asset_refs WHERE owner_type IN ('history', 'history-thumbnail')")
        media_cleanup = self.cleanup_unreferenced_media_assets()
        orphan_cleanup = self.cleanup_orphan_files(detailed=True)
        return {
            'historyDeleted': deleted,
            **media_cleanup,
            'orphanFilesDeleted': media_cleanup['orphanFilesDeleted'] + orphan_cleanup['deleted'],
            'orphanFilesFailed': media_cleanup['orphanFilesFailed'] + orphan_cleanup['failed'],
            'gcSuspended': not self._cache_reclamation_verified(),
            'databaseCompaction': self.compact_database(),
        }

    def trim_history(self, max_entries=HISTORY_MAX_ENTRIES, retention_days=HISTORY_RETENTION_DAYS,
                     now_ms=None, max_deletions=None, cleanup=True):
        # Originals are retained until explicit user deletion. Never age/count-expire
        # legacy records either: they are the upgrade migration's source of truth.
        return 0

    @staticmethod
    def _filesystem_relative_key(relative):
        return os.path.normcase(os.path.normpath(str(relative).replace('/', os.sep)))

    def _unregistered_cleanup_allowed(self, validated_scan):
        status = self._safety_status or {}
        disk = self._disk_safety_for_current_epoch()
        if not disk or any(item.get('reason') == 'database_unreadable' or item.get('state') == 'repair_required'
                           for item in (status, disk)):
            return False
        if (self._read_schema_version() != self._supported_schema_version
                or not self._has_expected_schema_structure()):
            return False
        if validated_scan:
            return True
        if status.get('state') in {'scanning', 'repair_required'} or status.get('reason') in {
                'database_unreadable', 'unknown_schema_version',
                'schema_version_changed', 'schema_structure_changed'}:
            return False
        return True

    def cleanup_orphan_files(self, max_count=None, detailed=False, validated_scan=False):
        self.initialize()
        if not self._unregistered_cleanup_allowed(validated_scan):
            return {'deleted': 0, 'failed': 0} if detailed else 0
        deleted = failed = 0

        def walk_error(_error):
            nonlocal failed
            failed += 1

        # The verified scan already holds the storage identity lock for this page.
        identity_lock = nullcontext() if validated_scan else workflow_service.lock_file(self._safety_path + '.lock')
        with self._lock, identity_lock, self._connect() as db:
            db.execute('BEGIN IMMEDIATE')
            if not self._unregistered_cleanup_allowed(validated_scan):
                return {'deleted': 0, 'failed': 0} if detailed else 0
            referenced = {self._filesystem_relative_key(row[0])
                          for row in db.execute('SELECT DISTINCT relative_path FROM assets')}
            assets_root = os.path.realpath(self.assets_dir)
            saved_keys = None
            for root, _, filenames in os.walk(self.assets_dir, onerror=walk_error):
                for filename in filenames:
                    if max_count is not None and deleted >= max_count:
                        break
                    path = os.path.join(root, filename)
                    relative = os.path.relpath(path, self.assets_dir).replace(os.sep, '/')
                    if (self._filesystem_relative_key(relative) not in referenced
                            and not os.path.islink(path)):
                        try:
                            if not os.path.realpath(path).startswith(assets_root + os.sep):
                                continue
                            digest = os.path.splitext(filename)[0]
                            if len(digest) == 64:
                                if saved_keys is None:
                                    saved_keys = self._saved_cache_references(db)
                                if 'media:' + digest in saved_keys:
                                    continue
                            os.remove(path)
                            deleted += 1
                        except OSError:
                            failed += 1
                if max_count is not None and deleted >= max_count:
                    break
            # Older builds could place unregistered files in a separate quarantine.
            if (max_count is None or deleted < max_count) and not os.path.islink(self._media_quarantine_dir):
                quarantine_root = os.path.realpath(self._media_quarantine_dir)
                try:
                    quarantine_names = os.listdir(self._media_quarantine_dir)
                except FileNotFoundError:
                    quarantine_names = []
                except OSError:
                    quarantine_names = []
                    failed += 1
                for name in quarantine_names:
                    digest = name.removeprefix('unregistered-')
                    if (not name.startswith('unregistered-') or len(digest) != 64
                            or any(char not in '0123456789abcdef' for char in digest)):
                        continue
                    if max_count is not None and deleted >= max_count:
                        break
                    path = os.path.join(self._media_quarantine_dir, name)
                    if (os.path.islink(path) or not os.path.isfile(path)
                            or not os.path.realpath(path).startswith(quarantine_root + os.sep)):
                        continue
                    try:
                        os.remove(path)
                        db.execute('DELETE FROM meta WHERE key=?', (f'media_unregistered_quarantine:{digest}',))
                        deleted += 1
                    except OSError:
                        failed += 1
            if deleted:
                for root, directories, _ in os.walk(self.assets_dir, topdown=False):
                    for directory in directories:
                        path = os.path.join(root, directory)
                        try:
                            if (not os.path.islink(path)
                                    and os.path.realpath(path).startswith(assets_root + os.sep)
                                    and not os.listdir(path)):
                                os.rmdir(path)
                        except OSError:
                            pass
            state = self._safety_status.get('state')
            reason = self._safety_status.get('reason')
            if (deleted and not validated_scan and
                    (state in {'healthy', 'scan_required'} or reason in {
                        'integrity_damage_detected', 'unclean_shutdown',
                        'unregistered_files_removed'})):
                self._safety_status.update({
                    'state': 'scan_required', 'reason': 'unregistered_files_removed',
                    'detectedAt': int(time.time() * 1000),
                    'recoveryConditions': ['complete_integrity_scan'],
                })
                self._safety_status.pop('integrityReport', None)
                self._safety_status.pop('reportId', None)
                self._safety_status.pop('reportPublishedAt', None)
                self._write_safety_status(self._safety_status)
        return {'deleted': deleted, 'failed': failed} if detailed else deleted

    @staticmethod
    def legacy_import_keys(node):
        data = node.get('data') if isinstance(node.get('data'), dict) else {}
        explicit = [holder[field] for holder in (node, data)
                    for field in ('imageImportAssetKey', 'mediaAssetKeys', 'imageAssetKey') if holder.get(field)]
        if not explicit:
            return {'image-import:' + str(node['id'])} if node.get('id') else set()
        return {key for value in explicit for key in (value if isinstance(value, list) else [value])
                if isinstance(key, str) and 0 < len(key) <= 500 and not key.startswith('media:')}

    def _saved_cache_references(self, db, lookup=None):
        """Find explicit media keys and older implicit import keys in durable documents."""
        protected = set()

        def visit(document):
            pending = [document]
            while pending:
                value = pending.pop()
                if isinstance(value, dict):
                    if lookup is not None and value.get('type') == 'ImageImport':
                        protected.update(lookup.intersection(self.legacy_import_keys(value)))
                    # Temporary receipts can outlive a replacement on disk. Their live
                    # protection is tracked in media_asset_refs, separately from the graph.
                    pending.extend(child for name, child in value.items() if name != 'mediaOwnershipTemporaryOwners')
                elif isinstance(value, list):
                    pending.extend(value)
                elif isinstance(value, str) and len(value) <= 300:
                    if (lookup is None and value.startswith('media:')) or (lookup is not None and value in lookup):
                        protected.add(value)

        for workflow in workflow_service.read_saved_workflows(self.workflows_dir):
            visit(workflow)
        for row in db.execute("""SELECT value_json FROM documents WHERE name IN ('session', 'subflow_blueprints')
                UNION ALL SELECT record FROM workflow_snapshots"""):
            visit(json.loads(row[0]))
        return protected

    def _sweep_saved_cache(self, mode, keep_keys, max_count=None):
        """Resolve older keys against saved documents before unlinking their files."""
        self.release_deleted_node_legacy_references()
        released_undo = self.release_legacy_undo_media_references()
        removed = retained = 0
        release_nodes = mode in {'unused', 'node-orphans'}
        with (self._lock, workflow_service.lock_workflow_files(self.workflows_dir),
              workflow_service.lock_file(self._safety_path + '.lock'), self._connect() as db):
            db.execute('BEGIN IMMEDIATE')
            rows = db.execute('''SELECT a.asset_key, a.kind FROM assets a
                WHERE NOT EXISTS (SELECT 1 FROM media_asset_refs r WHERE r.asset_key=a.asset_key
                    AND (r.owner_type<>'node' OR ?=0))
                AND NOT EXISTS (SELECT 1 FROM media_asset_owner_items WHERE asset_key=a.asset_key)
                AND NOT EXISTS (SELECT 1 FROM media_operation_owner_items WHERE asset_key=a.asset_key)
                AND NOT EXISTS (SELECT 1 FROM history WHERE asset_key=a.asset_key OR thumb_asset_key=a.asset_key)
                AND NOT EXISTS (SELECT 1 FROM media_asset_quarantine WHERE asset_key=a.asset_key)''', (release_nodes,))
            candidates = set()
            for key, kind in rows:
                is_import = kind == 'image-import' or key.startswith('image-import:')
                if (mode in {'unused', 'all'} or kind in {'media', 'history', 'thumbnail', 'retired'}
                        or (mode in {'image-import', 'image-import-orphans'} and is_import)
                        or (mode == 'node-orphans' and kind in {'node', 'node-list'})
                        or (mode == 'nodes' and not is_import)
                        or (mode == 'orphans' and key.startswith('history:'))):
                    candidates.add(key)
            if candidates:
                # Some old node rows use the node ID as their only link to a file.
                aliases = db.execute("SELECT owner_id, asset_key FROM media_asset_refs WHERE owner_type='node'").fetchall() if release_nodes else []
                lookup = candidates.union(owner for owner, key in aliases if key in candidates)
                protected = keep_keys | self._saved_cache_references(db, lookup)
                for owner, key in aliases:
                    if key in candidates and key not in protected and owner not in protected:
                        db.execute("DELETE FROM media_asset_refs WHERE owner_type='node' AND owner_id=? AND asset_key=?",
                                   (owner, key))
                for key in sorted(candidates - protected):
                    if max_count is not None and removed >= max_count:
                        break
                    if self._asset_has_consumers(db, key):
                        continue
                    if self._delete_unowned_asset(db, key):
                        removed += 1
                    else:
                        retained += 1
        return {'assetsDeleted': removed, 'candidatesRetained': retained, 'undoOwnersReleased': released_undo}

    def cleanup_assets(self, mode, keep_keys=None, *, now_ms=None, max_count=None):
        self.initialize()
        self.assert_storage_writable()
        keep_keys = {str(key) for key in (keep_keys or []) if str(key)}
        legacy_keep_keys_count = len(keep_keys)
        if legacy_keep_keys_count and self.get_meta('media_gc_authority') == 'formal':
            raise StorageError('Legacy keepKeys cleanup is no longer supported')
        if legacy_keep_keys_count:
            self.set_meta('legacy_keep_keys_last_observed_at', int(time.time() * 1000))
            self.set_meta('legacy_keep_keys_observation_count',
                          int(self.get_meta('legacy_keep_keys_observation_count', '0') or 0) + 1)
        released = self.cleanup_superseded_operation_owners(now_ms=now_ms)
        result = self._sweep_saved_cache(mode, keep_keys, max_count=max_count)
        orphan_cleanup = self.cleanup_orphan_files(detailed=True)
        return {
            **result,
            'operationOwnersReleased': released,
            'orphanFilesDeleted': orphan_cleanup['deleted'],
            'orphanFilesFailed': orphan_cleanup['failed'],
            'gcSuspended': not self._cache_reclamation_verified(),
            'legacyKeepKeysIgnored': legacy_keep_keys_count > 0,
            'legacyKeepKeysCount': legacy_keep_keys_count,
            'databaseCompaction': self.compact_database(),
        }

    def release_workflow_media_references(self, workflow_id):
        self.initialize()
        self.assert_storage_writable()
        workflow_id = str(workflow_id or '').strip()
        if not workflow_id:
            return {'referencesDeleted': 0, **self.cleanup_unreferenced_media_assets()}
        with self._lock, self._connect() as db:
            db.execute('BEGIN IMMEDIATE')
            now = int(time.time() * 1000)
            db.execute('INSERT OR IGNORE INTO meta(key, value) VALUES(?, ?)',
                       (f'media_workflow_tombstone:{workflow_id}', str(now)))
            db.execute("""INSERT OR IGNORE INTO media_gc_candidate_provenance(asset_key, workflow_id, observed_at)
                SELECT asset_key, ?, ? FROM media_asset_refs WHERE owner_type='workflow-snapshot'
                    AND json_valid(owner_id) AND json_extract(owner_id, '$[0]')=?""", (workflow_id, now, workflow_id))
            db.execute("DELETE FROM media_asset_refs WHERE owner_type='workflow-snapshot' AND json_valid(owner_id) AND json_extract(owner_id, '$[0]')=?",
                       (workflow_id,))
            db.execute('DELETE FROM workflow_snapshots WHERE workflow_id=?', (workflow_id,))
            owners = db.execute('''SELECT owner_type, owner_id FROM media_asset_owners
                WHERE workflow_id=?''', (workflow_id,)).fetchall()
            candidate_keys = [row[0] for row in db.execute('''SELECT DISTINCT asset_key
                FROM media_asset_owner_items WHERE workflow_id=?''', (workflow_id,))]
            db.executemany('''INSERT OR IGNORE INTO media_gc_candidate_provenance(
                asset_key, workflow_id, observed_at) VALUES(?, ?, ?)''',
                           [(key, workflow_id, now) for key in candidate_keys])
            references_deleted = 0
            for owner in owners:
                reference_owner_id = self._formal_reference_owner_id(
                    workflow_id, owner['owner_type'], owner['owner_id'])
                references_deleted += db.execute('''DELETE FROM media_asset_refs
                    WHERE owner_type=? AND owner_id=?''',
                    (owner['owner_type'], reference_owner_id)).rowcount
            db.execute('''DELETE FROM media_asset_owner_items WHERE workflow_id=?''', (workflow_id,))
            db.execute('''UPDATE media_asset_owners SET tombstoned=1,
                generation=generation+1, updated_at=? WHERE workflow_id=? AND tombstoned=0''',
                (now, workflow_id))
            db.execute('DELETE FROM media_workflow_owner_lists WHERE workflow_id=?', (workflow_id,))
            # Legacy migration owners use unescaped "migration:workflow:node".
            # Additional separators make ownership ambiguous, so retain those references.
            cursor = db.execute('''DELETE FROM media_asset_refs
                WHERE (owner_type IN ('workflow-node', 'workflow-import') AND ? <> 'owner'
                    AND owner_id NOT GLOB '*:*:*' AND substr(owner_id, 1, length(?) + 1) = ? || ':')
                    OR (owner_type='workflow-undo' AND substr(owner_id, 1, length(?) + 1) = ? || ':')
                    OR (owner_type='workflow-migration' AND instr(owner_id, ?)=1
                        AND owner_id NOT GLOB 'migration:*:*:*')
                    OR (owner_type='workflow-operation' AND json_valid(owner_id) AND json_array_length(owner_id)=3
                        AND json_extract(owner_id, '$[0]')=?) ''',
                (workflow_id, workflow_id, workflow_id, workflow_id, workflow_id, f'migration:{workflow_id}:', workflow_id))
            references_deleted += cursor.rowcount
            for row in db.execute("SELECT DISTINCT owner_id FROM media_asset_refs WHERE owner_type='prompt-agent-result' AND owner_id LIKE 'session:%'").fetchall():
                try:
                    identity = json.loads(row['owner_id'][8:])
                except (TypeError, ValueError, json.JSONDecodeError):
                    continue
                if isinstance(identity, list) and identity and identity[0] == workflow_id:
                    references_deleted += db.execute("DELETE FROM media_asset_refs WHERE owner_type='prompt-agent-result' AND owner_id=?",
                                                     (row['owner_id'],)).rowcount
            db.execute("DELETE FROM media_operation_owner_items WHERE json_valid(owner_id) AND json_array_length(owner_id)=3 AND json_extract(owner_id, '$[0]')=?",
                       (workflow_id,))
            db.execute("DELETE FROM media_cancelled_operation_owners WHERE json_valid(owner_id) AND json_array_length(owner_id)=3 AND json_extract(owner_id, '$[0]')=?",
                       (workflow_id,))
        cleanup = self.cleanup_unreferenced_media_assets()
        return {'referencesDeleted': references_deleted, **cleanup}

    def clear_temporary_files(self, now_ms=None, managed_only=False, max_count=None):
        """Remove files from the temporary directory without sweeping saved assets."""
        self.initialize()
        deleted = failed = 0
        # A manual clear holds the same database write lock as asset publication,
        # so even recently abandoned temporary files can be removed safely.
        stale_before = ((time.time() if now_ms is None else now_ms / 1000) - 5 * 60
                        if managed_only else float('inf'))

        def walk_error(_error):
            nonlocal failed
            failed += 1

        with self._lock, self._connect() as db:
            db.execute('BEGIN IMMEDIATE')
            root = os.path.realpath(self.temp_dir)
            if managed_only:
                try:
                    entries = [(self.temp_dir, [], os.listdir(self.temp_dir))]
                except OSError:
                    entries = []
                    failed += 1
            else:
                entries = os.walk(self.temp_dir, topdown=False, onerror=walk_error)
            for directory, child_directories, filenames in entries:
                if managed_only and os.path.realpath(directory) != root:
                    continue
                for name in filenames:
                    if max_count is not None and deleted >= max_count:
                        break
                    path = os.path.join(directory, name)
                    if managed_only and (directory != self.temp_dir or not name.startswith('asset-')
                                         or not os.path.isfile(path)):
                        continue
                    try:
                        if (os.path.islink(path) or not os.path.realpath(path).startswith(root + os.sep)
                                or os.path.getmtime(path) > stale_before):
                            continue
                        os.remove(path)
                        deleted += 1
                    except OSError:
                        failed += 1
                if managed_only:
                    continue
                for name in child_directories:
                    path = os.path.join(directory, name)
                    try:
                        if (not os.path.islink(path)
                                and os.path.realpath(path).startswith(root + os.sep)
                                and not os.listdir(path)):
                            os.rmdir(path)
                    except OSError:
                        failed += 1
                if max_count is not None and deleted >= max_count:
                    break
        return {'temporaryDeleted': deleted, 'temporaryFailed': failed}

    def clear_temporary(self, now_ms=None, managed_only=False, max_count=None):
        temporary = self.clear_temporary_files(now_ms=now_ms, managed_only=managed_only, max_count=max_count)
        if managed_only:
            return {**temporary, 'orphanAssetsDeleted': 0}
        result = self.cleanup_assets('unused', now_ms=now_ms, max_count=max_count)
        return {**result, **temporary, 'orphanAssetsDeleted': result['orphanFilesDeleted']}

    def factory_reset(self):
        self.initialize()
        if not self._physical_reclamation_allowed():
            raise StorageError('Physical media reclamation is suspended until integrity verification completes')
        with self._lock, self._connect() as db:
            db.execute('DELETE FROM history')
            db.execute('DELETE FROM assets')
            db.execute('DELETE FROM documents')
            db.execute("DELETE FROM meta WHERE key NOT IN ('schema_version', 'storage_instance_id')")
        if os.path.isdir(self.assets_dir):
            shutil.rmtree(self.assets_dir)
        os.makedirs(self.assets_dir, exist_ok=True)
        self.clear_temporary()

    def get_stats(self, workflow_id=''):
        self.initialize()
        workflow_id = str(workflow_id or '')
        with self._stats_lock, self._connect() as db:
            db.execute('BEGIN')
            revision = db.execute('''
                SELECT (SELECT COALESCE(MAX(revision), 0) FROM media_integrity_changes),
                    (SELECT revision FROM cache_stats_revision WHERE singleton=1),
                    (SELECT value FROM meta WHERE key='media_cache_limit_bytes')
            ''').fetchone()
            cache_key = (revision[0], revision[1], revision[2])
            cached = self._stats_cache.get(workflow_id)
            if revision[1] is not None and cached and cached[0] == cache_key:
                return copy.deepcopy(cached[1])
            try:
                media_cache_limit = max(0, int(revision[2])) if revision[2] is not None else DEFAULT_MEDIA_CACHE_LIMIT_BYTES
            except (TypeError, ValueError):
                media_cache_limit = DEFAULT_MEDIA_CACHE_LIMIT_BYTES
            documents = db.execute('SELECT COUNT(*) FROM documents').fetchone()[0]
            assets, asset_bytes = db.execute('SELECT COUNT(*), COALESCE(SUM(size_bytes), 0) FROM assets').fetchone()
            media_assets, media_bytes = db.execute("SELECT COUNT(*), COALESCE(SUM(size_bytes), 0) FROM assets WHERE kind='media'").fetchone()
            # Count each physical path once per reason; reasons can overlap when owners share media.
            physical = db.execute('''
                WITH asset_reasons AS (
                    SELECT a.relative_path, a.size_bytes,
                        (EXISTS (SELECT 1 FROM media_asset_refs r
                            WHERE r.asset_key=a.asset_key
                                AND r.owner_type IN ('workflow-node', 'workflow-import', 'prompt-agent-result'))
                         OR EXISTS (SELECT 1 FROM media_asset_owner_items o
                            WHERE o.asset_key=a.asset_key
                                AND o.owner_type IN ('workflow-node', 'workflow-import', 'prompt-agent-result'))) AS workflow_owned,
                        EXISTS (SELECT 1 FROM media_asset_refs r
                            WHERE r.asset_key=a.asset_key AND r.owner_type IN ('workflow-undo', 'session-undo')) AS undo_owned,
                        EXISTS (SELECT 1 FROM media_asset_refs r
                            WHERE r.asset_key=a.asset_key
                                AND r.owner_type IN ('workflow-operation', 'media-transition')) AS operation_owned,
                        (EXISTS (SELECT 1 FROM media_asset_refs r
                            WHERE r.asset_key=a.asset_key AND r.owner_type NOT IN (
                                'workflow-node', 'workflow-import', 'prompt-agent-result', 'workflow-undo', 'session-undo',
                                'workflow-operation', 'media-transition',
                                'history', 'history-thumbnail'))
                         OR EXISTS (SELECT 1 FROM media_asset_owner_items o
                            WHERE o.asset_key=a.asset_key AND o.owner_type NOT IN (
                                'workflow-node', 'workflow-import', 'prompt-agent-result'))) AS other_owned,
                        (EXISTS (SELECT 1 FROM media_asset_refs r WHERE r.asset_key=a.asset_key)
                         OR EXISTS (SELECT 1 FROM media_asset_owner_items o
                            WHERE o.asset_key=a.asset_key)) AS referenced
                    FROM assets a
                ), physical_paths AS (
                    SELECT relative_path, MAX(size_bytes) AS size_bytes,
                        MAX(workflow_owned) AS workflow_owned,
                        MAX(undo_owned) AS undo_owned,
                        MAX(operation_owned) AS operation_owned,
                        MAX(other_owned) AS other_owned,
                        MAX(referenced) AS referenced
                    FROM asset_reasons GROUP BY relative_path
                )
                SELECT COALESCE(SUM(size_bytes), 0) AS total_bytes,
                    COALESCE(SUM(workflow_owned), 0) AS workflow_assets,
                    COALESCE(SUM(CASE WHEN workflow_owned THEN size_bytes ELSE 0 END), 0) AS workflow_bytes,
                    COALESCE(SUM(undo_owned), 0) AS undo_assets,
                    COALESCE(SUM(CASE WHEN undo_owned THEN size_bytes ELSE 0 END), 0) AS undo_bytes,
                    COALESCE(SUM(operation_owned), 0) AS operation_assets,
                    COALESCE(SUM(CASE WHEN operation_owned THEN size_bytes ELSE 0 END), 0) AS operation_bytes,
                    COALESCE(SUM(other_owned), 0) AS other_assets,
                    COALESCE(SUM(CASE WHEN other_owned THEN size_bytes ELSE 0 END), 0) AS other_bytes,
                    COALESCE(SUM(CASE WHEN referenced THEN 0 ELSE 1 END), 0) AS unreferenced_assets,
                    COALESCE(SUM(CASE WHEN referenced THEN 0 ELSE size_bytes END), 0) AS unreferenced_bytes
                FROM physical_paths
            ''').fetchone()
            actual_media_bytes = physical['total_bytes']
            media_references = db.execute('SELECT COUNT(*) FROM media_asset_refs').fetchone()[0]
            history = db.execute('SELECT COUNT(*) FROM history').fetchone()[0]
            document_bytes = db.execute('SELECT COALESCE(SUM(LENGTH(value_json)), 0) FROM documents').fetchone()[0]
            history_bytes = db.execute("SELECT COALESCE(SUM(size_bytes), 0) FROM assets WHERE kind IN ('history', 'thumbnail')").fetchone()[0]
            import_bytes = db.execute("SELECT COALESCE(SUM(size_bytes), 0) FROM assets WHERE kind='image-import'").fetchone()[0]
            reference_distribution = {}
            reference_params = []
            reference_filter = ''
            if workflow_id:
                reference_filter = '''WHERE refs.owner_type NOT IN
                     ('workflow-node', 'workflow-import', 'prompt-agent-result', 'workflow-undo', 'workflow-operation', 'workflow-snapshot')
                    OR (refs.owner_type IN ('workflow-node', 'workflow-import', 'prompt-agent-result') AND (
                        substr(refs.owner_id, 1, length(?) + 1) = ? || ':'
                        OR EXISTS (SELECT 1 FROM media_asset_owner_items o
                            WHERE o.workflow_id=? AND o.owner_type=refs.owner_type
                                AND o.asset_key=refs.asset_key)))
                    OR (refs.owner_type='prompt-agent-result' AND substr(refs.owner_id, 1, 8)='session:'
                        AND CASE WHEN json_valid(substr(refs.owner_id, 9))
                            THEN json_extract(substr(refs.owner_id, 9), '$[0]') ELSE NULL END=?)
                    OR (refs.owner_type='workflow-undo'
                        AND substr(refs.owner_id, 1, length(?) + 1) = ? || ':')
                     OR (refs.owner_type IN ('workflow-operation', 'workflow-snapshot')
                        AND CASE WHEN json_valid(refs.owner_id)
                            THEN json_extract(refs.owner_id, '$[0]') ELSE NULL END=?)'''
                reference_params.extend([workflow_id] * 7)
            for row in db.execute(f'''
                SELECT physical_refs.owner_type, COUNT(*) AS assets,
                    COALESCE(SUM(physical_refs.size_bytes), 0) AS bytes
                FROM (
                    SELECT unique_refs.owner_type, unique_assets.relative_path,
                        MAX(unique_assets.size_bytes) AS size_bytes
                    FROM (
                        SELECT DISTINCT refs.owner_type, refs.asset_key
                        FROM media_asset_refs AS refs {reference_filter}
                    ) AS unique_refs
                    JOIN assets AS unique_assets ON unique_assets.asset_key = unique_refs.asset_key
                    GROUP BY unique_refs.owner_type, unique_assets.relative_path
                ) AS physical_refs
                GROUP BY physical_refs.owner_type
            ''', reference_params):
                reference_distribution[row['owner_type']] = {
                    'assets': row['assets'], 'bytes': row['bytes']
                }
            stats = {
                'documents': documents, 'documentBytes': document_bytes,
                'assets': assets, 'assetBytes': asset_bytes, 'history': history,
                'historyBytes': history_bytes, 'imageImportBytes': import_bytes,
                'nodeAssetBytes': max(0, asset_bytes - history_bytes - import_bytes),
                'totalBytes': asset_bytes + document_bytes,
                'mediaAssets': media_assets, 'mediaBytes': media_bytes,
                'actualMediaBytes': actual_media_bytes,
                'mediaPhysicalBreakdown': {
                    'workflows': {'assets': physical['workflow_assets'], 'bytes': physical['workflow_bytes']},
                    'undo': {'assets': physical['undo_assets'], 'bytes': physical['undo_bytes']},
                    'operations': {'assets': physical['operation_assets'], 'bytes': physical['operation_bytes']},
                    'other': {'assets': physical['other_assets'], 'bytes': physical['other_bytes']},
                    'unreferenced': {
                        'assets': physical['unreferenced_assets'],
                        'bytes': physical['unreferenced_bytes'],
                    },
                },
                'mediaReferenceDistribution': reference_distribution,
                'mediaReferences': media_references, 'mediaCacheLimitBytes': media_cache_limit,
            }
            if revision[1] is not None:
                self._stats_cache.pop(workflow_id, None)
                self._stats_cache[workflow_id] = (cache_key, stats)
                if len(self._stats_cache) > 8:
                    self._stats_cache.pop(next(iter(self._stats_cache)))
            return copy.deepcopy(stats)

    def get_export_directory(self):
        configured = self.get_document('export_settings', {}).get('value') or {}
        directory = configured.get('directory') or self.exports_dir
        self.validate_export_directory(directory)
        return directory

    def validate_export_directory(self, path):
        resolved = os.path.normcase(os.path.realpath(path))
        for protected in (self.assets_dir, self.temp_dir, self._media_quarantine_dir):
            protected = os.path.normcase(os.path.realpath(protected))
            try:
                overlaps = os.path.commonpath([resolved, protected]) in (resolved, protected)
            except ValueError:
                overlaps = False
            if overlaps:
                raise StorageError('保存目录不能与媒体缓存、临时或隔离目录重叠，请选择独立目录')

    def set_export_directory(self, path):
        path = str(path or '').strip()
        resolved = self.exports_dir if not path else os.path.abspath(path)
        if path and not os.path.isabs(path):
            raise StorageError('Export directory must be an absolute path')
        self.validate_export_directory(resolved)
        os.makedirs(resolved, exist_ok=True)
        probe = os.path.join(resolved, '.cainflow-write-test')
        try:
            with open(probe, 'wb') as file:
                file.write(b'ok')
            os.remove(probe)
        except OSError as error:
            raise StorageError(f'Export directory is not writable: {error}') from error
        self.put_document('export_settings', {'directory': resolved})
        return resolved

    def export_media(self, filename, body):
        directory = self.get_export_directory()
        if not os.path.isdir(directory) or not os.access(directory, os.W_OK):
            raise StorageError('Configured export directory is unavailable or not writable')
        safe_name = os.path.basename(str(filename or 'CainFlow-media.bin')).strip() or 'CainFlow-media.bin'
        base, extension = os.path.splitext(safe_name)
        candidate = os.path.join(directory, safe_name)
        index = 1
        while os.path.exists(candidate):
            candidate = os.path.join(directory, f'{base}-{index}{extension}')
            index += 1
        with open(candidate, 'wb') as file:
            file.write(body)
        return candidate


storage_service = StorageService()
