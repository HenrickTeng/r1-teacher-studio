"""课堂学生遥控：只在教师电脑上开一个口，学生浏览器经这里发按键。"""

from __future__ import annotations

import json
import secrets
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

STATIC = Path(__file__).resolve().parent / "static"
STUDENT_FILES = {
    "student.html": "text/html; charset=utf-8",
    "student.js": "text/javascript; charset=utf-8",
    "student.css": "text/css; charset=utf-8",
}
HOLDER_STALE_S = 2.5


def lan_addresses() -> list[dict]:
    try:
        text = subprocess.check_output(["ip", "-4", "-o", "addr", "show"], text=True, timeout=2)
    except Exception:
        return []
    rows = []
    for line in text.splitlines():
        parts = line.split()
        if "inet" not in parts:
            continue
        ip = parts[parts.index("inet") + 1].split("/")[0]
        if ip.startswith("127."):
            continue
        note = "连机器人的网线，不要发给学生" if ip.startswith("192.168.123.") else "发给学生用浏览器打开"
        rows.append({"iface": parts[1], "ip": ip, "note": note})
    return rows


class ClassroomGate:
    def __init__(self, session, *, host: str = "0.0.0.0", port: int = 8766) -> None:
        self.session = session
        self.host = host
        self.port = int(port)
        self.open = False
        self.pin = ""
        self.needs_clear = False
        self.students: dict[str, dict] = {}
        self.holder = ""
        self.activity = "keyboard"
        self.last_twist = {"vx": 0.0, "vy": 0.0, "omega": 0.0}
        self._lock = threading.Lock()
        self._httpd: ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None

    def enable(self) -> None:
        with self._lock:
            if not self.open:
                self.pin = f"{secrets.randbelow(10000):04d}"
                self.students.clear()
                self.holder = ""
                self.activity = "keyboard"
                self.last_twist = {"vx": 0.0, "vy": 0.0, "omega": 0.0}
                self.open = True
        self._ensure_server()

    def mark_closed(self) -> None:
        with self._lock:
            self.open = False
            self.holder = ""
            self.activity = "keyboard"
            self.needs_clear = True

    def stop_server(self) -> None:
        httpd = self._httpd
        self._httpd = None
        if httpd is not None:
            httpd.shutdown()
            httpd.server_close()
        thread = self._thread
        if thread is not None and thread.is_alive() and thread is not threading.current_thread():
            thread.join(timeout=2)
        self._thread = None
        with self._lock:
            self.open = False
            self.pin = ""
            self.students.clear()
            self.holder = ""
            self.activity = "keyboard"

    def drop_holder(self) -> None:
        with self._lock:
            self.holder = ""
            self.activity = "keyboard"
            self.last_twist = {"vx": 0.0, "vy": 0.0, "omega": 0.0}

    def note_twist(self, vx: float, vy: float, omega: float) -> None:
        with self._lock:
            self.last_twist = {"vx": vx, "vy": vy, "omega": omega}

    def join(self, name: str, pin: str) -> dict:
        cleaned = " ".join((name or "").split())[:12]
        if not cleaned:
            return {"ok": False, "error": "请填写名字"}
        with self._lock:
            if not self.open:
                return {"ok": False, "error": "教师还没有开启学生控制"}
            if (pin or "").strip() != self.pin:
                return {"ok": False, "error": "口令不对"}
            if len(self.students) >= 30:
                return {"ok": False, "error": "教室里等待的人已经很多了"}
            token = secrets.token_urlsafe(18)
            self.students[token] = {"name": cleaned, "seen": time.time()}
            self._drop_stale_locked()
            return {"ok": True, "token": token, "name": cleaned, "classroom": self._public_locked(token)}

    def claim(self, token: str) -> dict:
        with self._lock:
            if not self._alive_locked(token):
                return {"ok": False, "error": "请重新加入"}
            self._drop_stale_locked()
            if self.holder and self.holder != token:
                return {"ok": False, "error": "已经有同学在控制", "classroom": self._public_locked(token)}
            if self.needs_clear:
                return {"ok": False, "error": "请等教师按「恢复」", "classroom": self._public_locked(token)}
            self.holder = token
            self.students[token]["seen"] = time.time()
            return {"ok": True, "classroom": self._public_locked(token)}

    def release(self, token: str) -> dict:
        stopped = False
        with self._lock:
            if self.holder == token:
                self.holder = ""
                self.activity = "keyboard"
                self.last_twist = {"vx": 0.0, "vy": 0.0, "omega": 0.0}
                stopped = True
            if token in self.students:
                self.students[token]["seen"] = time.time()
            payload = {"ok": True, "classroom": self._public_locked(token)}
        if stopped:
            self.session._stop_live_loop()
            try:
                self.session.backend.stop()
            except Exception:
                pass
        return payload

    def leave(self, token: str) -> dict:
        stopped = False
        with self._lock:
            if self.holder == token:
                self.holder = ""
                self.activity = "keyboard"
                stopped = True
            self.students.pop(token, None)
        if stopped:
            self.session._stop_live_loop()
            try:
                self.session.backend.stop()
            except Exception:
                pass
        return {"ok": True}

    def touch_holder(self, token: str) -> bool:
        with self._lock:
            if not self.open or self.holder != token:
                return False
            student = self.students.get(token)
            if student is None:
                self.holder = ""
                return False
            student["seen"] = time.time()
            return True

    def ping(self, token: str) -> dict:
        with self._lock:
            self._drop_stale_locked()
            if not self._alive_locked(token):
                return {"ok": False, "error": "请重新加入", "open": self.open}
            self.students[token]["seen"] = time.time()
            return {"ok": True, "classroom": self._public_locked(token)}

    def public_state(self, token: str) -> dict:
        with self._lock:
            return self._public_locked(token)

    def snapshot(self) -> dict:
        with self._lock:
            self._drop_stale_locked()
            now = time.time()
            students = []
            for token, student in self.students.items():
                students.append(
                    {
                        "name": student["name"],
                        "driving": token == self.holder,
                        "age_s": round(max(0.0, now - student["seen"]), 1),
                    }
                )
            students.sort(key=lambda item: (not item["driving"], item["name"]))
            holder_name = self.students.get(self.holder, {}).get("name", "") if self.holder else ""
            bound = self._bound_port()
            urls = []
            for row in lan_addresses():
                urls.append(
                    {
                        "url": f"http://{row['ip']}:{bound}/",
                        "iface": row["iface"],
                        "note": row["note"],
                    }
                )
            return {
                "open": self.open,
                "pin": self.pin if self.open else "",
                "port": bound,
                "needs_clear": self.needs_clear,
                "holder": holder_name,
                "activity": self.activity,
                "students": students,
                "twist": dict(self.last_twist),
                "urls": urls,
            }

    def _bound_port(self) -> int:
        if self._httpd is not None:
            return int(self._httpd.server_address[1])
        return self.port

    def _alive_locked(self, token: str) -> bool:
        return bool(self.open and token and token in self.students)

    def _drop_stale_locked(self) -> None:
        if not self.holder:
            return
        student = self.students.get(self.holder)
        if student is None or time.time() - student["seen"] > HOLDER_STALE_S:
            self.holder = ""
            self.activity = "keyboard"

    def _public_locked(self, token: str) -> dict:
        self._drop_stale_locked()
        student = self.students.get(token) or {}
        holder_name = self.students.get(self.holder, {}).get("name", "") if self.holder else ""
        driving = bool(token and token == self.holder)
        if not self.open:
            message = "教师已关闭学生控制"
        elif self.needs_clear:
            message = "教师已收回控制，请等教师按恢复"
        elif driving:
            message = "轮到你了"
        elif holder_name:
            message = f"正在控制的是{holder_name}"
        else:
            message = "还没有人控制，可以点「我来控制」"
        return {
            "open": self.open,
            "needs_clear": self.needs_clear,
            "you": student.get("name", ""),
            "driving": driving,
            "holder": holder_name,
            "activity": self.activity if driving else "keyboard",
            "message": message,
            "twist": dict(self.last_twist),
        }

    def _ensure_server(self) -> None:
        if self._thread is not None and self._thread.is_alive():
            return
        handler = student_handler(self)
        try:
            httpd = ThreadingHTTPServer((self.host, self.port), handler)
        except OSError as error:
            self.open = False
            raise RuntimeError(f"学生遥控口 {self.port} 打不开：{error}") from error
        httpd.daemon_threads = True
        self._httpd = httpd
        self._thread = threading.Thread(target=httpd.serve_forever, name="r1-student", daemon=True)
        self._thread.start()


def student_handler(gate: ClassroomGate) -> type[BaseHTTPRequestHandler]:
    class StudentHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args) -> None:
            return

        def do_GET(self) -> None:  # noqa: N802
            path = urlparse(self.path).path
            if path == "/video.mjpg":
                return self._mjpeg()
            if path in ("/", "/student.html"):
                return self._file("student.html")
            if path.startswith("/static/"):
                name = Path(path).name
                if name in STUDENT_FILES:
                    return self._file(name)
            self.send_error(404)

        def do_POST(self) -> None:  # noqa: N802
            path = urlparse(self.path).path
            payload = self._read_json()
            token = str(payload.get("token") or "")
            try:
                if path == "/api/student/join":
                    return self._json(gate.join(str(payload.get("name") or ""), str(payload.get("pin") or "")))
                if path == "/api/student/ping":
                    result = gate.ping(token)
                    if result.get("ok"):
                        result["status"] = gate.session.student_status()
                    return self._json(result)
                if path == "/api/student/claim":
                    return self._json(gate.claim(token))
                if path == "/api/student/release":
                    return self._json(gate.release(token))
                if path == "/api/student/leave":
                    return self._json(gate.leave(token))
                if path == "/api/student/teleop":
                    keys = payload.get("keys") or []
                    result = gate.session.student_teleop(
                        token,
                        [str(item) for item in keys],
                        slow=bool(payload.get("slow")),
                    )
                    return self._json(result)
                if path == "/api/student/activity":
                    return self._json(gate.session.student_set_activity(token, str(payload.get("activity") or "")))
                if path == "/api/student/catalog":
                    return self._json(gate.session.student_catalog(token))
                if path == "/api/student/preset":
                    return self._json(gate.session.student_preset(token, str(payload.get("preset") or "")))
                if path == "/api/student/program":
                    return self._json(gate.session.student_program(token, payload))
                if path == "/api/student/program/validate":
                    return self._json(gate.session.student_validate(token, payload))
                if path == "/api/student/program/inspect":
                    return self._json(gate.session.student_inspect(token, payload))
                if path == "/api/student/groups":
                    return self._json(
                        gate.session.student_save_group(
                            token,
                            str(payload.get("name") or ""),
                            [str(item) for item in payload.get("steps") or []],
                        )
                    )
                if path == "/api/student/groups/delete":
                    return self._json(gate.session.student_delete_group(token, str(payload.get("name") or "")))
                if path == "/api/student/text":
                    return self._json(gate.session.student_text(token, str(payload.get("text") or "")))
                if path == "/api/student/vision":
                    return self._json(gate.session.student_vision(token, str(payload.get("question") or "")))
                if path == "/api/student/listen":
                    return self._json(gate.session.student_listen(token))
            except Exception as error:
                return self._json({"ok": False, "error": str(error)})
            self.send_error(404)

        def _read_json(self) -> dict:
            length = int(self.headers.get("Content-Length") or 0)
            if length <= 0 or length > 100_000:
                return {}
            try:
                payload = json.loads(self.rfile.read(length).decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                return {}
            return payload if isinstance(payload, dict) else {}

        def _file(self, name: str) -> None:
            file = STATIC / name
            if not file.is_file():
                self.send_error(404)
                return
            data = file.read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", STUDENT_FILES[name])
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(data)

        def _json(self, payload: dict) -> None:
            data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            code = 200 if payload.get("ok", True) else 400
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(data)

        def _mjpeg(self) -> None:
            from urllib.parse import parse_qs

            token = (parse_qs(urlparse(self.path).query).get("token") or [""])[0]
            if not gate.open or token not in gate.students:
                self.send_error(403)
                return
            self.send_response(200)
            self.send_header("Content-Type", "multipart/x-mixed-replace; boundary=frame")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            try:
                while gate.open and token in gate.students:
                    jpeg = gate.session.camera.jpeg or b""
                    self.wfile.write(b"--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ")
                    self.wfile.write(str(len(jpeg)).encode())
                    self.wfile.write(b"\r\n\r\n")
                    self.wfile.write(jpeg)
                    self.wfile.write(b"\r\n")
                    self.wfile.flush()
                    time.sleep(0.07)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, TimeoutError):
                return

    return StudentHandler
