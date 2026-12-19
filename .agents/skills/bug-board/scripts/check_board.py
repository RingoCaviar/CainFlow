"""Run from the skill or any project. Uses temporary databases only."""
import json
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from contextlib import redirect_stdout
from io import StringIO
from unittest.mock import patch

sys.dont_write_bytecode = True
from board import Board, Conflict, main

PNG = {"base64": "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="}


class FeedbackTest(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.board = Board(self.root)
        self.item = self.board.change(dict(board=self.board.key, action="create", title="预览图空白", priority="重要"))

    def change(self, action, note="", actor="用户"):
        self.item = self.board.change(dict(board=self.board.key, id=1, version=self.item["version"],
                                          action=action, note=note), actor)

    def cli(self, *args):
        output = StringIO()
        with patch.object(sys, "argv", ["board.py", "--root", str(self.root), *args]), redirect_stdout(output):
            main()
        return json.loads(output.getvalue())

    def test_roundtrip(self):
        self.assertEqual(self.cli("list")["items"][0]["title"], "预览图空白")
        self.item = self.cli("start", "1", "--version", "1", "--board", self.board.key)
        self.item = self.cli("review", "1", "--version", "2", "--board", self.board.key, "--note", "已修复，打开预览")
        with self.assertRaises(Conflict):
            self.change("pass", actor="Agent")
        with self.assertRaises(ValueError):
            self.change("reject", "  ")
        self.change("reject", "第二张图仍空白")
        self.change("start", actor="Agent")
        self.change("review", "验证了第二张图", actor="Agent")
        self.change("pass")
        saved = self.cli("show", "1")
        self.assertEqual(saved["status"], "已通过")
        self.assertEqual(saved["history"][3]["note"], "第二张图仍空白")
        self.assertEqual(saved["version"], 7)
        self.change("reject", "重新出现")
        self.assertEqual(self.item["status"], "需修改")

    def test_screenshots(self):
        fields = dict(board=self.board.key, title="带截图", priority="普通")
        item = self.board.change(dict(fields, action="create", images=[PNG, PNG]))
        first, second = item["images"]
        self.assertEqual(self.cli("show", "2")["images"], [first, second])
        with self.assertRaises(ValueError):
            self.board.change(dict(fields, action="create", images=[first]))
        saved = self.board.change(dict(fields, action="edit", id=2, version=1, images=[second]))
        self.assertFalse((self.board.images / first).exists())
        self.assertTrue((self.board.images / second).exists())
        self.assertEqual(saved["images"], [second])
        # Older clients may omit the field when editing text.
        self.board.change(dict(fields, action="edit", id=2, version=2))
        self.assertEqual(self.board.read(2)["images"], [second])

    def test_invalid_screenshots_rollback(self):
        for images in ([PNG, {"base64": "dGV4dA=="}], [PNG] * 9, ["../board.sqlite3"]):
            with self.assertRaises(ValueError):
                self.board.change(dict(board=self.board.key, action="edit", id=1, version=1,
                                       title="无效截图", priority="普通", images=images))
            self.assertEqual(list(self.board.images.iterdir()), [])
            self.assertEqual(self.board.read(1), self.item)

    def test_stale_and_isolation(self):
        other = Board(self.root / "elsewhere")
        with self.assertRaises(Conflict):
            other.change(dict(board=self.board.key, action="create", title="错误项目", priority="普通"))
        self.assertFalse(other.read()["items"])
        self.change("ask", "窗口尺寸？", "Agent")
        self.change("reject", "800 × 600")
        with self.assertRaises(Conflict):
            self.cli("start", "1", "--version", "1", "--board", self.board.key)
        self.assertEqual(self.board.read(1)["version"], 3)
        self.assertTrue((self.board.db.parent / ".gitignore").exists())


if __name__ == "__main__":
    unittest.main()
