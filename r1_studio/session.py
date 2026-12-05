from __future__ import annotations

import json
import math
import threading
import time
from pathlib import Path

from r1_agent.catalog import Catalog, load_catalog
from r1_agent.executor import Executor
from r1_agent.planner import (
    DeepSeekPlanner,
    RulePlanner,
    load_deepseek_key,
    load_deepseek_model,
    load_deepseek_url,
)
from r1_studio.camera import FrameSource
from r1_studio.body import BodyPilot
from r1_studio.gestures import GestureCommand, GesturePilot, classify_hand
from r1_studio.operator import OperatorLock
from r1_studio.presets import PRESETS
from r1_studio.programs import (
    ProgramError,
    apply_custom_groups,
    expand_steps,
    load_groups_file,
    load_program,
    save_groups_file,
    validate_group_name,
)
from r1_studio.motion_library import (
    MotionError,
    export_motion,
    human_deg_to_rad,
    import_motion,
    load_library,
    sample_human_deg,
    save_library,
    summarize,
    timeline,
)
from r1_studio.skillpack import SkillError, build_skill_zip, compile_python, expand_workflow, groups_by_id, load_skill_zip
from r1_studio.teleop import clamp_twist, keys_to_twist, twist_duration
from r1_studio.proximity import GREET_CONTEXT, GreetPilot, drop_locomotion
from r1_studio.vision import (
    Detection,
    ask_campus,
    is_vision_intent,
    load_campus_text,
)

WALK_MODES = frozenset({"teleop", "gesture", "vision", "blocks", "agent", "imitate", "greet", "skills", "classroom"})
STUDIO_MODES = WALK_MODES | {"idle", "wrestle"}
WRESTLE_LEAVE_HINT = (
    "扳手腕需要遥控器把 R1 切到调试模式。调试结束后，教师操作台用的走跑控制会失效，"
    "必须先给 R1 关机再开机，确认站稳走跑后，再在本页点「已重新开机」。网页不能替你开机。"
)


class StudioSession:
    def __init__(
        self,
        *,
        backend,
        camera: FrameSource,
        hardware: bool,
        listen_robot=None,
        groups_path: Path,
        scene: str = "",
        mirrored_camera: bool = True,
        face_to_face: bool = True,
        preview_window: bool = False,
        interface: str = "auto",
        camera_source: str = "laptop",
        laptop_index: int = 0,
        student_host: str = "0.0.0.0",
        student_port: int = 8766,
    ) -> None:
        self.backend = backend
        self.camera = camera
        self.hardware = hardware
        self.listen_robot = listen_robot
        self.groups_path = groups_path
        self.base_catalog = load_catalog()
        if scene:
            from r1_agent.catalog import load_scene_pack, merge_scene

            self.base_catalog = merge_scene(self.base_catalog, load_scene_pack(scene))
        self.custom_groups = load_groups_file(groups_path)
        self.motion_path = groups_path.parent / "motion_library.json"
        self.skill_dir = groups_path.parent / "skill_library"
        try:
            self.motion_groups = load_library(self.motion_path)
        except (OSError, json.JSONDecodeError, MotionError):
            self.motion_groups = []
        self._arm_pose: dict | None = None
        self._motion_stop = threading.Event()
        self.mode = "idle"
        from r1_studio.classroom import ClassroomGate

        self.classroom = ClassroomGate(self, host=student_host, port=student_port)
        self.busy = False
        self.last_error = ""
        self.last_reply = "教师控制台已就绪。遥控器急停请一直握在手里。"
        self.last_vision: dict = {}
        self.llm_key = load_deepseek_key()
        self.llm_url = load_deepseek_url()
        self.llm_model = load_deepseek_model()
        self.campus_base = load_campus_text("context.txt")
        self.campus_library = load_campus_text("library.txt")
        self.campus_extra = ""
        self.library_on = False
        self.vision_turns: list[dict[str, str]] = []
        self.gesture_label = "手势未开启"
        self.gesture_detail = {
            "poses": [],
            "kind": "idle",
            "label": "手势未开启",
            "vx": 0.0,
            "vy": 0.0,
            "omega": 0.0,
            "operator": "off",
            "operator_label": "",
            "strategy": "hands",
            "issued": False,
            "skip": "",
        }
        self._last_gesture_drive = 0.0
        self._lock = threading.Lock()
        self._pilot = GesturePilot(mirrored=mirrored_camera, face_to_face=face_to_face)
        self._body = BodyPilot()
        self._hands = None
        self._pose = None
        self._detector = None
        self._operator = OperatorLock(enabled=False)
        self._last_persons: list[tuple[float, float, float, float]] = []
        self._person_tick = 0
        self._operator_was_locked = False
        self._stop_live = threading.Event()
        self._live_thread: threading.Thread | None = None
        self.preview_window = preview_window
        self.mirrored_camera = mirrored_camera
        self._interface = interface
        self.camera_source = "synthetic" if camera.label.startswith("无摄像头") else camera_source
        self.laptop_index = laptop_index
        if self.camera_source == "synthetic":
            self.last_reply = "还没打开摄像头。在画面下方点「笔记本摄像头」或「R1 机载摄像头」。"
        self._twist_lock = threading.Lock()
        self._last_twist_t = 0.0
        self._want_move = False
        self._deadman_stop = threading.Event()
        self._deadman = threading.Thread(target=self._deadman_loop, daemon=True)
        self._deadman.start()
        self._gesture_busy = False
        self.r1_needs_reboot = False
        self.imitate_label = "动作模仿未开启"
        self.greet_label = "近距迎宾未开启"
        self.greet_detail: dict = {
            "distance_m": None,
            "zone": "unknown",
            "source": "",
            "pose": "none",
            "note": "",
        }
        self._greet = GreetPilot()
        self._greet_busy = False
        self._dialog_planner: DeepSeekPlanner | None = None
        self._dialog_key = ""
        self.camera.start()

    def campus_context(self) -> str:
        parts = [self.campus_base]
        if self.library_on:
            parts.append(self.campus_library)
        if self.campus_extra.strip():
            parts.append(self.campus_extra.strip())
        return "\n\n".join(part for part in parts if part)

    def configure_campus(
        self,
        *,
        api_key: str | None = None,
        api_url: str | None = None,
        model: str | None = None,
        extra: str | None = None,
        library_on: bool | None = None,
    ) -> dict:
        if api_key is not None and api_key.strip():
            self.llm_key = api_key.strip()
        if api_url is not None and api_url.strip():
            from r1_agent.planner import normalize_chat_url

            self.llm_url = normalize_chat_url(api_url)
        if model is not None and model.strip():
            self.llm_model = model.strip()
        if extra is not None:
            self.campus_extra = extra
        if library_on is not None:
            self.library_on = bool(library_on)
        self.last_reply = "已保存校园识别设置。" + (
            "已加载图书馆平面。" if self.library_on else "当前没有图书馆内部平面，问路时只给类型和方向。"
        )
        return self.state()

    @property
    def catalog(self) -> Catalog:
        return apply_custom_groups(self.base_catalog, self.custom_groups)

    def state(self) -> dict:
        return {
            "mode": self.mode,
            "hardware": self.hardware,
            "robot_ready": True if not hasattr(self.backend, "ready") else bool(self.backend.ready),
            "busy": self.busy,
            "camera": self.camera.label,
            "camera_source": self.camera_source,
            "reply": self.last_reply,
            "error": self.last_error,
            "gesture": self.gesture_label,
            "gesture_detail": self.gesture_detail,
            "vision": self.last_vision,
            "campus": {
                "has_key": bool(self.llm_key),
                "url": self.llm_url,
                "model": self.llm_model,
                "library_on": self.library_on,
                "context": self.campus_context(),
                "turns": list(self.vision_turns[-12:]),
                "dialog": list(self._dialog_planner._turns[-12:]) if self._dialog_planner else [],
            },
            "groups": self.custom_groups,
            "motions": summarize(self.motion_groups),
            "presets": PRESETS,
            "r1_needs_reboot": self.r1_needs_reboot,
            "imitate": self.imitate_label,
            "greet": self.greet_label,
            "greet_detail": dict(self.greet_detail),
            "classroom": self.classroom.snapshot(),
        }

    def debug_stereo(self) -> dict:
        from r1_studio.depth import inspect_stereo

        frame, _jpeg = self.camera.snapshot()
        info, preview = inspect_stereo(frame)
        info["camera"] = self.camera.label
        info["camera_source"] = self.camera_source
        if preview is not None:
            try:
                import cv2

                cv2.imwrite("/tmp/r1_sgbm_local.jpg", preview)
                info["preview"] = "/tmp/r1_sgbm_local.jpg"
            except Exception:
                pass
        return info

    def catalog_payload(self) -> dict:
        catalog = self.catalog
        return {
            "actions": [
                {
                    "name": action.name,
                    "title": action.title,
                    "kind": action.kind,
                    "aliases": list(action.aliases),
                }
                for action in catalog.actions.values()
            ],
            "compositions": self.base_catalog.compositions,
            "speech": catalog.speech,
        }

    def set_mode(self, mode: str) -> None:
        if mode not in STUDIO_MODES:
            raise ProgramError("未知模式")
        if mode in WALK_MODES and self.r1_needs_reboot:
            raise ProgramError(WRESTLE_LEAVE_HINT)
        previous = self.mode
        leaving_class = previous == "classroom" and mode != "classroom"
        if leaving_class:
            self.classroom.mark_closed()
            try:
                self.backend.soft_estop()
            except Exception:
                pass
        self._shutdown_activity()
        self.mode = mode
        self.busy = False
        self.last_error = ""
        self._sync_preview_mirror()
        if leaving_class:
            self.classroom.stop_server()
        if mode == "wrestle":
            self.r1_needs_reboot = True
            self.last_reply = WRESTLE_LEAVE_HINT
            return
        if mode == "gesture":
            self._last_gesture_drive = 0.0
            self._operator.reset()
            self._body.reset()
            self._start_live()
            self.gesture_label = (
                "请侧平举或双手上举，用全身姿势锁定"
                if self.camera_source == "r1"
                else "手势操作已开启"
            )
            return
        if mode == "imitate":
            self._start_live()
            self.imitate_label = "动作模仿已开启。人的右手 → 机器人左臂。"
            self.last_reply = self.imitate_label
            if self.hardware:
                threading.Thread(target=self._imitate_prepare, daemon=True).start()
            return
        if mode == "skills":
            self.last_reply = "技能与动作库已开启。回放、技能包和 Python 会发给 R1。记关键帧请另外开动作模仿。"
            return
        if mode == "teleop":
            self.last_reply = "键盘遥控已开启。请先点一下旁边的 QWEASD 格子，浏览器才会接收按键。"
            return
        if mode == "agent":
            self.last_reply = "课堂语音问答已开启。可以打字或听一轮，和单独跑 r1-agent 一样。"
            return
        if mode == "greet":
            self._greet.reset()
            self._start_live()
            self.greet_label = "近距迎宾已开启。距离按偏近来用，半米内请退后，贴脸停手。不会走路。"
            self.last_reply = self.greet_label + " 语音和打字会接上刚才的迎宾上下文。"
            return
        if mode == "classroom":
            try:
                self.classroom.enable()
            except Exception as error:
                self.mode = "idle"
                self.classroom.stop_server()
                self.last_error = str(error)
                raise ProgramError(str(error)) from error
            self.last_reply = "学生控制已开启。学生用浏览器打开下面的地址并输入口令，不必安装 Ubuntu。"
            if self.classroom.needs_clear:
                self.last_reply += " 当前仍是软急停，请先按顶栏「恢复」，学生才能走。"
            return
        if mode == "idle":
            self.gesture_label = "手势未开启"
            self.imitate_label = "动作模仿未开启"
            self.greet_label = "近距迎宾未开启"
            if leaving_class:
                self.last_reply = "学生控制已关闭，并已软急停。按顶栏「恢复」后再操作机器人。"

    def _shutdown_activity(self) -> None:
        """切换功能时把上一套后台整段停掉，求稳，卡顿可以接受。"""
        self._stop_live_loop()
        if self._live_thread is not None and not self._live_thread.is_alive():
            self._live_thread = None
        with self._twist_lock:
            self._want_move = False
        self.busy = False
        try:
            self.backend.stop()
        except Exception:
            pass

    def _stop_backend_quiet(self) -> None:
        try:
            self.backend.stop()
        except Exception:
            pass

    def clear_wrestle_reboot(self) -> dict:
        self.r1_needs_reboot = False
        self.last_reply = "已记录：R1 重新开机并回到走跑。可以再点「开始」。"
        self.last_error = ""
        return self.state()

    def _ensure_walk_ok(self) -> None:
        if self.r1_needs_reboot:
            raise ProgramError(WRESTLE_LEAVE_HINT)

    def _imitate_prepare(self) -> None:
        try:
            robot = getattr(self.backend, "robot", None) or self.listen_robot
            if robot is None:
                self.backend.goto_ready(1.0)
                return
            if hasattr(robot, "require_walk_run"):
                robot.require_walk_run()
            self.backend.goto_ready(2.5)
            self.last_reply = (
                "已回课堂准备姿态。"
                if self.mode == "skills"
                else "已回课堂准备姿态，开始跟臂。"
            )
        except Exception as error:
            self.last_error = str(error)
            self.imitate_label = f"跟臂准备失败：{error}"

    def switch_camera(self, source: str, camera: int = 0) -> dict:
        source = (source or "").strip().lower()
        if source not in ("laptop", "r1"):
            raise ProgramError("画面源请选笔记本摄像头或 R1 机载摄像头")
        if self.mode != "idle":
            self.set_mode("idle")
        from r1_studio.camera import open_camera

        index = int(camera if camera else self.laptop_index)
        new = open_camera(
            camera=None if source == "r1" else index,
            r1_camera=source == "r1",
            interface=self._interface,
            synthetic=False,
        )
        new.start()
        old = self.camera
        self.camera = new
        self.camera_source = source
        if source == "laptop":
            self.laptop_index = index
        self.mirrored_camera = source == "laptop"
        self._pilot.mirrored = self.mirrored_camera
        self._sync_preview_mirror()
        self._operator.enabled = False
        self._operator.reset()
        self._body.reset()
        self._last_persons = []
        self._hands = None
        self._pose = None
        try:
            old.close()
        except Exception:
            pass
        self.last_reply = (
            "已切换到笔记本摄像头（手部关键点）"
            if source == "laptop"
            else "已切换到 R1 机载摄像头。超广角用手部不可靠，改为跟臂同款全身 Pose：先侧平举锁定。"
        )
        self.last_error = ""
        return self.state()

    def teleop_keys(self, keys: list[str], *, slow: bool = False) -> dict:
        if self.r1_needs_reboot:
            return {"ok": False, "error": WRESTLE_LEAVE_HINT, "vx": 0.0, "vy": 0.0, "omega": 0.0, "duration": 0.0}
        if self.mode != "teleop":
            return {"ok": False, "error": "请先点「开始键盘遥控」", "vx": 0.0, "vy": 0.0, "omega": 0.0, "duration": 0.0}
        self.busy = False
        vx, vy, omega = keys_to_twist(keys, slow=slow)
        return self.drive(vx, vy, omega)

    def drive(self, vx: float, vy: float, omega: float) -> dict:
        if self.r1_needs_reboot:
            return {"ok": False, "error": WRESTLE_LEAVE_HINT, "vx": vx, "vy": vy, "omega": omega, "duration": 0.0}
        vx, vy, omega = clamp_twist(vx, vy, omega)
        moving = abs(vx) + abs(vy) + abs(omega) >= 1e-3
        if moving and self.classroom.needs_clear:
            return {
                "ok": False,
                "error": "软急停还没解除。请教师先按「恢复」。",
                "vx": vx,
                "vy": vy,
                "omega": omega,
                "duration": 0.0,
            }
        if moving:
            with self._twist_lock:
                self._want_move = True
                self._last_twist_t = time.time()
        try:
            # 前进 0.5 秒、横移 1 秒，和上个月能走的键盘以及 Mac 版行走原子相同。
            # 真机在 drive() 里等这段时间走完再停，松手不会把这一步取消掉。
            command_s = twist_duration(vx, vy, omega) if moving else 1.0
            self.backend.drive(vx, vy, omega, command_s)
            if not moving:
                with self._twist_lock:
                    self._want_move = False
                self.last_reply = "已停步。"
            else:
                self.last_reply = (
                    f"正在走这一步 vx={vx:.2f} vy={vy:.2f} ω={omega:.2f}，约 {command_s:.2f} 秒。"
                )
            self.last_error = ""
            print(
                f"TELEOP SetVelocity vx={vx:.2f} vy={vy:.2f} om={omega:.2f} dur={command_s:.2f}",
                flush=True,
            )
            return {"ok": True, "vx": vx, "vy": vy, "omega": omega, "duration": command_s if moving else 0.0}
        except Exception as error:
            try:
                self.backend.drive(0.0, 0.0, 0.0, 1.0)
            except Exception:
                pass
            with self._twist_lock:
                self._want_move = False
            self.last_error = str(error)
            return {"ok": False, "error": str(error)}

    def probe_loco(self, vx: float, vy: float, omega: float, duration: float) -> dict:
        """单次高层 SetVelocity，时长由调用方给定，用来对前后左右一步。"""
        if self.r1_needs_reboot:
            return {"ok": False, "error": WRESTLE_LEAVE_HINT, "vx": 0.0, "vy": 0.0, "omega": 0.0, "duration": 0.0}
        vx, vy, omega = clamp_twist(vx, vy, omega)
        moving = abs(vx) + abs(vy) + abs(omega) >= 1e-3
        if moving and self.classroom.needs_clear:
            return {"ok": False, "error": "软急停还没解除。请教师先按「恢复」。", "vx": vx, "vy": vy, "omega": omega, "duration": 0.0}
        if self.busy:
            return {"ok": False, "error": "上一条动作还在执行", "vx": vx, "vy": vy, "omega": omega, "duration": 0.0}
        duration = 0.0 if not moving else max(0.2, min(4.0, float(duration)))
        with self._twist_lock:
            self._want_move = False
        try:
            self.backend.drive(vx, vy, omega, duration if moving else 1.0)
            command = f"SetVelocity({vx:.2f}, {vy:.2f}, {omega:.2f}, {duration:.2f})"
            self.last_error = ""
            self.last_reply = "已停步。" if not moving else f"已发 {command}，这段时间走完即停。"
            print(f"LOCO PROBE {command}", flush=True)
            return {"ok": True, "vx": vx, "vy": vy, "omega": omega, "duration": duration, "command": command}
        except Exception as error:
            try:
                self.backend.stop()
            except Exception:
                pass
            self.last_error = str(error)
            return {"ok": False, "error": str(error), "vx": vx, "vy": vy, "omega": omega, "duration": 0.0}

    def _deadman_loop(self) -> None:
        while not self._deadman_stop.wait(0.2):
            with self._twist_lock:
                stale = self._want_move and (time.time() - self._last_twist_t > 1.4)
            if not stale:
                continue
            try:
                self.backend.drive(0.0, 0.0, 0.0, 1.0)
            except Exception:
                pass
            with self._twist_lock:
                self._want_move = False
            self.last_error = "遥控超时已停步。松开按键应马上停；网页关掉也会停。"

    def estop(self) -> None:
        self._motion_stop.set()
        if self.mode != "idle":
            self.set_mode("idle")
        self.backend.soft_estop()
        with self._twist_lock:
            self._want_move = False
        self.last_reply = "软急停：已停步并锁住当前上肢。按恢复后再操作。"
        self.busy = False

    def clear_estop(self) -> None:
        self.backend.clear_estop()
        self.classroom.needs_clear = False
        self.last_reply = "急停已解除。"

    def reclaim_student(self) -> dict:
        if self.mode != "classroom" or not self.classroom.open:
            self.last_error = "请先开启学生控制"
            return self.state()
        self.classroom.needs_clear = True
        self._stop_live_loop()
        self.classroom.drop_holder()
        try:
            self.backend.soft_estop()
        except Exception as error:
            self.last_error = str(error)
        self.last_reply = "已停止当前学生，并软急停。按顶栏「恢复」后，下一位才能控制。"
        return self.state()

    def student_teleop(self, token: str, keys: list[str], *, slow: bool = False) -> dict:
        gate = self.classroom
        if self.mode != "classroom" or not gate.open:
            return {"ok": False, "error": "教师已关闭学生控制"}
        if gate.needs_clear:
            return {"ok": False, "error": "教师已收回控制。请等教师按「恢复」。", "classroom": gate.public_state(token)}
        if self.r1_needs_reboot:
            return {"ok": False, "error": WRESTLE_LEAVE_HINT, "vx": 0.0, "vy": 0.0, "omega": 0.0}
        if not gate.touch_holder(token):
            return {"ok": False, "error": "还没有轮到你控制", "classroom": gate.public_state(token)}
        if gate.activity not in ("", "keyboard"):
            return {"ok": False, "error": "请先切回键盘遥控", "classroom": gate.public_state(token)}
        vx, vy, omega = keys_to_twist(keys, slow=slow)
        gate.note_twist(vx, vy, omega)
        result = self.drive(vx, vy, omega)
        result["classroom"] = gate.public_state(token)
        return result

    def student_status(self) -> dict:
        return {
            "reply": self.last_reply,
            "error": self.last_error,
            "gesture": self.gesture_label,
            "greet": self.greet_label,
            "activity": self.classroom.activity,
            "camera": self.camera.label,
        }

    def _student_joined(self, token: str) -> dict | None:
        gate = self.classroom
        if self.mode != "classroom" or not gate.open:
            return {"ok": False, "error": "教师已关闭学生控制"}
        if token not in gate.students:
            return {"ok": False, "error": "请重新加入"}
        return None

    def _student_ready(self, token: str) -> dict | None:
        joined = self._student_joined(token)
        if joined:
            return joined
        gate = self.classroom
        if gate.needs_clear:
            return {"ok": False, "error": "教师已收回控制。请等教师按「恢复」。", "classroom": gate.public_state(token)}
        if self.r1_needs_reboot:
            return {"ok": False, "error": WRESTLE_LEAVE_HINT}
        if not gate.touch_holder(token):
            return {"ok": False, "error": "还没有轮到你控制", "classroom": gate.public_state(token)}
        return None

    def student_set_activity(self, token: str, activity: str) -> dict:
        denied = self._student_ready(token)
        if denied:
            return denied
        activity = (activity or "").strip()
        if activity not in {"keyboard", "gesture", "vision", "blocks", "agent", "greet", "imitate"}:
            return {"ok": False, "error": "学生遥控没有这项"}
        self._stop_live_loop()
        try:
            self.backend.stop()
        except Exception:
            pass
        self.classroom.activity = activity
        if activity == "gesture":
            self._last_gesture_drive = 0.0
            self._operator.reset()
            self._body.reset()
            self._start_live()
            self.gesture_label = (
                "请侧平举或双手上举，用全身姿势锁定"
                if self.camera_source == "r1"
                else "手势操作已开启"
            )
            self.last_reply = "手势已交给当前学生。画面用的是教师电脑上选中的摄像头。"
        elif activity == "imitate":
            self._start_live()
            self.imitate_label = "动作模仿已开启。人的右手 → 机器人左臂。"
            self.last_reply = "动作模仿已交给当前学生。人要出现在教师电脑选中的画面里。"
            if self.hardware:
                threading.Thread(target=self._imitate_prepare, daemon=True).start()
        elif activity == "greet":
            self._greet.reset()
            self._start_live()
            self.greet_label = "近距迎宾已开启。距离按偏近来用，半米内请退后，贴脸停手。不会走路。"
            self.last_reply = "近距迎宾已交给当前学生。距离看教师电脑上的机载画面，按偏近处理，这个功能不会走路。"
        elif activity == "vision":
            self.last_reply = "校园识别已打开。提问会使用教师电脑当前画面。"
        elif activity == "blocks":
            self.last_reply = "图形化编程已打开。运行时才会发给机器人。"
        elif activity == "agent":
            self.last_reply = "语音问答已打开。打字会按白名单做动作；听一轮用的是机器人麦克风。"
        else:
            self.gesture_label = "手势未开启"
            self.imitate_label = "动作模仿未开启"
            self.greet_label = "近距迎宾未开启"
            self.last_reply = "键盘遥控已打开。"
        self._sync_preview_mirror()
        self.last_error = ""
        return {"ok": True, "classroom": self.classroom.public_state(token), "status": self.student_status()}

    def student_catalog(self, token: str) -> dict:
        denied = self._student_joined(token)
        if denied:
            return denied
        catalog = self.catalog
        blocks = [
            {"type": "say", "title": "说话", "text": "你好，同学们"},
            {"type": "wait", "title": "等待 1 秒", "seconds": 1},
        ]
        for action in catalog.actions.values():
            if action.kind == "move":
                blocks.append({"type": "move", "title": action.title, "name": action.name, "repeat": 1})
            elif action.kind == "turn":
                blocks.append({"type": "turn", "title": action.title, "name": action.name})
            elif action.kind == "arm":
                blocks.append({"type": "action", "title": action.title, "name": action.name})
        for name in catalog.compositions:
            blocks.append({"type": "group", "title": "组合：" + name, "name": name})
        return {"ok": True, "blocks": blocks, "presets": PRESETS, "groups": self.custom_groups}

    def student_validate(self, token: str, payload: dict) -> dict:
        denied = self._student_joined(token)
        if denied:
            return denied
        return self.validate_program(payload if isinstance(payload, dict) else {})

    def student_inspect(self, token: str, payload: dict) -> dict:
        denied = self._student_joined(token)
        if denied:
            return denied
        return self.inspect_program(payload if isinstance(payload, dict) else {})

    def student_save_group(self, token: str, name: str, steps: list[str]) -> dict:
        denied = self._student_ready(token)
        if denied:
            return denied
        if self.classroom.activity != "blocks":
            return {"ok": False, "error": "请先打开图形化编程", "classroom": self.classroom.public_state(token)}
        result = self.save_group(name, steps)
        if result.get("ok"):
            result["blocks"] = self.student_catalog(token).get("blocks")
        return result

    def student_delete_group(self, token: str, name: str) -> dict:
        denied = self._student_ready(token)
        if denied:
            return denied
        if self.classroom.activity != "blocks":
            return {"ok": False, "error": "请先打开图形化编程", "classroom": self.classroom.public_state(token)}
        result = self.delete_group(name)
        result["blocks"] = self.student_catalog(token).get("blocks")
        return result

    def student_preset(self, token: str, preset_id: str) -> dict:
        denied = self._student_ready(token)
        if denied:
            return denied
        if self.classroom.activity != "keyboard":
            return {"ok": False, "error": "请先切回键盘遥控", "classroom": self.classroom.public_state(token)}
        result = self.run_preset(preset_id)
        result["classroom"] = self.classroom.public_state(token)
        result["status"] = self.student_status()
        return result

    def student_program(self, token: str, payload: dict) -> dict:
        denied = self._student_ready(token)
        if denied:
            return denied
        if self.classroom.activity != "blocks":
            return {"ok": False, "error": "请先打开图形化编程", "classroom": self.classroom.public_state(token)}
        result = self.run_program(payload if isinstance(payload, dict) else {})
        result["classroom"] = self.classroom.public_state(token)
        result["status"] = self.student_status()
        return result

    def student_text(self, token: str, text: str) -> dict:
        denied = self._student_ready(token)
        if denied:
            return denied
        if self.classroom.activity != "agent":
            return {"ok": False, "error": "请先打开语音问答", "classroom": self.classroom.public_state(token)}
        result = self.handle_text(text)
        result["classroom"] = self.classroom.public_state(token)
        result["status"] = self.student_status()
        return result

    def student_vision(self, token: str, question: str) -> dict:
        denied = self._student_ready(token)
        if denied:
            return denied
        if self.classroom.activity != "vision":
            return {"ok": False, "error": "请先打开校园识别", "classroom": self.classroom.public_state(token)}
        result = self.capture_vision(speak=True, question=question)
        result["classroom"] = self.classroom.public_state(token)
        result["status"] = self.student_status()
        return result

    def student_listen(self, token: str) -> dict:
        denied = self._student_ready(token)
        if denied:
            return denied
        if self.classroom.activity != "agent":
            return {"ok": False, "error": "请先打开语音问答", "classroom": self.classroom.public_state(token)}
        result = self.listen_once()
        result["classroom"] = self.classroom.public_state(token)
        result["status"] = self.student_status()
        return result

    def run_names(self, names: list[str], *, reply: str = "") -> dict:
        if self.r1_needs_reboot:
            return {"ok": False, "error": WRESTLE_LEAVE_HINT}
        catalog = self.catalog
        try:
            actions = expand_steps(names, catalog)
        except ProgramError as error:
            return {"ok": False, "error": str(error)}
        return self._execute(actions, reply or "执行动作组")

    def run_preset(self, preset_id: str) -> dict:
        for item in PRESETS:
            if item["id"] == preset_id:
                return self.run_names(item["steps"], reply=item["title"])
        return {"ok": False, "error": "没有这个预设"}

    def run_program(self, payload: dict) -> dict:
        if self.r1_needs_reboot:
            return {"ok": False, "error": WRESTLE_LEAVE_HINT}
        try:
            name, actions = load_program(payload, self.catalog)
        except ProgramError as error:
            return {"ok": False, "error": str(error)}
        return self._execute(actions, f"运行程序「{name}」")

    def validate_program(self, payload: dict) -> dict:
        try:
            name, actions = load_program(payload, self.catalog)
        except ProgramError as error:
            return {"ok": False, "error": str(error)}
        return {"ok": True, "name": name, "titles": [action.title for action in actions]}

    def inspect_program(self, payload: dict) -> dict:
        from r1_studio.programs import inspect_blocks

        try:
            index = payload.get("index")
            if index is not None:
                index = int(index)
            result = inspect_blocks(payload.get("blocks") or [], self.catalog, index=index)
            result["name"] = str(payload.get("name") or "未命名程序").strip()[:40]
            return result
        except ProgramError as error:
            return {"ok": False, "error": str(error)}

    def save_group(self, name: str, steps: list[str]) -> dict:
        catalog = self.catalog
        try:
            name = validate_group_name(name, catalog)
            if name in self.base_catalog.compositions and name not in self.custom_groups:
                raise ProgramError("不要覆盖系统动作组，请换一个自己的名字")
            if not steps:
                raise ProgramError("动作组至少要有一个原子动作")
            expand_steps(steps, catalog)
        except ProgramError as error:
            return {"ok": False, "error": str(error)}
        self.custom_groups[name] = list(steps)
        save_groups_file(self.groups_path, self.custom_groups)
        return {"ok": True, "groups": self.custom_groups}

    def delete_group(self, name: str) -> dict:
        self.custom_groups.pop(name, None)
        save_groups_file(self.groups_path, self.custom_groups)
        return {"ok": True, "groups": self.custom_groups}

    def _feature(self) -> str:
        if self.mode == "classroom":
            return self.classroom.activity or "keyboard"
        return self.mode

    def _planner_context(self) -> str:
        if self.mode != "greet" and self._feature() != "greet":
            return ""
        dist = self._greet.meters
        dist_text = "未知" if dist is None else f"{dist:.2f} 米"
        return GREET_CONTEXT + f"\n刚才视觉测距约 {dist_text}，安全区 {self._greet.zone}。"

    def _ensure_dialog_planner(self) -> DeepSeekPlanner | None:
        key = f"{self.llm_key}|{self.llm_url}|{self.llm_model}"
        use = bool(self.llm_key or load_deepseek_key())
        if not use:
            return self._dialog_planner
        if self._dialog_planner is None or self._dialog_key != key:
            self._dialog_planner = DeepSeekPlanner(
                self.catalog,
                context=self._planner_context(),
                api_url=self.llm_url,
                model=self.llm_model,
                api_key=self.llm_key,
            )
            self._dialog_key = key
        else:
            self._dialog_planner.catalog = self.catalog
            self._dialog_planner.context = self._planner_context()
        return self._dialog_planner

    def _remember_dialog(self, text: str, reply: str, names: list[str]) -> None:
        self._ensure_dialog_planner()
        if self._dialog_planner is None:
            return
        self._dialog_planner._remember(text, reply, names)

    def handle_text(self, text: str, *, speak_reply: bool | None = None) -> dict:
        text = text.strip()
        if not text:
            return {"ok": False, "error": "空文本"}
        if self.r1_needs_reboot:
            return {"ok": False, "error": WRESTLE_LEAVE_HINT}
        if self.mode == "vision" or is_vision_intent(text):
            return self.capture_vision(speak=True, question=text)
        planner = self._ensure_dialog_planner() or RulePlanner(self.catalog)
        try:
            reply, actions = planner.plan(text)
        except Exception as error:
            reply, actions = RulePlanner(self.catalog).plan(text)
            self.last_error = str(error)
        if self._feature() == "greet":
            actions = drop_locomotion(actions)
            if not self._greet.allows_arm():
                actions = [item for item in actions if item.kind == "speech"]
                safety = self._greet.safety_reply()
                if safety:
                    reply = safety
        speak = self.hardware if speak_reply is None else speak_reply
        result = self._execute(actions, reply, speak=speak)
        result["heard"] = text
        return result

    def listen_once(self) -> dict:
        if self.r1_needs_reboot or self.mode == "wrestle":
            return {"ok": False, "error": WRESTLE_LEAVE_HINT}
        if self.listen_robot is None:
            return {"ok": False, "error": "仿真模式没有机器人麦克风，请在输入框里打字"}
        try:
            text = self.listen_robot.listen()
        except Exception as error:
            return {"ok": False, "error": str(error)}
        return self.handle_text(text, speak_reply=True)

    def _sync_preview_mirror(self) -> None:
        """校园识别看笔记本时用正向画面，手势、迎宾、模仿仍用镜像。"""
        campus = self.mode == "vision" or self.classroom.activity == "vision"
        self.camera.natural_preview = bool(campus and self.camera_source == "laptop" and self.camera.mirror)

    def capture_vision(self, *, speak: bool = True, question: str = "") -> dict:
        frame = self.camera.scene_frame(natural=self.camera_source == "laptop")
        items: list[Detection] = []
        if frame is not None:
            items = self._detect(frame)
        from r1_studio.camera import _encode

        jpeg = _encode(frame) if frame is not None else b""
        asked = question.strip()
        reply = ask_campus(
            question=asked,
            detections=items,
            jpeg=jpeg,
            campus_context=self.campus_context(),
            history=self.vision_turns,
            api_key=self.llm_key,
            api_url=self.llm_url,
            model=self.llm_model,
        )
        notice = getattr(ask_campus, "last_error", "")
        if notice:
            self.last_error = notice
        if asked:
            self.vision_turns.append({"role": "user", "content": asked})
            self.vision_turns.append({"role": "assistant", "content": reply})
            self.vision_turns = self.vision_turns[-16:]
        from r1_studio.vision import lost_objects

        shown = lost_objects(items, min_score=0.28)
        self.last_vision = {
            "reply": reply,
            "question": asked,
            "items": [
                {
                    "label": item.label,
                    "title": item.title_zh,
                    "category": item.category,
                    "score": item.score,
                    "box": list(item.box),
                }
                for item in shown
            ],
        }
        self.last_reply = reply
        if speak:
            try:
                self.backend.speak(reply)
            except Exception as error:
                self.last_error = str(error)
        return {"ok": True, **self.last_vision}

    def _detect(self, frame) -> list[Detection]:
        try:
            if self._detector is None:
                from r1_studio.vision import MediaPipeObjectDetector

                self._detector = MediaPipeObjectDetector()
            items = self._detector.detect_bgr(frame)
        except Exception as error:
            self.last_error = f"检测器未就绪：{error}"
            items = []
        from r1_studio.vision import detect_color_ball, prefer_held_object

        return prefer_held_object(items, detect_color_ball(frame))

    def _prepared_frame(self):
        frame, _jpeg = self.camera.snapshot()
        return frame

    def _execute(self, actions, reply: str, *, speak: bool = False) -> dict:
        with self._lock:
            if self.busy:
                return {"ok": False, "error": "上一条动作还在执行"}
            self.busy = True
        with self._twist_lock:
            self._want_move = False
        self.last_reply = reply
        titles = [action.title for action in actions]
        try:
            if speak and reply:
                try:
                    self.backend.speak(reply)
                except Exception:
                    pass
            if actions:
                Executor(self.backend).execute(actions)
            self.last_error = ""
            return {"ok": True, "reply": reply, "actions": titles}
        except Exception as error:
            self.last_error = str(error)
            try:
                self.backend.stop()
            except Exception:
                pass
            return {"ok": False, "error": str(error), "reply": reply, "actions": titles}
        finally:
            self.busy = False

    def _start_live(self) -> None:
        self._stop_live.clear()
        if self._live_thread and self._live_thread.is_alive():
            try:
                self.camera.set_overlay_preview(True)
            except Exception:
                pass
            return
        self._pilot.reset()
        self._operator.reset()
        self._body.reset()
        self._operator_was_locked = False
        try:
            self.camera.set_overlay_preview(True)
        except Exception:
            pass
        self._live_thread = threading.Thread(target=self._live_loop, daemon=True)
        self._live_thread.start()

    def _stop_live_loop(self) -> None:
        self._stop_live.set()
        thread = self._live_thread
        if thread is not None and thread.is_alive() and thread is not threading.current_thread():
            thread.join(timeout=1.0)
        try:
            self.camera.set_overlay_preview(False)
        except Exception:
            pass

    def _live_loop(self) -> None:
        try:
            import cv2
        except Exception:
            cv2 = None
        last_print = ""
        while not self._stop_live.is_set():
            if self.mode == "classroom" and not self.classroom.holder:
                self.classroom.activity = "keyboard"
                break
            frame = self._prepared_frame()
            if self._feature() == "imitate":
                self._imitate_frame(frame)
                time.sleep(0.05)
                continue
            if self._feature() == "greet":
                self._greet_frame(frame)
                time.sleep(0.06)
                continue
            hands: list = []
            persons: list = []
            owned: list = []
            landmarks = None
            if self.camera_source == "r1":
                prev = self._body.status
                if frame is not None:
                    landmarks = self._detect_pose(frame)
                command = self._body.step(landmarks, time.time())
                if prev == "locked" and self._body.status == "hunting":
                    self._kick_gesture(GestureCommand("stop", label="丢失操作者", pose="none"))
                poses = [command.pose] if command.pose and command.pose != "none" else []
                op_info = {
                    "status": self._body.status,
                    "box": self._body.box,
                    "label": command.label,
                }
                status = self._body.status
            else:
                if frame is not None:
                    hands = self._detect_hands(frame)
                    if self._operator.enabled:
                        persons = self._detect_persons(frame)
                owned, op_info = self._operator.step(persons, hands)
                status = op_info["status"]
                if status == "hunting":
                    if self._operator_was_locked:
                        self._kick_gesture(GestureCommand("stop", label="丢失操作者", pose="none"))
                        self._pilot.reset()
                    command = GestureCommand("idle", label=op_info["label"] or "未检测到手", pose="none")
                    poses = [classify_hand(h) for h in hands]
                else:
                    use_hands = hands if status == "off" else owned
                    command = self._pilot.step(use_hands, time.time())
                    poses = [classify_hand(h) for h in use_hands]
                self._operator_was_locked = status == "locked"
            driving = self._feature() == "gesture"
            issued = False
            skip = ""
            if driving:
                self.gesture_label = command.label
                issued, skip = self._kick_gesture(command)
            else:
                skip = "未开手势模式"
                self.gesture_label = f"preview {'/'.join(poses) or 'none'} | {command.label}"
            self.gesture_detail = {
                "poses": poses,
                "kind": command.kind,
                "label": command.label,
                "vx": float(command.vx),
                "vy": float(command.vy),
                "omega": float(command.omega),
                "operator": op_info["status"],
                "operator_label": op_info.get("label") or "",
                "strategy": "pose" if self.camera_source == "r1" else "hands",
                "issued": issued,
                "skip": skip,
            }
            line = (
                f"{self.gesture_label} vx={command.vx:.2f} vy={command.vy:.2f} om={command.omega:.2f}"
                f" issued={issued} {skip}"
            )
            if line != last_print:
                print(line, flush=True)
                last_print = line
            if frame is not None:
                try:
                    from r1_studio.camera import _encode, shrink_frame
                    from r1_studio.body import overlay_pose
                    from r1_studio.hands import overlay_detections, overlay_hands, overlay_operator

                    painted = shrink_frame(frame, 640).copy()
                    if self.camera_source == "r1":
                        painted = overlay_pose(painted, landmarks, self.gesture_label, self._body.box)
                    else:
                        painted = overlay_operator(
                            painted, persons, op_info.get("box"), op_info.get("status") or ""
                        )
                        painted = overlay_hands(
                            painted,
                            owned if status == "locked" else hands,
                            self.gesture_label,
                        )
                    painted = overlay_detections(painted, (self.last_vision or {}).get("items") or [])
                    self.camera.set_preview_jpeg(_encode(painted))
                    if self.preview_window and cv2 is not None and driving:
                        cv2.imshow("R1 laptop camera preview", painted)
                        cv2.waitKey(1)
                except Exception:
                    pass
            time.sleep(0.02)
        if cv2 is not None and self.preview_window:
            try:
                cv2.destroyAllWindows()
            except Exception:
                pass

    def _detection_view(self, frame):
        from r1_studio.depth import split_stereo

        left, _right = split_stereo(frame)
        return left if left is not None else frame

    def _greet_frame(self, frame) -> None:
        from r1_studio.camera import _encode, shrink_frame
        from r1_studio.depth import (
            DistanceEstimate,
            LAPTOP_HFOV_DEG,
            R1_VIDEO_HFOV_DEG,
            estimate_distance,
            guard_distance,
            overlay_proximity,
        )
        from r1_studio.proximity import pick_pose

        view = self._detection_view(frame)
        boxes: list[tuple[float, float, float, float]] = []
        hands: list = []
        body_pose = "none"
        landmarks = None
        if view is not None:
            if self.camera_source == "r1":
                landmarks = self._detect_pose(view)
                boxes = self._detect_persons(view)
                if landmarks:
                    from r1_studio.body import classify_body

                    body_pose = classify_body(landmarks)
            else:
                hands = self._detect_hands(view)
                boxes = self._detect_persons(view)
        estimate, depth_preview = estimate_distance(
            frame if frame is not None else view,
            boxes,
            landmarks=landmarks,
            fov_deg=R1_VIDEO_HFOV_DEG if self.camera_source == "r1" else LAPTOP_HFOV_DEG,
        )
        pose = pick_pose(hands=hands, body_pose=body_pose)
        event = self._greet.step(guard_distance(estimate.meters), pose, time.time())
        note = event.note or "近距迎宾"
        self.greet_label = note
        self.greet_detail = {
            "distance_m": event.meters,
            "zone": event.zone,
            "source": estimate.source,
            "pose": pose,
            "note": note,
        }
        self.gesture_label = note
        self.gesture_detail = {
            "poses": [pose] if pose and pose != "none" else [],
            "kind": event.kind,
            "label": note,
            "vx": 0.0,
            "vy": 0.0,
            "omega": 0.0,
            "operator": event.zone,
            "operator_label": "" if estimate.meters is None else f"{estimate.meters:.2f} m",
            "strategy": "proximity",
            "issued": event.kind in ("greet", "gesture", "warn", "freeze") and bool(event.actions or event.reply),
            "skip": "" if event.kind != "idle" else note,
        }
        if event.kind == "freeze":
            try:
                self.backend.stop()
            except Exception:
                pass
            if event.reply:
                self._kick_greet(event)
        elif event.kind in ("greet", "gesture", "warn") and (event.actions or event.reply):
            self._kick_greet(event)
        if view is None:
            return
        try:
            shown = DistanceEstimate(event.meters, estimate.source, estimate.box, estimate.stereo)
            painted = overlay_proximity(
                shrink_frame(view, 640).copy(),
                shown,
                event.zone,
                note,
                depth_preview,
            )
            self.camera.set_preview_jpeg(_encode(painted))
        except Exception:
            pass

    def _kick_greet(self, event) -> None:
        if self._greet_busy:
            return
        self._greet_busy = True

        def run() -> None:
            try:
                self._apply_greet_event(event)
            finally:
                self._greet_busy = False

        threading.Thread(target=run, daemon=True).start()

    def _apply_greet_event(self, event) -> None:
        dist = "未知" if event.meters is None else f"{event.meters:.2f} 米"
        visual = f"[视觉] 同学大约在 {dist}，区={event.zone}，姿势={event.pose}。{event.note}"
        if event.kind == "freeze":
            try:
                self.backend.stop()
            except Exception:
                pass
            if event.reply:
                try:
                    self.backend.speak(event.reply)
                except Exception as error:
                    self.last_error = str(error)
                self.last_reply = event.reply
                self._remember_dialog(visual, event.reply, [])
            return
        if event.kind == "warn":
            if event.reply:
                try:
                    self.backend.speak(event.reply)
                except Exception as error:
                    self.last_error = str(error)
                self.last_reply = event.reply
                self._remember_dialog(visual, event.reply, [])
            return
        if event.kind in ("greet", "gesture") and (event.actions or event.reply):
            names = [name for name in event.actions if not str(name).startswith("say:")]
            spoken = event.reply
            self._remember_dialog(visual, spoken or event.note, list(event.actions))
            if spoken:
                try:
                    self.backend.speak(spoken)
                except Exception as error:
                    self.last_error = str(error)
            if names:
                self.run_names(names, reply=spoken or event.note)
            elif spoken:
                self.last_reply = spoken

    def _detect_hands(self, frame) -> list:
        try:
            if self._hands is None:
                from r1_studio.hands import HandTracker

                self._hands = HandTracker(num_hands=4 if self._operator.enabled else 2)
            return self._hands.detect_bgr(frame)
        except Exception as error:
            self.gesture_label = f"手势模型未就绪：{error}"
            return []

    def _detect_pose(self, frame):
        image, _world = self._detect_pose_pair(frame)
        return image

    def _detect_pose_pair(self, frame) -> tuple:
        try:
            if self._pose is None:
                from r1_studio.body import PoseTracker

                self._pose = PoseTracker()
            if hasattr(self._pose, "detect_pair"):
                return self._pose.detect_pair(frame)
            return self._pose.detect_bgr(frame), None
        except Exception as error:
            self.gesture_label = f"全身 Pose 未就绪：{error}"
            self.imitate_label = f"全身 Pose 未就绪：{error}"
            return None, None

    def _imitate_frame(self, frame) -> None:
        from r1_studio.camera import _encode, shrink_frame
        from r1_studio.body import overlay_pose

        image_lm = None
        status = "未看到全身"
        if frame is not None:
            image_lm, world = self._detect_pose_pair(frame)
            if world:
                try:
                    from imitate.pose_to_arm import landmarks_to_arm_rad, mediapipe_world_to_array
                    from imitate.retarget import retarget_to_ready, swap_lr_facing

                    # 自拍镜像：人的右手交给机器人左臂。先对调再对齐待机角。
                    ik = swap_lr_facing(landmarks_to_arm_rad(mediapipe_world_to_array(world)))
                    pose = retarget_to_ready(ik)
                    self._arm_pose = dict(pose)
                    self.backend.track_arm(pose, 0.05)
                    status = "正在跟臂（人右手→机器人左臂）"
                except Exception as error:
                    status = str(error)
            elif image_lm:
                status = "看到骨架，世界坐标还不够，请整个人进画面"
        self.imitate_label = status
        self.gesture_label = status
        if frame is None:
            return
        try:
            painted = overlay_pose(shrink_frame(frame, 640).copy(), image_lm, status)
            self.camera.set_preview_jpeg(_encode(painted))
        except Exception:
            pass

    def _detect_persons(self, frame) -> list[tuple[float, float, float, float]]:
        self._person_tick += 1
        if self._last_persons and self._person_tick % 4:
            return self._last_persons
        try:
            from r1_studio.vision import person_boxes

            if self._detector is None:
                from r1_studio.vision import MediaPipeObjectDetector

                self._detector = MediaPipeObjectDetector()
            self._last_persons = person_boxes(self._detector.detect_bgr(frame))
        except Exception:
            pass
        return self._last_persons

    def _kick_gesture(self, command: GestureCommand) -> tuple[bool, str]:
        if command.kind == "idle":
            return False, "识别是悬停，不会下发走路"
        if self._gesture_busy:
            return False, "上一条指令还在发给机器人"
        self._gesture_busy = True

        def run() -> None:
            try:
                self._apply_gesture(command)
            finally:
                self._gesture_busy = False

        threading.Thread(target=run, daemon=True).start()
        return True, "已交给机器人线程"

    def _apply_gesture(self, command: GestureCommand) -> tuple[bool, str]:
        try:
            if command.kind == "idle":
                return False, "识别是悬停，不会下发走路"
            if command.kind == "stop":
                self.drive(0.0, 0.0, 0.0)
                return True, "停"
            if command.kind == "drive":
                now = time.time()
                gap = 0.9 if abs(command.vy) >= 0.05 else 0.45
                if now - self._last_gesture_drive < gap:
                    return False, "节流中，沿用上一条速度"
                self._last_gesture_drive = now
                result = self.drive(command.vx, command.vy, command.omega)
                if not result.get("ok"):
                    return False, str(result.get("error") or "SetVelocity 失败")
                print(
                    f"APPLY SetVelocity vx={command.vx:.2f} vy={command.vy:.2f} om={command.omega:.2f}",
                    flush=True,
                )
                return True, ""
            if command.kind == "cheer":
                if self.busy:
                    return False, "上一条动作还在执行"
                self.run_names(["cheer_both"], reply="比耶！双手欢呼")
                return True, "欢呼"
            return False, command.kind
        except Exception as error:
            self.last_error = str(error)
            return False, str(error)

    def _require_skills(self) -> None:
        if self.r1_needs_reboot:
            raise ProgramError(WRESTLE_LEAVE_HINT)
        if self.mode != "skills":
            raise ProgramError("先点「开始技能」再运行。记关键帧时开的是动作模仿，回放要换成技能。")

    def snapshot_arm(self) -> dict:
        if self.mode != "imitate":
            raise ProgramError("先点「开始动作模仿」，人进入画面后再记录关键帧。")
        if not self._arm_pose:
            raise ProgramError("还没有跟上手臂。请整个人进入画面。")
        from datetime import datetime, timezone

        pose_deg = {name: round(math.degrees(float(self._arm_pose[name])), 3) for name in self._arm_pose}
        return {
            "interval": 0,
            "captured_at": datetime.now(timezone.utc).isoformat(),
            "source": "camera",
            "mirror": True,
            "pose_deg": pose_deg,
        }

    def save_motion_group(self, payload: dict) -> dict:
        try:
            if payload.get("schema_version"):
                group = import_motion(payload)
            else:
                group = {
                    "id": str(payload.get("id") or ""),
                    "name": payload.get("name"),
                    "frames": payload.get("frames") or [],
                }
                export_motion({**group, "id": group["id"] or "pending"})
                if not group["id"]:
                    import uuid

                    group["id"] = str(uuid.uuid4())
            export_motion(group)
        except MotionError as error:
            raise ProgramError(str(error)) from error
        self.motion_groups = [item for item in self.motion_groups if item["id"] != group["id"]]
        self.motion_groups.append(group)
        save_library(self.motion_path, self.motion_groups)
        self.last_reply = f"已保存动作组「{group['name']}」。"
        return {"ok": True, "motions": summarize(self.motion_groups), "id": group["id"]}

    def delete_motion_group(self, group_id: str) -> dict:
        self.motion_groups = [item for item in self.motion_groups if item["id"] != group_id]
        save_library(self.motion_path, self.motion_groups)
        return {"ok": True, "motions": summarize(self.motion_groups)}

    def motion_group(self, group_id: str) -> dict:
        for group in self.motion_groups:
            if group["id"] == group_id:
                return {"ok": True, **group}
        raise ProgramError("动作库里没有这个动作组。")

    def motion_document(self, group_id: str) -> dict:
        for group in self.motion_groups:
            if group["id"] == group_id:
                return export_motion(group)
        raise ProgramError("动作库里没有这个动作组。")

    def _play_arm_frames(self, frames: list[dict]) -> None:
        total = timeline(frames)[-1] if frames else 0.0
        started = time.monotonic()
        while True:
            if self._motion_stop.is_set() or self.mode != "skills":
                break
            elapsed = time.monotonic() - started
            pose = human_deg_to_rad(sample_human_deg(frames, min(elapsed, total)))
            self.backend.track_arm(pose, 0.05)
            if elapsed >= total:
                break
            time.sleep(0.05)

    def _run_planned(self, planned: list[dict], reply: str) -> dict:
        self._require_skills()
        with self._lock:
            if self.busy:
                return {"ok": False, "error": "上一条动作还在执行"}
            self.busy = True
        self._motion_stop.clear()
        self.last_reply = reply
        try:
            self._execute_steps(planned)
            try:
                self.backend.stop()
            except Exception:
                pass
            self.last_error = ""
            return {"ok": True, "reply": reply}
        except Exception as error:
            self.last_error = str(error)
            try:
                self.backend.stop()
            except Exception:
                pass
            return {"ok": False, "error": str(error), "reply": reply}
        finally:
            self.busy = False

    def play_motion_group(self, group_id: str) -> dict:
        group = next((item for item in self.motion_groups if item["id"] == group_id), None)
        if group is None:
            raise ProgramError("动作库里没有这个动作组。")
        return self._run_planned(
            [{"kind": "arm", "frames": group["frames"], "name": group["name"]}],
            f"回放动作组「{group['name']}」。",
        )

    def _execute_steps(self, planned: list[dict]) -> None:
        for step in planned:
            if self._motion_stop.is_set() or self.mode != "skills":
                break
            kind = step["kind"]
            if kind == "if":
                taken = step["then"] if self._person_within(step) else step["else"]
                self._execute_steps(taken)
                continue
            if kind == "wait":
                time.sleep(float(step["seconds"]))
                continue
            if kind == "say":
                self.backend.speak(str(step.get("text") or ""))
                continue
            if kind == "arm":
                self._play_arm_frames(step["frames"])
                continue
            if kind == "listen":
                self._await_wake(str(step.get("wake") or ""))
                continue
            if kind == "watch":
                self._await_seen(str(step.get("label") or "person"), int(step.get("hold_ms") or 500))
                continue
            action = step["action"]
            print(f"SKILL {action.kind} {action.name}", flush=True)
            if action.kind == "move":
                self.backend.move(action)
            elif action.kind == "turn":
                self.backend.turn(action)
            elif action.kind == "arm":
                self.backend.arm(action)
            elif action.kind == "speech":
                self.backend.speak(str(action.args.get("text") or ""))

    def _person_within(self, step: dict) -> bool:
        """有人在设定距离内才走「如果」。没看到人或量不出距离，走「否则」。"""
        from r1_studio.depth import guard_distance

        cond = str(step.get("cond") or "")
        meters, seen, source = self._measure_person()
        if cond == "camera_person":
            near = seen
            detail = "看到人" if seen else "没看到人"
        else:
            limit = 1.0 if cond == "camera_near" else float(step.get("meters") or 2)
            meters = guard_distance(meters)
            near = meters is not None and meters <= limit
            if meters is None:
                detail = "没量到人，按不在范围内"
            else:
                detail = f"测到 {meters:.2f} 米（{source}，按偏近），{'在' if near else '不在'} {limit:.0f} 米内"
        print(f"SKILL if {cond} {detail}", flush=True)
        self.last_reply = detail
        return near

    def _measure_person(self) -> tuple[float | None, bool, str]:
        from r1_studio.depth import LAPTOP_HFOV_DEG, R1_VIDEO_HFOV_DEG, estimate_distance

        frame = self.camera.scene_frame(natural=self.camera_source == "laptop")
        if frame is None:
            return None, False, "none"
        view = self._detection_view(frame)
        boxes: list = []
        landmarks = None
        if view is not None:
            if self.camera_source == "r1":
                landmarks = self._detect_pose(view)
            boxes = self._detect_persons(view)
        estimate, _preview = estimate_distance(
            frame,
            boxes,
            landmarks=landmarks,
            fov_deg=R1_VIDEO_HFOV_DEG if self.camera_source == "r1" else LAPTOP_HFOV_DEG,
        )
        return estimate.meters, bool(boxes) or landmarks is not None, estimate.source

    def _await_wake(self, wake: str) -> None:
        wake = "".join(wake.split())
        if not wake:
            raise RuntimeError("语音触发要写唤醒词。")
        robot = self.listen_robot
        if robot is None or not hasattr(robot, "wait_for_phrase"):
            raise RuntimeError("仿真没有机器人麦克风，听不到唤醒词。")
        print(f"SKILL wait voice {wake}", flush=True)
        self.last_reply = f"正在听「{wake}」。听到以后才做后面的积木。"
        heard = robot.wait_for_phrase(wake, timeout_s=25)
        if not heard:
            raise RuntimeError(f"25 秒内没有听到「{wake}」。后面的积木没有执行。")
        print(f"SKILL heard {heard}", flush=True)

    def _await_seen(self, label: str, hold_ms: int) -> None:
        label = (label or "person").strip() or "person"
        hold_s = max(0.0, min(float(hold_ms) / 1000.0, 5.0))
        print(f"SKILL wait vision {label}", flush=True)
        self.last_reply = f"正在看「{label}」。看到并保持一下才做后面的积木。"
        deadline = time.time() + 25.0
        seen_since = None
        while time.time() < deadline:
            frame = self.camera.scene_frame(natural=self.camera_source == "laptop")
            if frame is None:
                hit = False
            elif label == "person":
                hit = bool(self._detect_persons(frame))
            else:
                hit = any(item.label == label for item in self._detect(frame))
            if hit:
                if seen_since is None:
                    seen_since = time.time()
                if time.time() - seen_since >= hold_s:
                    print(f"SKILL saw {label}", flush=True)
                    return
            else:
                seen_since = None
            time.sleep(0.15)
        raise RuntimeError(f"25 秒内没有看到「{label}」。后面的积木没有执行。")

    def run_skill(self, workflow: list, trigger: dict | None = None) -> dict:
        if not workflow:
            self.last_error = "没有技能步骤。请先导入技能包。"
            return {**self.state(), "ok": False}
        try:
            if self.mode != "skills":
                self.set_mode("skills")
            planned = expand_workflow(workflow, groups_by_id(self.motion_groups), self.catalog)
            if isinstance(trigger, dict) and trigger.get("kind") == "voice":
                planned.insert(0, {"kind": "listen", "wake": str(trigger.get("wake") or "")})
            elif isinstance(trigger, dict) and trigger.get("kind") == "vision":
                planned.insert(
                    0,
                    {
                        "kind": "watch",
                        "label": str(trigger.get("label") or "person"),
                        "hold_ms": int(trigger.get("holdMs") or trigger.get("hold_ms") or 500),
                    },
                )
        except (SkillError, ProgramError, TypeError, ValueError) as error:
            self.last_error = str(error)
            return {**self.state(), "ok": False}
        result = self._run_planned(planned, "正在按技能流程执行。")
        result.update(self.state())
        result["ok"] = result.get("error", "") == ""
        return result

    def list_saved_skills(self) -> dict:
        from r1_studio.skill_library import list_skills

        return {"ok": True, "dir": str(self.skill_dir), "skills": list_skills(self.skill_dir)}

    def save_flow_skill(self, payload: dict, *, overwrite: bool = False) -> dict:
        from r1_studio.skill_library import PACK_ID, save_skill_zip

        pack_id = str(payload.get("id") or "").strip()
        if not PACK_ID.fullmatch(pack_id):
            pack_id = ""
        blob = self.export_skill({**payload, "id": pack_id})
        title = str(payload.get("title") or "").strip() or "未命名技能"
        import json
        import zipfile
        import io

        with zipfile.ZipFile(io.BytesIO(blob)) as archive:
            stored_id = json.loads(archive.read("skill.json")).get("id") or pack_id
        path = save_skill_zip(self.skill_dir, stored_id, blob)
        self.last_reply = f"已存到本机技能库「{title}」（{stored_id}）。同名标题各自保留。"
        return {"ok": True, "id": stored_id, "name": title, "file": path.name, "dir": str(self.skill_dir)}

    def load_saved_skill(self, pack_id: str) -> dict:
        from r1_studio.skill_library import read_skill_zip

        loaded = self.import_skill_pack(read_skill_zip(self.skill_dir, pack_id))
        loaded["reply"] = f"已从本机技能库打开「{loaded.get('title') or pack_id}」。"
        return loaded

    def export_skill(self, payload: dict) -> bytes:
        title = str(payload.get("title") or "").strip()
        if not title:
            raise ProgramError("先给技能起个名字。")
        workflow = payload.get("workflow") or []
        try:
            from r1_studio.skillpack import new_pack_id
            from r1_studio.skill_library import PACK_ID

            pack_id = str(payload.get("id") or "").strip()
            if not PACK_ID.fullmatch(pack_id):
                pack_id = new_pack_id()
            return build_skill_zip(
                pack_id=pack_id,
                title=title,
                description=str(payload.get("description") or ""),
                instructions=str(payload.get("instructions") or ""),
                workflow=workflow,
                groups=groups_by_id(self.motion_groups),
                trigger=payload.get("trigger") if isinstance(payload.get("trigger"), dict) else None,
            )
        except (SkillError, MotionError) as error:
            raise ProgramError(str(error)) from error

    def import_skill_pack(self, raw: bytes) -> dict:
        try:
            loaded = load_skill_zip(raw)
        except SkillError as error:
            raise ProgramError(str(error)) from error
        if loaded["groups"]:
            incoming = {group["id"] for group in loaded["groups"]}
            self.motion_groups = [item for item in self.motion_groups if item["id"] not in incoming]
            self.motion_groups.extend(loaded["groups"])
            save_library(self.motion_path, self.motion_groups)
        title = loaded["title"] or "未命名技能"
        note = "点「运行技能」才会发给 R1。"
        if loaded["trigger"]:
            note = "这个包带触发器。运行时会先等语音或视觉，等到了才做后面的积木。" + note
        self.last_error = ""
        self.last_reply = f"已导入技能「{title}」。{note}"
        return {
            **self.state(),
            "ok": True,
            "id": loaded["id"],
            "title": title,
            "description": loaded["description"],
            "workflow": loaded["workflow"],
            "trigger": loaded["trigger"],
        }


    def llm_ask(self, question: str, system: str = "") -> dict:
        """把一段话转给已配置的 DeepSeek。不执行动作。"""
        import json as json_mod
        from urllib import request as urlrequest

        from r1_agent.planner import chat_body, extract_message_text, load_deepseek_key

        question = (question or "").strip()
        if not question:
            return {"ok": False, "error": "没有要问的内容。"}
        api_key = (self.llm_key or load_deepseek_key() or "").strip()
        if not api_key:
            return {"ok": False, "error": "没有 DeepSeek 密钥。在「校园识别」页保存，或设置环境变量 DEEPSEEK_API_KEY。"}
        messages = []
        system = (system or "").strip()
        if system:
            messages.append({"role": "system", "content": system[:4000]})
        messages.append({"role": "user", "content": question[:6000]})
        body = chat_body(self.llm_model, messages, temperature=0.2, max_tokens=900)
        req = urlrequest.Request(
            self.llm_url,
            data=body,
            headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urlrequest.urlopen(req, timeout=25) as response:
                envelope = json_mod.loads(response.read())
            answer = extract_message_text(envelope["choices"][0]["message"])
        except Exception as error:
            return {"ok": False, "error": f"大模型没有回应：{error}"}
        if not answer:
            return {"ok": False, "error": "大模型没有给出回答。"}
        return {"ok": True, "answer": answer}

    def run_python(self, source: str) -> dict:
        try:
            planned = compile_python(source, self.catalog)
        except SkillError as error:
            raise ProgramError(str(error)) from error
        return self._run_planned(planned, "正在执行 Python 教学指令。")
