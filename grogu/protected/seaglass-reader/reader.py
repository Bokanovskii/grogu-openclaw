"""Staged read dispatcher for the native Seaglass companion; not a CLI."""

import json as _json
import sys as _sys
from sqlite3 import Connection as _Connection

from seaglass.imessage.conversation import fetch_conversation as _fetch_conversation
from seaglass.imessage.source import newest_message_ts as _newest_message_ts
from seaglass.imessage.window import count as _count
from seaglass.imessage.window import parse_cursor as _parse_cursor
from seaglass.imessage.window import read_page as _read_page
from seaglass.imessage.window import resolve_window as _resolve_window
from seaglass.imessage.window import validate_filters as _validate_filters


_MAX_SAFE_INT = (1 << 53) - 1
MAX_ROWS = 50
MAX_TEXT = 2000
# Sizes count bytes after the host's ASCII JSON and the tool result's second
# JSON encoding, which the owner tool limits to 24 KiB with its own wrapper.
MAX_TEXT_BYTES = 6 * 1024
MAX_REPLY_BYTES = 16 * 1024
_WINDOW = {"day", "since", "until"}
_FILTERS = {"chat_id", "handle"}
_ARGUMENTS = {
    "recent_messages": _WINDOW | _FILTERS | {"limit", "cursor", "include_text"},
    "count_messages": _WINDOW | _FILTERS,
    "search_messages": _WINDOW | _FILTERS | {"query", "limit", "cursor"},
    "get_conversation": {"chat_id", "around_ts", "limit"},
}


def _integer(value, minimum, maximum):
    if type(value) is not int or not minimum <= value <= maximum:
        raise ValueError("Invalid Seaglass integer argument.")
    return value


def _timestamp(value):
    if value is None:
        return None
    if type(value) not in (int, float) or not -_sys.float_info.max <= value <= _sys.float_info.max:
        raise ValueError("Invalid Seaglass timestamp.")
    return value


def _encoded(text):
    return len(_json.dumps(_json.dumps(text)[1:-1])) - 2


def _text(value):
    if value is None:
        return value, False
    text = value[:MAX_TEXT]
    if _encoded(text) > MAX_TEXT_BYTES:
        used = 0
        for end, character in enumerate(text):
            used += _encoded(character)
            if used > MAX_TEXT_BYTES:
                text = text[:end]
                break
    return text, len(text) < len(value)


def _size(value):
    return _encoded(_json.dumps(value, separators=(",", ":")))


def _messages(connection, name, arguments, chat_id, handle):
    window = _resolve_window(
        day=arguments.get("day"), since=arguments.get("since"), until=arguments.get("until"),
    )
    if name == "count_messages":
        return {
            "since": window.since, "until": window.until,
            **_count(connection, window, chat_id=chat_id, handle=handle),
        }
    limit = _integer(arguments.get("limit", MAX_ROWS if name == "recent_messages" else 20), 1, MAX_ROWS)
    cursor = arguments.get("cursor")
    if cursor is not None:
        _parse_cursor(cursor)
    include_text = arguments.get("include_text", True)
    if type(include_text) is not bool:
        raise ValueError("Invalid Seaglass include_text argument.")
    query = None
    if name == "search_messages":
        query = arguments.get("query")
        if type(query) is not str:
            raise ValueError("Invalid Seaglass search query.")
        include_text = True
    newest = _newest_message_ts(connection) if name == "recent_messages" else None
    rows, next_cursor = _read_page(
        connection, window, limit=limit, cursor=cursor, chat_id=chat_id, handle=handle,
        contains=query, include_text=include_text,
    )
    reply = {"since": window.since, "until": window.until, "limit": limit, "next_cursor": None, "messages": []}
    if name == "recent_messages":
        reply = {"source": "live_chat_db", "newest_source_ts": newest, **reply}
    else:
        reply["query"] = query
    used = _size(reply) + 64
    for row in rows:
        message = {
            "message_id": row.rowid, "chat_id": row.chat_id, "ts": row.ts,
            "is_from_me": row.is_from_me, "handle": row.handle, "has_attachment": row.has_attachment,
        }
        if include_text:
            message["text"], truncated = _text(row.text)
            if truncated:
                message["text_truncated"] = True
        size = _size(message) + 1
        if reply["messages"] and used + size > MAX_REPLY_BYTES:
            # Resume after the last row that fit.
            reply["next_cursor"] = reply["messages"][-1].pop("_cursor")
            for kept in reply["messages"]:
                kept.pop("_cursor", None)
            return reply
        used += size
        message["_cursor"] = row.cursor
        reply["messages"].append(message)
    for kept in reply["messages"]:
        kept.pop("_cursor")
    reply["next_cursor"] = next_cursor
    return reply


def read(connection: _Connection, name: str, arguments: dict[str, object]) -> dict:
    """Dispatch one owner read using the host's read-only connection."""
    allowed = _ARGUMENTS.get(name) if type(name) is str else None
    if allowed is None:
        raise ValueError("Unknown Seaglass reader command.")
    if type(arguments) is not dict or arguments.keys() - allowed:
        raise ValueError("Invalid Seaglass reader arguments.")

    chat_id = arguments.get("chat_id")
    if chat_id is not None or name == "get_conversation":
        chat_id = _integer(chat_id, -_MAX_SAFE_INT, _MAX_SAFE_INT)
    if name != "get_conversation":
        handle = arguments.get("handle")
        _validate_filters(chat_id, handle)
        return _messages(connection, name, arguments, chat_id, handle)

    limit = _integer(arguments.get("limit", MAX_ROWS), 1, MAX_ROWS)
    payload = _fetch_conversation(
        connection, chat_id, around_ts=_timestamp(arguments.get("around_ts")), limit=limit,
    )
    messages = []
    used = 64
    # Newest rows matter most; drop the oldest if the reply would be too large.
    for row in reversed(payload["messages"]):
        text, truncated = _text(row["text"])
        message = {
            "message_id": row["message_id"], "ts": row["ts"], "is_from_me": row["is_from_me"],
            "handle": row["sender"], "text": text,
            "has_attachment": row["has_attachment"], "attachment_kind": row["attachment_kind"],
        }
        if truncated:
            message["text_truncated"] = True
        used += _size(message) + 1
        if messages and used > MAX_REPLY_BYTES:
            break
        messages.append(message)
    messages.reverse()
    return {"chat_id": payload["chat_id"], "n_messages": len(messages), "messages": messages}
