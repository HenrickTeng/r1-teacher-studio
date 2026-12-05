"""把课程平台第 6–9 步导出的文件读成教师台能预览的结构。

认这些文件：
- 技能包 zip（根目录 skill.json，eduplatform-skillpack/v3 或 v4）
- Skill 项目包 zip（根目录 project.json，eduplatform-agent-project/v1）或单独的 project.json
- 大模型技能 SKILL.md
- skill.py 或其它 .py
- 编排服务的 JSON（skills + rules）。平台这一步目前不下载文件，教师台仍按同一结构预览。
"""

from __future__ import annotations

import io
import json
import zipfile

from .skillpack import SkillError, _label_steps, load_skill_zip

PROJECT_SCHEMA = "eduplatform-agent-project/v1"
MAX_ZIP_BYTES = 6_000_000


def inspect_file(blob: bytes, filename: str = "") -> dict:
    name = (filename or "").lower()
    if blob.startswith(b"PK"):
        return _from_zip(blob)
    text = _text(blob)
    if text.lstrip().startswith("{"):
        return _from_json(text)
    if text.lstrip().startswith("---") or name.endswith(".md"):
        return _from_skill_md(text)
    if name.endswith(".py") or "robot." in text:
        return {"ok": True, "kind": "python", "title": filename or "program.py", "python": text[:20_000]}
    raise SkillError("认不出这个文件。请用技能包 zip、项目包 zip、project.json、SKILL.md 或 .py。")


def _from_zip(blob: bytes) -> dict:
    if len(blob) > MAX_ZIP_BYTES:
        raise SkillError("文件超过 6MB。")
    try:
        archive = zipfile.ZipFile(io.BytesIO(blob))
    except zipfile.BadZipFile as error:
        raise SkillError("这不是 zip。") from error
    with archive:
        names = [item for item in archive.namelist() if not item.endswith("/") and ".." not in item.split("/")]
        if "project.json" in names:
            project = _project(json.loads(_read(archive, "project.json")))
            project["agent_md"] = _optional_text(archive, "AGENT.md")
            project["readme"] = _optional_text(archive, "README.md")
            return {"ok": True, "kind": "project", "title": project["name"], "project": project, "files": names[:40]}
        if "skill.json" in names:
            loaded = load_skill_zip(blob)
            return {
                "ok": True,
                "kind": "skillpack",
                "id": loaded["id"],
                "title": loaded["title"],
                "description": loaded["description"],
                "instructions": loaded["instructions"],
                "workflow": loaded["workflow"],
                "trigger": loaded["trigger"],
                "groups": loaded["groups"],
                "python": _optional_text(archive, "skill.py"),
                "skill_md": _optional_text(archive, "SKILL.md"),
                "files": names[:40],
            }
        skill_md = next((item for item in names if item.endswith("SKILL.md")), "")
        skill_py = next((item for item in names if item.endswith("skill.py") or item.endswith(".py")), "")
        if skill_md:
            parsed = _from_skill_md(_read(archive, skill_md))
            parsed["files"] = names[:40]
            if skill_py:
                parsed["python"] = _optional_text(archive, skill_py)
            return parsed
        if skill_py:
            return {"ok": True, "kind": "python", "title": skill_py, "python": _optional_text(archive, skill_py), "files": names[:40]}
    raise SkillError("压缩包里没有 project.json、skill.json 或 SKILL.md。")


def _from_json(text: str) -> dict:
    try:
        payload = json.loads(text)
    except json.JSONDecodeError as error:
        raise SkillError("JSON 无法读取。") from error
    if not isinstance(payload, dict):
        raise SkillError("JSON 必须是一个对象。")
    if payload.get("schema") == PROJECT_SCHEMA or (isinstance(payload.get("skills"), list) and isinstance(payload.get("edges"), list) and "rules" not in payload):
        project = _project(payload)
        return {"ok": True, "kind": "project", "title": project["name"], "project": project}
    if isinstance(payload.get("skills"), list) and isinstance(payload.get("rules"), list):
        return {"ok": True, "kind": "service", "title": str(payload.get("title") or "服务过程")[:40], "service": _service(payload)}
    if isinstance(payload.get("workflow"), list):
        workflow = _label_steps(payload["workflow"], {})
        return {
            "ok": True,
            "kind": "skillpack",
            "title": str(payload.get("title") or payload.get("name") or "技能")[:40],
            "description": str(payload.get("description") or "")[:200],
            "workflow": workflow,
            "trigger": payload.get("trigger") if isinstance(payload.get("trigger"), dict) else None,
            "groups": [],
        }
    raise SkillError("这份 JSON 不是项目、服务过程或技能流程。")


def _project(payload: dict) -> dict:
    skills_raw = payload.get("skills") if isinstance(payload.get("skills"), list) else []
    skills = []
    for item in skills_raw[:12]:
        if not isinstance(item, dict):
            continue
        workflow = item.get("workflow") if isinstance(item.get("workflow"), list) else []
        skills.append({
            "id": str(item.get("id") or f"skill_{len(skills)}")[:60],
            "name": str(item.get("name") or "未命名")[:40],
            "purpose": str(item.get("purpose") or item.get("desc") or "")[:200],
            "instructions": str(item.get("instructions") or item.get("llm") or "")[:500],
            "triggers": [str(part)[:40] for part in item.get("triggers") or [] if str(part).strip()][:8],
            "role": "end" if item.get("role") == "end" else "normal",
            "x": _num(item.get("x"), 24),
            "y": _num(item.get("y"), 24),
            "workflow": _label_steps(workflow, {}),
        })
    edges = []
    for item in (payload.get("edges") or [])[:24]:
        if isinstance(item, dict) and item.get("from") and item.get("to"):
            edges.append({"from": str(item["from"]), "to": str(item["to"]), "label": str(item.get("label") or "")[:20]})
    return {
        "schema": PROJECT_SCHEMA,
        "id": str(payload.get("id") or "proj_import")[:60],
        "name": str(payload.get("name") or "导入的项目")[:40],
        "goal": str(payload.get("goal") or "")[:300],
        "rules": str(payload.get("rules") or "")[:500],
        "model": "go2" if payload.get("model") == "go2" else "r1",
        "skills": skills,
        "edges": edges,
    }


def _service(payload: dict) -> dict:
    skills = []
    for item in payload.get("skills") or []:
        if not isinstance(item, dict):
            continue
        workflow = item.get("workflow") if isinstance(item.get("workflow"), list) else []
        skills.append({
            "id": str(item.get("id") or f"s{len(skills)}")[:40],
            "name": str(item.get("name") or "小技能")[:20],
            "desc": str(item.get("desc") or item.get("purpose") or "")[:80],
            "llm": str(item.get("llm") or item.get("instructions") or "")[:200],
            "workflow": _label_steps(workflow, {}),
        })
    rules = []
    for item in (payload.get("rules") or [])[:8]:
        if isinstance(item, dict) and item.get("when"):
            rules.append({
                "when": str(item.get("when")),
                "keyword": str(item.get("keyword") or "")[:20],
                "skillId": str(item.get("skillId") or ""),
                "interrupt": bool(item.get("interrupt")),
            })
    return {"title": str(payload.get("title") or "服务过程")[:40], "skills": skills[:6], "rules": rules, "nearMeters": payload.get("nearMeters") or 0.8}


def _from_skill_md(text: str) -> dict:
    body = text
    meta: dict[str, str] = {}
    stripped = text.lstrip()
    if stripped.startswith("---"):
        parts = stripped.split("---", 2)
        if len(parts) >= 3:
            for line in parts[1].splitlines():
                if ":" in line:
                    key, value = line.split(":", 1)
                    meta[key.strip()] = value.strip().strip('"').strip("'")
            body = parts[2].strip()
    tools = [part.strip() for part in meta.get("allowed-tools", "").split(",") if part.strip()]
    return {
        "ok": True,
        "kind": "skill_md",
        "title": meta.get("name") or "大模型技能",
        "description": meta.get("description") or "",
        "tools": tools,
        "markdown": body[:8000],
    }


def _text(blob: bytes) -> str:
    try:
        return blob.decode("utf-8-sig")
    except UnicodeDecodeError as error:
        raise SkillError("文件不是 UTF-8 文本。") from error


def _read(archive: zipfile.ZipFile, name: str) -> str:
    try:
        return archive.read(name).decode("utf-8")
    except (KeyError, UnicodeDecodeError) as error:
        raise SkillError(f"{name} 无法读取。") from error


def _optional_text(archive: zipfile.ZipFile, name: str) -> str:
    if name not in archive.namelist():
        return ""
    try:
        return archive.read(name).decode("utf-8")[:20_000]
    except UnicodeDecodeError:
        return ""


def _num(value, fallback: float) -> float:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return fallback
    if number < 0 or number > 4000:
        return fallback
    return number
