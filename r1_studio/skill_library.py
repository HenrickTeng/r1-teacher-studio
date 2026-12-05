"""本机技能库。一份技能一个 zip，文件名是平台技能 id，标题可以重复。"""

from __future__ import annotations

import re
from pathlib import Path

from r1_studio.skillpack import SkillError, build_skill_zip, load_skill_zip, new_pack_id

PACK_ID = re.compile(r"sp_[a-z0-9]{8}_[a-z0-9]{4}")


def skill_path(folder: Path, pack_id: str) -> Path:
    if not PACK_ID.fullmatch(pack_id):
        raise SkillError("技能 id 要用平台的 sp_ 编号。")
    return folder / f"{pack_id}.zip"


def list_skills(folder: Path) -> list[dict]:
    migrate_folder(folder)
    if not folder.is_dir():
        return []
    found: list[dict] = []
    for path in sorted(folder.glob("*.zip")):
        try:
            loaded = load_skill_zip(path.read_bytes())
        except (OSError, SkillError):
            continue
        found.append(
            {
                "id": loaded["id"] or path.stem,
                "name": loaded["title"] or path.stem,
                "file": path.name,
            }
        )
    found.sort(key=lambda item: item["name"])
    return found


def save_skill_zip(folder: Path, pack_id: str, blob: bytes) -> Path:
    folder.mkdir(parents=True, exist_ok=True)
    path = skill_path(folder, pack_id)
    temporary = path.with_suffix(".zip.part")
    temporary.write_bytes(blob)
    temporary.replace(path)
    return path


def read_skill_zip(folder: Path, pack_id: str) -> bytes:
    path = skill_path(folder, pack_id)
    if not path.is_file():
        raise SkillError(f"本机技能库里没有 {pack_id}。")
    return path.read_bytes()


def migrate_folder(folder: Path) -> None:
    """把按标题保存的旧包改成平台 id 文件名和平台包结构。"""
    if not folder.is_dir():
        return
    for path in list(folder.glob("*.zip")):
        try:
            blob = path.read_bytes()
            loaded = load_skill_zip(blob)
        except (OSError, SkillError):
            continue
        import io
        import json
        import zipfile

        try:
            with zipfile.ZipFile(io.BytesIO(blob)) as archive:
                skill = json.loads(archive.read("skill.json"))
        except (zipfile.BadZipFile, KeyError, json.JSONDecodeError):
            continue
        package = skill.get("package") if isinstance(skill.get("package"), dict) else {}
        pack_id = str(loaded["id"] or "")
        modern = package.get("layout") == "compact" and PACK_ID.fullmatch(pack_id) and path.name == f"{pack_id}.zip"
        if modern:
            continue
        if not PACK_ID.fullmatch(pack_id):
            pack_id = new_pack_id()
        groups = {group["id"]: group for group in loaded["groups"]}
        rebuilt = build_skill_zip(
            pack_id=pack_id,
            title=loaded["title"] or path.stem,
            description=loaded["description"],
            instructions=loaded["instructions"],
            workflow=loaded["workflow"],
            groups=groups,
            trigger=loaded["trigger"],
        )
        target = folder / f"{pack_id}.zip"
        temporary = target.with_suffix(".zip.part")
        temporary.write_bytes(rebuilt)
        temporary.replace(target)
        if path.resolve() != target.resolve() and path.exists():
            path.unlink()
