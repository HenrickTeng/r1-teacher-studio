import io
import json
import zipfile

from r1_studio.preview_import import inspect_file
from r1_studio.skillpack import SkillError


def _zip(files: dict) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as archive:
        for name, text in files.items():
            archive.writestr(name, text)
    return buf.getvalue()


def test_project_zip_keeps_skills_and_edges():
    project = {
        "schema": "eduplatform-agent-project/v1",
        "id": "proj_demo",
        "name": "科技展接待助手",
        "goal": "先问好再道别",
        "rules": "访客说再见就结束",
        "model": "r1",
        "skills": [
            {"id": "s1", "name": "欢迎", "purpose": "问好", "triggers": ["你好"], "x": 24, "y": 148, "workflow": [{"kind": "action", "id": "wave", "source": "builtin", "amount": 1}]},
            {"id": "s2", "name": "道别", "purpose": "结束", "triggers": ["再见"], "role": "end", "x": 24, "y": 276, "workflow": [{"kind": "say", "text": "再见"}]},
        ],
        "edges": [{"from": "s1", "to": "s2", "label": "然后"}],
    }
    found = inspect_file(_zip({"project.json": json.dumps(project), "AGENT.md": "# 科技展接待助手\n"}))
    assert found["kind"] == "project"
    assert found["project"]["name"] == "科技展接待助手"
    assert found["project"]["skills"][0]["workflow"][0]["label"] == "招手"
    assert found["project"]["edges"][0]["to"] == "s2"
    assert "科技展" in found["project"]["agent_md"]


def test_skill_md_and_python_and_service_json():
    md = inspect_file(b"---\nname: welcome-guest\ndescription: when a guest arrives\nallowed-tools: wave, say\n---\n\n# steps\n", "SKILL.md")
    assert md["kind"] == "skill_md"
    assert md["tools"] == ["wave", "say"]
    assert "steps" in md["markdown"]
    py = inspect_file(b"robot.wave(times=1)\n", "demo.py")
    assert py["kind"] == "python"
    service = inspect_file(json.dumps({
        "title": "迎宾",
        "skills": [{"id": "a", "name": "招手", "desc": "问好", "workflow": []}],
        "rules": [{"when": "arrive", "skillId": "a", "interrupt": True}],
    }).encode(), "service.json")
    assert service["kind"] == "service"
    assert service["service"]["rules"][0]["when"] == "arrive"


def test_unknown_file_is_rejected():
    try:
        inspect_file(b"hello", "notes.txt")
    except SkillError as error:
        assert "认不出" in str(error)
    else:
        raise AssertionError("should reject")
