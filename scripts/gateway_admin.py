"""Administrator CLI for managing Enterprise Cloud Gateway accounts and quotas."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.gateway.store import GatewayError, GatewayStore  # noqa: E402


def build_parser() -> argparse.ArgumentParser:
    default_db = os.environ.get('CABLESIM_GATEWAY_DB', str(ROOT / '.data/gateway/gateway.sqlite'))
    parser = argparse.ArgumentParser(description='Manage CableSimPro Enterprise Cloud Gateway accounts and quotas.')
    parser.add_argument('--database', default=default_db, help='Path to gateway SQLite database.')
    sub = parser.add_subparsers(dest='command', required=True)

    create = sub.add_parser('create-user', help='Create an enterprise account with expiration and quotas.')
    create.add_argument('--username', required=True)
    create.add_argument('--password', required=True)
    create.add_argument('--display-name', default=None)
    create.add_argument('--days', type=int, default=30, help='Validity in days (default: 30).')
    create.add_argument('--hpc-hours', type=float, default=50.0, help='HPC core-hour quota (default: 50).')
    create.add_argument('--ai-calls', type=int, default=200, help='Cloud AI / OCR call quota (default: 200).')
    create.add_argument('--note', default='')

    sub.add_parser('list-users', help='List all enterprise accounts and remaining quotas.')

    quota = sub.add_parser('update-user', help='Update quotas, password, validity or note for an account.')
    quota.add_argument('--username', required=True)
    quota.add_argument('--password', default=None)
    quota.add_argument('--display-name', default=None)
    quota.add_argument('--days', type=int, default=None, help='Reset expiration to N days from now.')
    quota.add_argument('--hpc-hours', type=float, default=None)
    quota.add_argument('--ai-calls', type=int, default=None)
    quota.add_argument('--note', default=None)

    disable = sub.add_parser('disable-user', help='Disable an account and revoke all active sessions.')
    disable.add_argument('--username', required=True)

    enable = sub.add_parser('enable-user', help='Re-enable a disabled account.')
    enable.add_argument('--username', required=True)

    revoke = sub.add_parser('revoke-sessions', help='Force sign-out all active tokens for a user.')
    revoke.add_argument('--username', required=True)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    store = GatewayStore(args.database)
    try:
        if args.command == 'create-user':
            result = store.create_account(
                args.username,
                args.password,
                display_name=args.display_name,
                valid_days=args.days,
                hpc_core_hours=args.hpc_hours,
                ai_calls=args.ai_calls,
                note=args.note,
            )
        elif args.command == 'list-users':
            result = store.list_accounts()
        elif args.command == 'update-user':
            result = store.update_account(
                args.username,
                password=args.password,
                display_name=args.display_name,
                valid_days=args.days,
                hpc_core_hours=args.hpc_hours,
                ai_calls=args.ai_calls,
                note=args.note,
            )
        elif args.command == 'disable-user':
            result = store.update_account(args.username, disabled=True)
        elif args.command == 'enable-user':
            result = store.update_account(args.username, disabled=False)
        elif args.command == 'revoke-sessions':
            result = {'username': args.username, 'revoked_sessions': store.revoke_user_sessions(args.username)}
        else:
            raise ValueError(f'Unknown command: {args.command}')
    except GatewayError as exc:
        print(json.dumps({'ok': False, 'code': exc.code, 'message': exc.message}, ensure_ascii=False), file=sys.stderr)
        return 1
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
