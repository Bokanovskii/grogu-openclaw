import importlib.util
from contextlib import closing
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
from types import ModuleType
import unittest


REVISION = "b56b92dc3036884e294bb6dcb608503a8557d780"
HERE = Path(__file__).resolve().parent
APPLE_EPOCH = 978307200


def load_reader(source):
    spec = importlib.util.spec_from_file_location("grogu_seaglass_reader", source)
    reader = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(reader)
    return reader


class ReaderTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        root = Path(cls.enterClassContext(tempfile.TemporaryDirectory()))
        # Materialize only the reviewed import closure, not the upstream worktree.
        for path in (
            "seaglass/__init__.py",
            "seaglass/imessage/__init__.py",
            "seaglass/imessage/attributedbody.py",
            "seaglass/imessage/conversation.py",
            "seaglass/imessage/source.py",
        ):
            target = root / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(subprocess.check_output(
                ["git", "-C", SEAGLASS_GIT, "cat-file", "blob", f"{REVISION}:{path}"]
            ))
        sys.path.append(str(root))

        # The decoder has no reviewed dependency pin yet. It must not be used by
        # recent reads, or by conversation reads over these plain-text fixtures.
        stream = ModuleType("typedstream.stream")

        class UnavailableDecoder:
            @staticmethod
            def from_data(_):
                raise AssertionError("Synthetic proof must not decode attributed bodies.")

        stream.TypedStreamReader = UnavailableDecoder
        sys.modules["typedstream.stream"] = stream
        from seaglass.imessage.source import connect_readonly

        cls.reader = load_reader(HERE / "reader.py")
        db = root / "synthetic.db"
        with closing(sqlite3.connect(db)) as writer, writer:
            writer.executescript("""
                CREATE TABLE message (ROWID INTEGER PRIMARY KEY, text, attributedBody, date,
                    date_edited, date_retracted, is_from_me, handle_id, associated_message_type);
                CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, style);
                CREATE TABLE chat_message_join (chat_id, message_id);
                CREATE TABLE chat_handle_join (chat_id, handle_id);
                CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id);
                CREATE TABLE attachment (ROWID INTEGER PRIMARY KEY, filename);
                CREATE TABLE message_attachment_join (message_id, attachment_id);
                INSERT INTO handle VALUES (1, 'synthetic-handle@example.invalid');
                INSERT INTO chat_message_join VALUES (7, 1), (7, 2), (8, 3);
                INSERT INTO message VALUES
                    (1, 'synthetic private body', NULL, 400, NULL, NULL, 0, 1, 0),
                    (2, 'synthetic reply', NULL, 500000000000, NULL, NULL, 1, 1, 0),
                    (3, NULL, x'01', 600, NULL, NULL, 0, 1, 0);
            """)
        cls.db = cls.enterClassContext(closing(connect_readonly(db)))

    def test_recent_window_paginates_without_decoding_or_returning_bodies(self):
        window = {"since_ts": APPLE_EPOCH + 400, "before_ts": APPLE_EPOCH + 600, "limit": 1}
        page = self.reader.read(self.db, "recent_messages", {**window, "include_text": False})
        self.assertEqual(page["messages"], [{
            "message_id": 3, "chat_id": 8, "ts": APPLE_EPOCH + 600,
            "is_from_me": False, "sender": None, "has_attachment": False,
        }])
        self.assertTrue(page["has_more"])
        self.assertEqual(page["next_offset"], 1)
        next_page = self.reader.read(self.db, "recent_messages", {**window, "offset": 1})
        self.assertEqual([row["ts"] for row in next_page["messages"]], [APPLE_EPOCH + 500])

    def test_conversation_preserves_order_and_shape_without_text_or_handles(self):
        result = self.reader.read(self.db, "get_conversation", {
            "chat_id": 7, "limit": 2,
        })
        self.assertEqual(result, {"chat_id": 7, "n_messages": 2, "messages": [
            {
                "message_id": row_id, "ts": APPLE_EPOCH + seconds, "is_from_me": from_me,
                "sender": None, "text": None, "has_attachment": False, "attachment_kind": None,
            }
            for row_id, seconds, from_me in [(1, 400, False), (2, 500, True)]
        ]})
        anchored = self.reader.read(self.db, "get_conversation", {
            "chat_id": 7, "around_ts": APPLE_EPOCH + 400, "limit": 1,
        })
        self.assertEqual(anchored["messages"], result["messages"][:1])

    def test_unknown_commands_and_arguments_fail_before_any_database_access(self):
        for name, arguments in [
            *((name, {}) for name in (
                "search_messages", "index_status", "sync_index", "send_message", "--server", "__import__",
            )),
            ("recent_messages", {"chatDbSource": "/not-an-authorized-database"}),
            ("recent_messages", {"include_text": True}),
            ("recent_messages", {"limit": True}),
            ("recent_messages", {"limit": 101}),
            ("recent_messages", {"offset": -1}),
            ("recent_messages", {"since_ts": 2, "before_ts": 1}),
            ("get_conversation", {"chat_id": "7"}),
            ("get_conversation", {"chat_id": 2**53}),
            ("get_conversation", {"chat_id": 7, "around_ts": float("inf")}),
        ]:
            with self.subTest(name=name, arguments=arguments), self.assertRaises(ValueError):
                self.reader.read(None, name, arguments)


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("Pass a local Seaglass Git repository containing the pinned revision.")
    SEAGLASS_GIT = sys.argv.pop()
    unittest.main()
