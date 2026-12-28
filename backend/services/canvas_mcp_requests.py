"""Durable replay protection for authenticated saved-workflow operations."""

from contextlib import closing, contextmanager
import hashlib
import hmac
import json
import math
import os
import re
import sqlite3
import threading
import time

from backend.services.canvas_mcp_bridge import CanvasMcpError


RETENTION_SECONDS = 24 * 60 * 60
REQUEST_ID = re.compile(r'[A-Za-z0-9_-]{1,128}')


class RequestJournal:
    def __init__(self, directory, token):
        self.path = directory / 'requests.sqlite3'
        instance = os.path.normcase(str(directory.resolve())).encode()
        self.subject = hmac.digest(token, instance, 'sha256')
        self._lock = threading.Lock()
        self._active = set()

    @contextmanager
    def _transaction(self):
        try:
            self.path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            with closing(sqlite3.connect(self.path)) as db, db:
                db.execute('BEGIN IMMEDIATE')
                db.execute('''CREATE TABLE IF NOT EXISTS requests (
                    key BLOB PRIMARY KEY, fingerprint BLOB, expires INTEGER NOT NULL, result TEXT
                )''')
                db.execute('CREATE INDEX IF NOT EXISTS live_requests ON requests(expires) WHERE fingerprint IS NOT NULL')
                # Keep a one-way tombstone so expiry cannot turn a retry into a new action.
                db.execute('UPDATE requests SET result=NULL, fingerprint=NULL WHERE fingerprint IS NOT NULL AND expires<=?',
                           (int(time.time()),))
                yield db
        except (sqlite3.Error, OSError) as error:
            raise CanvasMcpError(503, '请求记录不可用，请核对工作流和请求状态，勿自动重发。', 'request_unavailable') from error

    def call(self, operation, request_id, args=None, execute=None):
        """Read or reserve under a short transaction, then perform work outside the lock."""
        if not isinstance(request_id, str) or not REQUEST_ID.fullmatch(request_id):
            raise CanvasMcpError(400, '请提供 1–128 位字母、数字、下划线或短横线组成的 requestId。', 'invalid_arguments')
        key = hmac.digest(self.subject, f'{operation}:{request_id}'.encode(), 'sha256')
        meta = {'operation': operation, 'requestId': request_id}
        fingerprint = hashlib.sha256(json.dumps(args, sort_keys=True, allow_nan=False, separators=(',', ':')).encode()).digest()
        with self._lock:
            with self._transaction() as db:
                row = db.execute('SELECT fingerprint, expires, result FROM requests WHERE key=?', (key,)).fetchone()
                if row:
                    original, expires, result = row
                    meta['expiresAt'] = expires
                    if original is None:
                        db.commit()  # Persist expiry even if the wall clock later moves back.
                        raise CanvasMcpError(409, '请求记录已过期，请核对实际结果，勿自动重发。', 'request_expired')
                    if execute and original != fingerprint:
                        raise CanvasMcpError(409, '此 requestId 已用于其他参数，请核对原请求。', 'request_conflict')
                    if result is not None:
                        return {**json.loads(result), **meta, 'requestStatus': 'completed'}
                    if key in self._active:
                        return {**meta, 'requestStatus': 'pending'}
                if row or not execute:
                    raise CanvasMcpError(409, '无法确认请求结果，请核对工作流和记录，勿自动重发。', 'request_unknown')
                meta['expiresAt'] = math.ceil(time.time()) + RETENTION_SECONDS
                db.execute('INSERT INTO requests VALUES (?, ?, ?, NULL)', (key, fingerprint, meta['expiresAt']))
            self._active.add(key)
        try:
            result = execute(operation, args)
            encoded = json.dumps(result, allow_nan=False, separators=(',', ':'))
            with self._transaction() as db:
                db.execute('UPDATE requests SET result=? WHERE key=?', (encoded, key))
            return {**result, **meta, 'requestStatus': 'completed'}
        finally:
            with self._lock:
                self._active.discard(key)
