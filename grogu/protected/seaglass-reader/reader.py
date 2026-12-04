"""Staged read dispatcher for the native Seaglass companion; not a CLI."""

import sys as _sys
import time as _time
from sqlite3 import Connection as _Connection

from seaglass.imessage.conversation import fetch_conversation as _fetch_conversation
from seaglass.imessage.source import newest_message_ts as _newest_message_ts
from seaglass.imessage.source import read_recent_messages as _read_recent_messages


_MAX_SAFE_INT = (1 << 53) - 1
_RECENT = {"since_ts", "before_ts", "limit", "offset", "chat_id", "include_text"}
_CONVERSATION = {"chat_id", "around_ts", "limit"}


def _integer(value, minimum, maximum):
    if type(value) is not int or not minimum <= value <= maximum:
        raise ValueError("Invalid Seaglass integer argument.")
    return value


def _timestamp(value, default=None):
    if value is None:
        return default
    if type(value) not in (int, float) or not -_sys.float_info.max <= value <= _sys.float_info.max:
        raise ValueError("Invalid Seaglass timestamp.")
    return value


def read(connection: _Connection, name: str, arguments: dict[str, object]) -> dict:
    """Dispatch one metadata-only read using the host's read-only connection."""
    if name == "recent_messages":
        allowed = _RECENT
    elif name == "get_conversation":
        allowed = _CONVERSATION
    else:
        raise ValueError("Unknown Seaglass reader command.")
    if type(arguments) is not dict or arguments.keys() - allowed:
        raise ValueError("Invalid Seaglass reader arguments.")

    limit = _integer(arguments.get("limit", 50), 1, 100)
    chat_id = arguments.get("chat_id")
    if chat_id is not None or name == "get_conversation":
        chat_id = _integer(chat_id, -_MAX_SAFE_INT, _MAX_SAFE_INT)
    if name == "get_conversation":
        payload = _fetch_conversation(
            connection, chat_id, around_ts=_timestamp(arguments.get("around_ts")), limit=limit,
        )
        # Preserve the broker's reply shape without releasing bodies or handles.
        return {
            "chat_id": payload["chat_id"], "n_messages": payload["n_messages"],
            "messages": [
                {
                    "message_id": row["message_id"], "ts": row["ts"],
                    "is_from_me": row["is_from_me"], "sender": None, "text": None,
                    "has_attachment": row["has_attachment"], "attachment_kind": row["attachment_kind"],
                }
                for row in payload["messages"]
            ],
        }

    offset = _integer(arguments.get("offset", 0), 0, _MAX_SAFE_INT)
    if arguments.get("include_text", False) is not False:
        raise ValueError("The Seaglass reader does not return message text.")
    observed = _time.time()
    since = _timestamp(arguments.get("since_ts"), observed - 86400)
    before = _timestamp(arguments.get("before_ts"), observed)
    if since > before:
        raise ValueError("Invalid Seaglass time window.")
    newest = _newest_message_ts(connection)
    rows, _ = _read_recent_messages(
        connection, since_ts=since, before_ts=before, limit=limit + 1,
        offset=offset, chat_id=chat_id, include_text=False,
    )
    has_more = len(rows) > limit
    return {
        "source": "live_chat_db", "observed_at_ts": observed, "newest_source_ts": newest,
        "since_ts": since, "before_ts": before, "limit": limit, "offset": offset,
        "has_more": has_more, "next_offset": offset + limit if has_more else None,
        "messages": [
            {
                "message_id": row.rowid, "chat_id": row.chat_id, "ts": row.ts,
                "is_from_me": row.is_from_me, "sender": None, "has_attachment": row.has_attachment,
            }
            for row in rows[:limit]
        ],
    }
