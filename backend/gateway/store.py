"""SQLite enterprise account authentication, session tokens and HPC/AI quota ledger."""
from __future__ import annotations

from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from hashlib import pbkdf2_hmac, sha256
import hmac
import json
from pathlib import Path
import re
import secrets
import sqlite3
from uuid import uuid4

USERNAME_PATTERN = re.compile(r'^[A-Za-z0-9][A-Za-z0-9_.-]{1,63}$')
PBKDF2_ITERATIONS = 240_000


class GatewayError(Exception):
    def __init__(self, code: str, message: str, status: int = 400):
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def iso_utc(value: datetime | None = None) -> str:
    return (value or utc_now()).astimezone(timezone.utc).isoformat()


def parse_utc(value: str) -> datetime:
    parsed = datetime.fromisoformat(value)
    return parsed if parsed.tzinfo is not None else parsed.replace(tzinfo=timezone.utc)


def hash_password(password: str, salt_hex: str) -> str:
    return pbkdf2_hmac('sha256', password.encode('utf-8'), bytes.fromhex(salt_hex), PBKDF2_ITERATIONS).hex()


class GatewayStore:
    def __init__(self, path: str | Path):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self.transaction(write=False) as db:
            db.execute('PRAGMA journal_mode=WAL')
        with self.transaction() as db:
            db.executescript('''
                CREATE TABLE IF NOT EXISTS accounts(
                    username TEXT PRIMARY KEY,
                    display_name TEXT NOT NULL,
                    password_salt TEXT NOT NULL,
                    password_hash TEXT NOT NULL,
                    disabled INTEGER NOT NULL DEFAULT 0,
                    expires_at TEXT NOT NULL,
                    hpc_limit_seconds INTEGER NOT NULL,
                    ai_limit_calls INTEGER NOT NULL,
                    note TEXT NOT NULL DEFAULT '',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS sessions(
                    token_sha256 TEXT PRIMARY KEY,
                    username TEXT NOT NULL,
                    expires_at TEXT NOT NULL,
                    revoked INTEGER NOT NULL DEFAULT 0,
                    created_at TEXT NOT NULL,
                    FOREIGN KEY(username) REFERENCES accounts(username)
                );
                CREATE TABLE IF NOT EXISTS hpc_allocations(
                    token TEXT PRIMARY KEY,
                    username TEXT NOT NULL,
                    plan_id TEXT NOT NULL,
                    estimate_seconds INTEGER NOT NULL,
                    actual_seconds INTEGER,
                    state TEXT NOT NULL,
                    job_id TEXT,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    FOREIGN KEY(username) REFERENCES accounts(username)
                );
                CREATE TABLE IF NOT EXISTS ai_usages(
                    id TEXT PRIMARY KEY,
                    username TEXT NOT NULL,
                    idempotency_key TEXT NOT NULL,
                    operation TEXT NOT NULL,
                    units INTEGER NOT NULL,
                    prompt_tokens INTEGER NOT NULL,
                    completion_tokens INTEGER NOT NULL,
                    response_json TEXT NOT NULL,
                    telemetry_json TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    UNIQUE(username, idempotency_key),
                    FOREIGN KEY(username) REFERENCES accounts(username)
                );
                CREATE TABLE IF NOT EXISTS admin_sessions(
                    token_sha256 TEXT PRIMARY KEY,
                    password_sha256 TEXT NOT NULL,
                    expires_at TEXT NOT NULL,
                    revoked INTEGER NOT NULL DEFAULT 0,
                    created_at TEXT NOT NULL
                );
            ''')

    @contextmanager
    def transaction(self, write: bool = True):
        db = sqlite3.connect(self.path, timeout=20)
        db.row_factory = sqlite3.Row
        try:
            db.execute('PRAGMA busy_timeout=20000')
            db.execute('PRAGMA foreign_keys=ON')
            if write:
                db.execute('BEGIN IMMEDIATE')
            yield db
            if write:
                db.commit()
        except BaseException:
            if write:
                db.rollback()
            raise
        finally:
            db.close()

    @staticmethod
    def _charged_hpc_seconds(rows) -> tuple[int, int]:
        actual_total = 0
        charged_total = 0
        for row in rows:
            actual = int(row['actual_seconds'] or 0)
            actual_total += actual
            charged_total += actual if row['state'] == 'accounted' else max(int(row['estimate_seconds']), actual)
        return actual_total, charged_total

    def _summary_in_tx(self, db: sqlite3.Connection, username: str) -> dict:
        account = db.execute('SELECT * FROM accounts WHERE username=?', (username,)).fetchone()
        if account is None:
            raise GatewayError('ACCOUNT_NOT_FOUND', f'企业账号不存在：{username}', 404)
        hpc_rows = db.execute(
            'SELECT estimate_seconds, actual_seconds, state FROM hpc_allocations WHERE username=?',
            (username,),
        ).fetchall()
        actual_sec, charged_sec = self._charged_hpc_seconds(hpc_rows)
        ai_row = db.execute(
            'SELECT COALESCE(SUM(units), 0) AS used, COALESCE(SUM(prompt_tokens + completion_tokens), 0) AS tokens '
            'FROM ai_usages WHERE username=?',
            (username,),
        ).fetchone()
        used_ai = int(ai_row['used'] if ai_row else 0)
        limit_sec = int(account['hpc_limit_seconds'])
        limit_ai = int(account['ai_limit_calls'])
        now = utc_now()
        now_iso = iso_utc(now)
        active_sessions = int(
            db.execute(
                'SELECT COUNT(*) AS cnt FROM sessions WHERE username=? AND revoked=0 AND expires_at>?',
                (username, now_iso),
            ).fetchone()['cnt']
        )
        expired = parse_utc(account['expires_at']) <= now
        status = 'disabled' if account['disabled'] else 'expired' if expired else 'active'
        return {
            'username': account['username'],
            'display_name': account['display_name'],
            'status': status,
            'active_sessions': active_sessions,
            'expires_at': account['expires_at'],
            'hpc_limit_seconds': limit_sec,
            'hpc_actual_seconds': actual_sec,
            'hpc_charged_seconds': charged_sec,
            'hpc_remaining_seconds': max(0, limit_sec - charged_sec),
            'hpc_limit_core_hours': round(limit_sec / 3600, 3),
            'hpc_used_core_hours': round(charged_sec / 3600, 3),
            'hpc_remaining_core_hours': round(max(0, limit_sec - charged_sec) / 3600, 3),
            'ai_limit_calls': limit_ai,
            'ai_used_calls': used_ai,
            'ai_remaining_calls': max(0, limit_ai - used_ai),
            'ai_total_tokens': int(ai_row['tokens'] if ai_row else 0),
            'note': account['note'],
            'created_at': account['created_at'],
            'updated_at': account['updated_at'],
        }

    def account_summary(self, username: str) -> dict:
        with self.transaction(write=False) as db:
            return self._summary_in_tx(db, username)

    def list_accounts(self) -> list[dict]:
        with self.transaction(write=False) as db:
            names = [r['username'] for r in db.execute('SELECT username FROM accounts ORDER BY created_at, username')]
            return [self._summary_in_tx(db, name) for name in names]

    def create_account(
        self,
        username: str,
        password: str,
        *,
        display_name: str | None = None,
        valid_days: int = 30,
        expires_at: str | None = None,
        hpc_core_hours: float = 50.0,
        ai_calls: int = 200,
        note: str = '',
    ) -> dict:
        username = username.strip()
        if not USERNAME_PATTERN.fullmatch(username):
            raise GatewayError('INVALID_USERNAME', '账号名须为 2–64 位字母、数字、点、下划线或连字符。', 422)
        if len(password) < 8:
            raise GatewayError('WEAK_PASSWORD', '账号密码长度至少为 8 位。', 422)
        if hpc_core_hours < 0 or ai_calls < 0 or valid_days <= 0:
            raise GatewayError('INVALID_QUOTA', '有效期与配额必须为非负数。', 422)
        expiry = iso_utc(parse_utc(expires_at)) if expires_at else iso_utc(utc_now() + timedelta(days=valid_days))
        salt = secrets.token_hex(16)
        hashed = hash_password(password, salt)
        now = iso_utc()
        limit_seconds = int(round(hpc_core_hours * 3600))
        with self.transaction() as db:
            if db.execute('SELECT 1 FROM accounts WHERE username=?', (username,)).fetchone():
                raise GatewayError('ACCOUNT_EXISTS', f'企业账号已存在：{username}', 409)
            db.execute(
                'INSERT INTO accounts VALUES(?,?,?,?,0,?,?,?,?,?,?)',
                (
                    username,
                    (display_name or username).strip(),
                    salt,
                    hashed,
                    expiry,
                    limit_seconds,
                    int(ai_calls),
                    note.strip(),
                    now,
                    now,
                ),
            )
            return self._summary_in_tx(db, username)

    def update_account(
        self,
        username: str,
        *,
        password: str | None = None,
        display_name: str | None = None,
        valid_days: int | None = None,
        expires_at: str | None = None,
        hpc_core_hours: float | None = None,
        ai_calls: int | None = None,
        disabled: bool | None = None,
        note: str | None = None,
    ) -> dict:
        with self.transaction() as db:
            row = db.execute('SELECT * FROM accounts WHERE username=?', (username,)).fetchone()
            if row is None:
                raise GatewayError('ACCOUNT_NOT_FOUND', f'企业账号不存在：{username}', 404)
            salt, hashed = row['password_salt'], row['password_hash']
            if password is not None:
                if len(password) < 8:
                    raise GatewayError('WEAK_PASSWORD', '账号密码长度至少为 8 位。', 422)
                salt = secrets.token_hex(16)
                hashed = hash_password(password, salt)
            expiry = (
                iso_utc(parse_utc(expires_at))
                if expires_at is not None
                else iso_utc(utc_now() + timedelta(days=valid_days))
                if valid_days is not None
                else row['expires_at']
            )
            limit_sec = int(round(hpc_core_hours * 3600)) if hpc_core_hours is not None else int(row['hpc_limit_seconds'])
            limit_ai = int(ai_calls) if ai_calls is not None else int(row['ai_limit_calls'])
            if limit_sec < 0 or limit_ai < 0:
                raise GatewayError('INVALID_QUOTA', '配额不能为负数。', 422)
            is_disabled = int(bool(disabled)) if disabled is not None else int(row['disabled'])
            now = iso_utc()
            db.execute(
                'UPDATE accounts SET display_name=?, password_salt=?, password_hash=?, disabled=?, '
                'expires_at=?, hpc_limit_seconds=?, ai_limit_calls=?, note=?, updated_at=? WHERE username=?',
                (
                    display_name.strip() if display_name is not None else row['display_name'],
                    salt,
                    hashed,
                    is_disabled,
                    expiry,
                    limit_sec,
                    limit_ai,
                    note.strip() if note is not None else row['note'],
                    now,
                    username,
                ),
            )
            if is_disabled or password is not None:
                db.execute('UPDATE sessions SET revoked=1 WHERE username=?', (username,))
            return self._summary_in_tx(db, username)

    def revoke_user_sessions(self, username: str) -> int:
        with self.transaction() as db:
            return db.execute('UPDATE sessions SET revoked=1 WHERE username=? AND revoked=0', (username,)).rowcount

    def authenticate(self, username: str, password: str, *, session_hours: int = 168) -> dict:
        username = username.strip()
        with self.transaction() as db:
            row = db.execute('SELECT * FROM accounts WHERE username=?', (username,)).fetchone()
            if row is None:
                raise GatewayError('AUTH_INVALID', '账号或密码错误。', 401)
            candidate = hash_password(password, row['password_salt'])
            if not hmac.compare_digest(candidate, row['password_hash']):
                raise GatewayError('AUTH_INVALID', '账号或密码错误。', 401)
            if row['disabled']:
                raise GatewayError('ACCOUNT_DISABLED', '该企业账号已被停用，请联系管理员。', 403)
            now = utc_now()
            account_expiry = parse_utc(row['expires_at'])
            if account_expiry <= now:
                raise GatewayError('ACCOUNT_EXPIRED', '该企业账号有效期已届满，请联系管理员续期。', 403)
            token = secrets.token_urlsafe(32)
            token_digest = sha256(token.encode('ascii')).hexdigest()
            session_expiry = min(account_expiry, now + timedelta(hours=max(1, session_hours)))
            db.execute(
                'INSERT INTO sessions VALUES(?,?,?,0,?)',
                (token_digest, username, iso_utc(session_expiry), iso_utc(now)),
            )
            summary = self._summary_in_tx(db, username)
        return {'token': token, 'session_expires_at': iso_utc(session_expiry), 'account': summary}

    def verify_token(self, token: str) -> dict:
        if not token or len(token) > 256:
            raise GatewayError('AUTH_REQUIRED', '缺少有效的云端登录凭证，请在设置页登录企业账号。', 401)
        token_digest = sha256(token.encode('utf-8')).hexdigest()
        with self.transaction(write=False) as db:
            session = db.execute('SELECT * FROM sessions WHERE token_sha256=?', (token_digest,)).fetchone()
            if session is None or session['revoked']:
                raise GatewayError('SESSION_INVALID', '登录凭证已失效，请在设置页重新登录。', 401)
            now = utc_now()
            if parse_utc(session['expires_at']) <= now:
                raise GatewayError('SESSION_EXPIRED', '登录会话已过期，请在设置页重新登录。', 401)
            summary = self._summary_in_tx(db, session['username'])
            if summary['status'] == 'disabled':
                raise GatewayError('ACCOUNT_DISABLED', '该企业账号已被停用，请联系管理员。', 403)
            if summary['status'] == 'expired':
                raise GatewayError('ACCOUNT_EXPIRED', '该企业账号有效期已届满，请联系管理员续期。', 403)
            return summary

    def revoke_token(self, token: str) -> None:
        if not token:
            return
        token_digest = sha256(token.encode('utf-8')).hexdigest()
        with self.transaction() as db:
            db.execute('UPDATE sessions SET revoked=1 WHERE token_sha256=?', (token_digest,))

    def reserve_hpc(self, username: str, token: str, plan_id: str, estimate_seconds: int) -> dict:
        if estimate_seconds <= 0:
            raise GatewayError('INVALID_HPC_ESTIMATE', '超算核时预估必须为正整数核秒。', 422)
        with self.transaction() as db:
            existing = db.execute('SELECT * FROM hpc_allocations WHERE token=?', (token,)).fetchone()
            if existing is not None:
                if existing['username'] != username or existing['plan_id'] != plan_id:
                    raise GatewayError('SUBMISSION_TOKEN_CONFLICT', '提交标识已被其他任务占用。', 409)
                if int(existing['estimate_seconds']) != int(estimate_seconds):
                    raise GatewayError('SUBMISSION_ESTIMATE_CHANGED', '同一提交标识不能更改核时预留。', 409)
                return dict(existing)
            summary = self._summary_in_tx(db, username)
            if summary['hpc_charged_seconds'] + estimate_seconds > summary['hpc_limit_seconds']:
                raise GatewayError(
                    'HPC_QUOTA_EXCEEDED',
                    f"企业账号剩余超算额度不足（剩余 {summary['hpc_remaining_core_hours']} 核时，"
                    f"本次预计上限 {round(estimate_seconds / 3600, 3)} 核时）。",
                    403,
                )
            now = iso_utc()
            db.execute(
                'INSERT INTO hpc_allocations VALUES(?,?,?,?,NULL,?,NULL,?,?)',
                (token, username, plan_id, int(estimate_seconds), 'reserved', now, now),
            )
            return dict(db.execute('SELECT * FROM hpc_allocations WHERE token=?', (token,)).fetchone())

    def assert_hpc_owner(self, username: str, plan_id: str, token: str) -> dict:
        with self.transaction(write=False) as db:
            row = db.execute('SELECT * FROM hpc_allocations WHERE token=?', (token,)).fetchone()
            if row is None or row['username'] != username or row['plan_id'] != plan_id:
                raise GatewayError('HPC_SUBMISSION_NOT_FOUND', '未找到该账号对应的超算作业记录。', 404)
            return dict(row)

    def record_hpc(
        self,
        username: str,
        token: str,
        *,
        job_id: str | None = None,
        actual_seconds: int | None = None,
        terminal: bool = False,
    ) -> dict:
        with self.transaction() as db:
            row = db.execute('SELECT * FROM hpc_allocations WHERE token=? AND username=?', (token, username)).fetchone()
            if row is None:
                raise GatewayError('HPC_SUBMISSION_NOT_FOUND', '未找到对应的超算预留记录。', 404)
            known_job = row['job_id']
            if known_job and job_id and str(known_job) != str(job_id):
                raise GatewayError('HPC_JOB_CONFLICT', '已登记的超算作业号不可被覆盖。', 409)
            previous_actual = row['actual_seconds']
            next_actual = actual_seconds if actual_seconds is not None else previous_actual
            if next_actual is not None and previous_actual is not None and next_actual < previous_actual:
                next_actual = previous_actual
            next_job = str(job_id) if job_id else known_job
            next_state = 'accounted' if terminal else ('submitted' if next_job else row['state'])
            if row['state'] == 'accounted':
                next_state = 'accounted'
            db.execute(
                'UPDATE hpc_allocations SET actual_seconds=?, state=?, job_id=?, updated_at=? WHERE token=?',
                (next_actual, next_state, next_job, iso_utc(), token),
            )
            return self._summary_in_tx(db, username)

    def replay_or_check_ai(self, username: str, idempotency_key: str, units: int = 1) -> dict | None:
        if units <= 0:
            raise GatewayError('INVALID_AI_UNITS', '额度扣减单位必须为正整数。', 422)
        with self.transaction(write=False) as db:
            if idempotency_key:
                existing = db.execute(
                    'SELECT response_json, telemetry_json FROM ai_usages WHERE username=? AND idempotency_key=?',
                    (username, idempotency_key),
                ).fetchone()
                if existing is not None:
                    saved_response = json.loads(existing['response_json'])
                    if not saved_response.get('_streaming_in_progress'):
                        return {
                            'response': saved_response,
                            'telemetry': json.loads(existing['telemetry_json']),
                        }
            summary = self._summary_in_tx(db, username)
            if summary['ai_used_calls'] + units > summary['ai_limit_calls']:
                raise GatewayError(
                    'AI_QUOTA_EXCEEDED',
                    f"企业账号大模型与文档识别额度已用尽（共 {summary['ai_limit_calls']} 次）。",
                    403,
                )
            return None

    def reserve_ai_stream(self, username: str, idempotency_key: str, operation: str = 'agent', units: int = 1) -> str:
        if units <= 0:
            raise GatewayError('INVALID_AI_UNITS', '额度扣减单位必须为正整数。', 422)
        usage_id = str(uuid4())
        key = idempotency_key or usage_id
        with self.transaction() as db:
            summary = self._summary_in_tx(db, username)
            if summary['ai_used_calls'] + units > summary['ai_limit_calls']:
                raise GatewayError(
                    'AI_QUOTA_EXCEEDED',
                    f"企业账号大模型与文档识别额度已用尽（共 {summary['ai_limit_calls']} 次）。",
                    403,
                )
            db.execute(
                'INSERT INTO ai_usages VALUES(?,?,?,?,?,?,?,?,?,?)',
                (
                    usage_id,
                    username,
                    key,
                    operation,
                    max(1, int(units)),
                    0,
                    0,
                    json.dumps({'_streaming_in_progress': True}, ensure_ascii=False),
                    json.dumps({'operation': operation, 'stream': True}, ensure_ascii=False),
                    iso_utc(),
                ),
            )
        return usage_id

    def finalize_ai_stream(
        self,
        usage_id: str,
        *,
        prompt_tokens: int,
        completion_tokens: int,
        telemetry: dict,
    ) -> None:
        with self.transaction() as db:
            db.execute(
                'UPDATE ai_usages SET prompt_tokens=?, completion_tokens=?, response_json=?, telemetry_json=? WHERE id=?',
                (
                    max(0, int(prompt_tokens)),
                    max(0, int(completion_tokens)),
                    json.dumps({'streamed': True}, ensure_ascii=False),
                    json.dumps(telemetry, ensure_ascii=False, allow_nan=False),
                    usage_id,
                ),
            )

    def release_ai_stream(self, usage_id: str) -> None:
        with self.transaction() as db:
            db.execute('DELETE FROM ai_usages WHERE id=?', (usage_id,))

    def record_ai(
        self,
        username: str,
        idempotency_key: str,
        operation: str,
        *,
        units: int,
        prompt_tokens: int,
        completion_tokens: int,
        response: dict,
        telemetry: dict,
    ) -> dict:
        key = idempotency_key or str(uuid4())
        with self.transaction() as db:
            existing = db.execute(
                'SELECT 1 FROM ai_usages WHERE username=? AND idempotency_key=?',
                (username, key),
            ).fetchone()
            if existing is None:
                db.execute(
                    'INSERT INTO ai_usages VALUES(?,?,?,?,?,?,?,?,?,?)',
                    (
                        str(uuid4()),
                        username,
                        key,
                        operation,
                        max(1, int(units)),
                        max(0, int(prompt_tokens)),
                        max(0, int(completion_tokens)),
                        json.dumps(response, ensure_ascii=False, allow_nan=False),
                        json.dumps(telemetry, ensure_ascii=False, allow_nan=False),
                        iso_utc(),
                    ),
                )
            return self._summary_in_tx(db, username)

    def create_admin_session(self, password_sha256: str, *, session_hours: int = 12) -> dict:
        token = secrets.token_urlsafe(32)
        token_digest = sha256(token.encode('ascii')).hexdigest()
        now = utc_now()
        expiry = now + timedelta(hours=max(1, session_hours))
        with self.transaction() as db:
            db.execute(
                'INSERT INTO admin_sessions VALUES(?,?,?,0,?)',
                (token_digest, password_sha256, iso_utc(expiry), iso_utc(now)),
            )
        return {'token': token, 'expires_at': iso_utc(expiry)}

    def verify_admin_session(self, token: str, current_password_sha256: str) -> bool:
        if not token or len(token) > 256:
            return False
        token_digest = sha256(token.encode('utf-8')).hexdigest()
        with self.transaction(write=False) as db:
            row = db.execute('SELECT * FROM admin_sessions WHERE token_sha256=?', (token_digest,)).fetchone()
            if row is None or row['revoked']:
                return False
            if parse_utc(row['expires_at']) <= utc_now():
                return False
            return hmac.compare_digest(str(row['password_sha256']), current_password_sha256)

    def revoke_admin_session(self, token: str) -> None:
        if not token:
            return
        token_digest = sha256(token.encode('utf-8')).hexdigest()
        with self.transaction() as db:
            db.execute('UPDATE admin_sessions SET revoked=1 WHERE token_sha256=?', (token_digest,))

    def overview(self) -> dict:
        with self.transaction(write=False) as db:
            names = [r['username'] for r in db.execute('SELECT username FROM accounts ORDER BY created_at DESC, username')]
            accounts = [self._summary_in_tx(db, name) for name in names]
            hpc_jobs_count = int(db.execute('SELECT COUNT(*) AS cnt FROM hpc_allocations').fetchone()['cnt'])
            ai_requests_count = int(db.execute('SELECT COUNT(*) AS cnt FROM ai_usages').fetchone()['cnt'])
        totals = {
            'total_accounts': len(accounts),
            'active_accounts': sum(1 for a in accounts if a['status'] == 'active'),
            'disabled_accounts': sum(1 for a in accounts if a['status'] == 'disabled'),
            'expired_accounts': sum(1 for a in accounts if a['status'] == 'expired'),
            'online_sessions': sum(int(a.get('active_sessions', 0)) for a in accounts),
            'hpc_limit_core_hours': round(sum(a['hpc_limit_seconds'] for a in accounts) / 3600, 3),
            'hpc_used_core_hours': round(sum(a['hpc_charged_seconds'] for a in accounts) / 3600, 3),
            'hpc_actual_core_hours': round(sum(a['hpc_actual_seconds'] for a in accounts) / 3600, 3),
            'hpc_jobs_count': hpc_jobs_count,
            'ai_limit_calls': sum(a['ai_limit_calls'] for a in accounts),
            'ai_used_calls': sum(a['ai_used_calls'] for a in accounts),
            'ai_total_tokens': sum(a['ai_total_tokens'] for a in accounts),
            'ai_requests_count': ai_requests_count,
        }
        return {'totals': totals, 'accounts': accounts}

    def account_usage(self, username: str, *, limit: int = 50) -> dict:
        safe_limit = max(1, min(200, int(limit)))
        with self.transaction(write=False) as db:
            summary = self._summary_in_tx(db, username)
            hpc_rows = db.execute(
                'SELECT token, plan_id, estimate_seconds, actual_seconds, state, job_id, created_at, updated_at '
                'FROM hpc_allocations WHERE username=? ORDER BY created_at DESC LIMIT ?',
                (username, safe_limit),
            ).fetchall()
            ai_rows = db.execute(
                'SELECT id, idempotency_key, operation, units, prompt_tokens, completion_tokens, telemetry_json, created_at '
                'FROM ai_usages WHERE username=? ORDER BY created_at DESC LIMIT ?',
                (username, safe_limit),
            ).fetchall()
        hpc_jobs = [
            {
                'token': r['token'],
                'plan_id': r['plan_id'],
                'job_id': r['job_id'],
                'state': r['state'],
                'estimate_core_hours': round(int(r['estimate_seconds']) / 3600, 4),
                'actual_core_hours': round(int(r['actual_seconds']) / 3600, 4) if r['actual_seconds'] is not None else None,
                'created_at': r['created_at'],
                'updated_at': r['updated_at'],
            }
            for r in hpc_rows
        ]
        ai_calls = []
        for r in ai_rows:
            try:
                telemetry = json.loads(r['telemetry_json'])
            except ValueError:
                telemetry = {}
            ai_calls.append({
                'id': r['id'],
                'idempotency_key': r['idempotency_key'],
                'operation': r['operation'],
                'units': int(r['units']),
                'prompt_tokens': int(r['prompt_tokens']),
                'completion_tokens': int(r['completion_tokens']),
                'elapsed_seconds': telemetry.get('elapsed_seconds'),
                'created_at': r['created_at'],
            })
        return {'account': summary, 'hpc_jobs': hpc_jobs, 'ai_calls': ai_calls}
