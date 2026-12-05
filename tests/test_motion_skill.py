import io
import json
import zipfile
from datetime import datetime, timezone

from imitate.joints import ARM_JOINTS, READY_POSE_DEG
from r1_agent.catalog import load_catalog
from r1_agent.executor import SimulatedBackend
from r1_studio.camera import FrameSource
from r1_studio.motion_library import export_motion, import_motion, save_library, load_library
from r1_studio.session import StudioSession
from r1_studio.skillpack import SkillError, build_skill_zip, compile_python, expand_workflow, load_skill_zip


def _frame(interval: float) -> dict:
    return {
        "interval": interval,
        "captured_at": datetime.now(timezone.utc).isoformat(),
        "source": "camera",
        "mirror": True,
        "pose_deg": dict(READY_POSE_DEG),
    }


def test_motion_export_roundtrip_keeps_human_degrees():
    group = {"id": "wave_custom", "name": "自定义挥手", "frames": [_frame(0), _frame(0.4)]}
    exported = export_motion(group)
    assert exported["schema_version"] == "r1-arm-imitate-mirror/v1"
    assert exported["angle_convention"] == "eduplatform-r1-mjcf/v1"
    assert exported["hardware_authorized"] is False
    restored = import_motion(exported)
    for name in ARM_JOINTS:
        assert abs(restored["frames"][0]["pose_deg"][name] - READY_POSE_DEG[name]) < 0.05


def test_library_file_and_skill_zip(tmp_path):
    group = {"id": "wave_custom", "name": "自定义挥手", "frames": [_frame(0)]}
    path = tmp_path / "motion_library.json"
    save_library(path, [group])
    loaded = load_library(path)
    catalog = load_catalog()
    workflow = [
        {"kind": "action", "id": "wave", "amount": 2, "source": "builtin"},
        {"kind": "action", "id": "wave_custom", "amount": 1, "source": "custom"},
        {"kind": "wait", "seconds": 0.2},
    ]
    planned = expand_workflow(workflow, {item["id"]: item for item in loaded}, catalog)
    assert [step["kind"] for step in planned] == ["catalog", "catalog", "arm", "wait"]
    blob = build_skill_zip(
        pack_id="sp_test",
        title="迎宾",
        description="",
        workflow=workflow,
        groups={item["id"]: item for item in loaded},
    )
    with zipfile.ZipFile(io.BytesIO(blob)) as archive:
        skill = json.loads(archive.read("skill.json"))
        action = json.loads(archive.read("actions/wave_custom.json"))
        assert "SKILL.md" in archive.namelist()
    assert skill["schema_version"] == "eduplatform-skillpack/v4"
    loaded = load_skill_zip(blob)
    assert loaded["workflow"][1]["id"] == "wave_custom"
    assert loaded["workflow"][1]["label"] == "自定义挥手"
    assert action["schema_version"] == "r1-arm-imitate-mirror/v1"
    try:
        expand_workflow([{"kind": "action", "id": "sit", "amount": 1, "source": "builtin"}], {}, catalog)
        assert False
    except SkillError:
        pass


def test_skill_turn_keeps_velocity_args():
    catalog = load_catalog()
    planned = expand_workflow(
        [{"kind": "action", "id": "turn_left", "amount": 90, "source": "builtin"}],
        {},
        catalog,
    )
    action = planned[0]["action"]
    assert action.kind == "turn"
    assert action.name == "turn_left"
    assert action.args["omega"] == 1.0
    assert action.args["duration"] == 1.571


def test_if_runs_only_the_chosen_branch_and_side_step_maps():
    catalog = load_catalog()
    chosen = expand_workflow(
        [{
            "kind": "if",
            "simBranch": "else",
            "then": [{"kind": "action", "id": "wave", "amount": 1, "source": "builtin"}],
            "else": [{"kind": "action", "id": "side_left", "amount": 1, "source": "builtin"}],
        }],
        {},
        catalog,
    )
    assert chosen[0]["action"].name == "move_left_slow"
    try:
        expand_workflow(
            [{"kind": "if", "then": [], "else": []}],
            {},
            catalog,
        )
        assert False
    except SkillError:
        pass


def test_python_and_session_playback(tmp_path):
    catalog = load_catalog()
    planned = compile_python("robot.wave(times=2)\nrobot.stop()\nrobot.nod()", catalog)
    assert [step["action"].name for step in planned] == ["wave_right", "wave_right", "stop_move"]
    try:
        compile_python("robot.sit()", catalog)
        assert False
    except SkillError:
        pass
    session = StudioSession(
        backend=SimulatedBackend(),
        camera=FrameSource(None),
        hardware=False,
        groups_path=tmp_path / "custom_groups.json",
    )
    session.set_mode("skills")
    session.save_motion_group({"id": "wave_custom", "name": "自定义挥手", "frames": [_frame(0)]})
    result = session.play_motion_group("wave_custom")
    assert result["ok"] is True
    assert any(line.startswith("TRACK") for line in session.backend.events)
    session.backend.events.clear()
    pack = build_skill_zip(
        pack_id="sp_import",
        title="迎宾",
        description="挥手",
        workflow=[{"kind": "action", "id": "wave", "amount": 2, "source": "builtin"}],
        groups={},
    )
    imported = session.import_skill_pack(pack)
    assert imported["ok"] is True
    assert imported["title"] == "迎宾"
    assert imported["workflow"][0]["label"] == "招手"
    assert session.backend.events == []


def test_run_skill_starts_from_idle(tmp_path):
    session = StudioSession(
        backend=SimulatedBackend(),
        camera=FrameSource(None),
        hardware=False,
        groups_path=tmp_path / "custom_groups.json",
    )
    assert session.mode == "idle"
    result = session.run_skill(
        [
            {"kind": "action", "id": "walk_forward", "amount": 1, "source": "builtin"},
            {"kind": "action", "id": "wave", "amount": 1, "source": "builtin"},
        ]
    )
    assert result["ok"] is True
    assert session.mode == "skills"
    assert any(item.startswith("MOVE") for item in session.backend.events)
    assert any(item.startswith("ARM wave_right") for item in session.backend.events)
    empty = session.run_skill([])
    assert empty["ok"] is False
    assert "导入" in empty["error"]
