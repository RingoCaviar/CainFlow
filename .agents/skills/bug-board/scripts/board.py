"""Project-local feedback board. Python 3.9+, standard library only."""
import argparse
import base64
import json
import os
import re
import secrets
import socket
import sqlite3
import sys
import webbrowser
import zlib
from contextlib import ExitStack, closing
from datetime import datetime, timezone
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ASSETS = Path(__file__).resolve().parents[1] / "assets"
FILES = {"/": ("index.html", "text/html"), "/board.css": ("board.css", "text/css"),
         "/board.js": ("board.js", "text/javascript")}
TRANSITIONS = {
    "start": ({"未处理", "需修改", "待补充"}, "处理中"),
    "review": ({"处理中"}, "待复审"),
    "ask": ({"未处理", "处理中", "需修改"}, "待补充"),
    "reject": ({"待复审", "已通过", "待补充"}, "需修改"),
    "pass": ({"待复审"}, "已通过"),
}
FIELDS = {"title": 160, "description": 12000, "steps": 6000, "expected": 6000, "priority": 4}
MAX_IMAGE = 8 * 1024 * 1024
MAX_TOTAL = 24 * 1024 * 1024
IMAGE_NAME = re.compile(r"[0-9a-f]{32}\.(png|jpg|webp)")
IMAGE_TYPES = {"png": "image/png", "jpg": "image/jpeg", "webp": "image/webp"}


def decode_image(value):
    try:
        raw = base64.b64decode(value, validate=True)
    except ValueError:
        raise ValueError("图片数据无效，请重新粘贴。") from None
    if len(raw) > MAX_IMAGE:
        raise ValueError("单张截图不能超过 8 MB。")
    if raw.startswith(b"\x89PNG\r\n\x1a\n") and raw[12:16] == b"IHDR":
        return raw, "png"
    if raw.startswith(b"\xff\xd8\xff"):
        return raw, "jpg"
    if raw.startswith(b"RIFF") and raw[8:12] == b"WEBP":
        return raw, "webp"
    raise ValueError("请粘贴 PNG、JPEG 或 WebP 图片。")


class Conflict(ValueError):
    pass


def clean(data, key, limit, required=False):
    value = data.get(key, "")
    if not isinstance(value, str) or len(value) > limit or (required and not value.strip()):
        raise ValueError(f"请检查 {key} 字段，最多 {limit} 字。")
    return value.strip()


class Board:
    def __init__(self, root):
        self.project = root.name or "Project"
        folder = root / ".scratch" / "bug-board" / "local"
        folder.mkdir(parents=True, exist_ok=True)
        ignore = folder / ".gitignore"
        if not ignore.exists():
            ignore.write_text("*\n", encoding="utf-8")
        self.db = folder / "board.sqlite3"
        self.images = folder / "images"
        self.images.mkdir(exist_ok=True)
        with closing(sqlite3.connect(self.db)) as db, db:
            db.execute("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)")
            db.execute("INSERT OR IGNORE INTO meta VALUES ('board', ?)", (secrets.token_hex(8),))
            self.key = db.execute("SELECT value FROM meta WHERE key='board'").fetchone()[0]
            db.execute("CREATE TABLE IF NOT EXISTS issues (id INTEGER PRIMARY KEY, body TEXT NOT NULL)")

    def read(self, issue_id=None):
        with closing(sqlite3.connect(self.db)) as db:
            if issue_id is not None:
                row = db.execute("SELECT body FROM issues WHERE id=?", (issue_id,)).fetchone()
                if not row:
                    raise ValueError("问题不存在，请确认编号和项目。")
                return json.loads(row[0])
            items = [json.loads(row[0]) for row in db.execute("SELECT body FROM issues ORDER BY id DESC")]
            return {"project": self.project, "board": self.key, "items": items}

    def save_images(self, entries, existing, rollback):
        if not isinstance(entries, list) or len(entries) > 8:
            raise ValueError("每个问题最多添加 8 张截图。")
        result, total = [], 0
        for entry in entries:
            if isinstance(entry, str) and entry in existing and entry not in result and IMAGE_NAME.fullmatch(entry):
                name = entry
                total += (self.images / name).stat().st_size
            elif isinstance(entry, dict) and isinstance(entry.get("base64"), str):
                raw, ext = decode_image(entry["base64"])
                total += len(raw)
                name = secrets.token_hex(16) + "." + ext
                path = self.images / name
                with path.open("xb") as out:
                    rollback.callback(path.unlink, missing_ok=True)
                    out.write(raw)
            else:
                raise ValueError("截图引用无效。")
            if total > MAX_TOTAL:
                raise ValueError("截图合计不能超过 24 MB。")
            result.append(name)
        return result

    def change(self, data, actor="用户"):
        if not isinstance(data, dict) or data.get("board") != self.key:
            raise Conflict("项目已变化，请重新打开反馈板。")
        action = clean(data, "action", 20, True)
        removed = set()
        with ExitStack() as rollback, closing(sqlite3.connect(self.db)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            if action == "create":
                issue_id = db.execute("INSERT INTO issues(body) VALUES ('{}')").lastrowid
                item = {"id": issue_id, "version": 0, "status": "未处理", "history": []}
            else:
                issue_id = data.get("id")
                if type(issue_id) is not int or not 0 < issue_id <= 2**63 - 1:
                    raise ValueError("无效的问题编号。")
                row = db.execute("SELECT body FROM issues WHERE id=?", (issue_id,)).fetchone()
                if not row or json.loads(row[0])["version"] != data.get("version"):
                    raise Conflict("这张卡片已更新。请保留输入内容，关闭后重新打开核对。")
                item = json.loads(row[0])
            if action in ("create", "edit"):
                if item["status"] == "已通过":
                    raise ValueError("请先重新打开此问题。")
                fields = {k: clean(data, k, n, k in ("title", "priority")) for k, n in FIELDS.items()}
                if fields["priority"] not in ("普通", "重要", "紧急"):
                    raise ValueError("优先级无效。")
                item.update(fields)
                if "images" in data:
                    old = item.get("images", [])
                    item["images"] = self.save_images(data["images"], old, rollback)
                    removed = set(old) - set(item["images"])
                note = "提交问题" if action == "create" else "更新问题描述"
            elif action in TRANSITIONS:
                allowed, status = TRANSITIONS[action]
                if item["status"] not in allowed or (actor == "Agent" and action in ("pass", "reject")):
                    raise Conflict("当前状态不允许此操作。")
                note = clean(data, "note", 6000, action != "pass" and action != "start")
                item["status"] = status
            else:
                raise ValueError("未知操作。")
            item["version"] += 1
            item["updated"] = datetime.now(timezone.utc).isoformat()
            item["history"].append({"time": item["updated"], "actor": actor, "status": item["status"],
                                    "action": action, "note": note})
            db.execute("UPDATE issues SET body=? WHERE id=?", (json.dumps(item, ensure_ascii=False), issue_id))
            db.commit()
            rollback.pop_all()
        for name in removed:
            if IMAGE_NAME.fullmatch(name):
                try:
                    (self.images / name).unlink(missing_ok=True)
                except OSError:
                    print("无法清理已移除的本地截图", name, file=sys.stderr)
        return item


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, status, body, mime="application/json"):
        if not isinstance(body, bytes):
            body = json.dumps(body, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", mime if mime.startswith("image/") else mime + "; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy", "default-src 'self'; img-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.headers.get("Host") != self.server.host:
            return self.reply(403, {})
        if self.path in FILES:
            name, mime = FILES[self.path]
            return self.reply(200, (ASSETS / name).read_bytes(), mime)
        if self.path == "/identity":
            return self.reply(200, {"board": self.server.board.key})
        if self.path == "/api":
            return self.reply(200, self.server.board.read())
        if self.path.startswith("/images/"):
            name = self.path[len("/images/"):]
            match = IMAGE_NAME.fullmatch(name)
            if match:
                try:
                    raw = (self.server.board.images / name).read_bytes()
                except OSError:
                    return self.reply(404, {})
                return self.reply(200, raw, IMAGE_TYPES[match[1]])
        self.reply(404, {})

    def do_POST(self):
        if (self.path != "/api" or self.headers.get("Host") != self.server.host
                or self.headers.get("Origin") != "http://" + self.server.host
                or self.headers.get_content_type() != "application/json"):
            return self.reply(403, {"error": "只允许从本机反馈板操作。"})
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 200000 + MAX_TOTAL * 4 // 3:
                raise ValueError("请检查输入长度。")
            data = json.loads(self.rfile.read(size))
            self.reply(200, self.server.board.change(data))
        except Conflict as exc:
            self.reply(409, {"error": str(exc)})
        except (ValueError, RecursionError) as exc:
            self.reply(400, {"error": str(exc)})
        except sqlite3.Error:
            self.reply(503, {"error": "本地数据库暂时不可写，请稍后重试。"})
        except OSError:
            self.reply(503, {"error": "截图读写失败，请检查磁盘空间或移除失效截图。"})


class LocalServer(ThreadingHTTPServer):
    # Windows allows two listeners on one port with SO_REUSEADDR.
    allow_reuse_address = os.name != "nt"

    def server_bind(self):
        if os.name == "nt":
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()


def serve(board, launch=False):
    base = 20000 + zlib.crc32(os.fsencode(board.db)) % 20000
    for port in range(base, base + 32):
        host = f"127.0.0.1:{port}"
        url = f"http://{host}/"
        try:
            server = LocalServer(("127.0.0.1", port), Handler)
        except OSError:
            try:
                with closing(HTTPConnection("127.0.0.1", port, timeout=0.5)) as client:
                    client.request("GET", "/identity")
                    if json.loads(client.getresponse().read(512)).get("board") != board.key:
                        continue
            except Exception:
                continue
            print("READY " + url, flush=True)
            if launch:
                webbrowser.open(url)
            return
        with server:
            server.host, server.board = host, board
            print("READY " + url, flush=True)
            if launch:
                webbrowser.open(url)
            server.serve_forever()
        return
    raise SystemExit("本地端口不可用。")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path.cwd())
    commands = parser.add_subparsers(dest="command", required=True)
    for name in ("open", "serve", "list"):
        commands.add_parser(name)
    commands.add_parser("show").add_argument("id", type=int)
    for action in ("start", "review", "ask"):
        command = commands.add_parser(action)
        command.add_argument("id", type=int)
        command.add_argument("--board", required=True)
        command.add_argument("--version", required=True, type=int)
        command.add_argument("--note", required=action != "start", default="")
    args = parser.parse_args()
    root = args.root.resolve(strict=True)
    board = Board(root)
    if args.command in ("serve", "open"):
        return serve(board, args.command == "open")
    if args.command == "list":
        result = board.read()
        result["items"] = [{k: issue[k] for k in ("id", "version", "status", "priority", "title")}
                           for issue in result["items"]]
    elif args.command == "show":
        result = {"board": board.key, "project": board.project, **board.read(args.id)}
    else:
        result = board.change(dict(vars(args), action=args.command), actor="Agent")
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    try:
        main()
    except ValueError as exc:
        raise SystemExit(str(exc))
    except KeyboardInterrupt:
        pass
