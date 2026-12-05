from __future__ import annotations

import json
from pathlib import Path
import subprocess
import string

from r1_agent.catalog import ROOT

PUNCTUATION_ONLY = set(string.punctuation + "，。！？、；：‘’“”（）《》…")


def compact_speech(text: str) -> str:
    """去掉空格和标点，方便「你好，小白。」对上唤醒词「你好小白」。"""
    return "".join(character for character in text if character not in PUNCTUATION_ONLY and not character.isspace())


def phrase_in_text(phrase: str, text: str) -> bool:
    want = compact_speech(phrase)
    heard = compact_speech(text)
    return bool(want) and want in heard


def _fold_syllable(syllable: str) -> str:
    """同音归并：平翘舌、前后鼻音、n/l，以及「您」听成「你」。"""
    token = syllable.lower()
    if token in {"r1", "r"}:
        return "r1"
    if token == "nin":
        return "ni"
    for sharp, flat in (("zh", "z"), ("ch", "c"), ("sh", "s")):
        if token.startswith(sharp):
            token = flat + token[len(sharp) :]
            break
    if token.startswith("l") and len(token) > 1:
        token = "n" + token[1:]
    for nasal, front in (("iang", "ian"), ("uang", "uan"), ("ang", "an"), ("eng", "en"), ("ing", "in")):
        if token.endswith(nasal):
            token = token[: -len(nasal)] + front
            break
    return token


def _absorb_r1(syllables: list[str]) -> list[str]:
    """「阿一 / 阿伊 / 啊一」是 r1 的同音。"""
    folded: list[str] = []
    index = 0
    while index < len(syllables):
        current = syllables[index]
        nxt = syllables[index + 1] if index + 1 < len(syllables) else ""
        if current in {"a", "e"} and nxt in {"yi", "i", "er"}:
            folded.append("r1")
            index += 2
            continue
        if current in {"r", "r1"} and nxt in {"1", "yi", "i", "er"}:
            folded.append("r1")
            index += 2
            continue
        folded.append(current)
        index += 1
    return folded


def _syllables(text: str, *, fold_r1: bool) -> list[str]:
    from pypinyin import lazy_pinyin

    raw = compact_speech(text).replace("R1", "r1")
    syllables = [_fold_syllable(piece) for piece in lazy_pinyin(raw, errors="default")]
    syllables = [piece for piece in syllables if piece.isalnum()]
    return _absorb_r1(syllables) if fold_r1 else syllables


def _name_tail(syllables: list[str]) -> list[str]:
    """问候可以少听，「小白」这两个音必须都在，而且不能换成别的字。"""
    if len(syllables) <= 2:
        return syllables
    return syllables[-2:]


def wake_matches(phrase: str, text: str) -> bool:
    """字面包含，或拼音同音。四字唤醒可以少掉前面的「你好」，名字的音要对上。"""
    if phrase_in_text(phrase, text):
        return True
    fold_r1 = "r1" in compact_speech(phrase).lower()
    want = _syllables(phrase, fold_r1=fold_r1)
    heard = _syllables(text, fold_r1=fold_r1)
    tail = _name_tail(want)
    if len(tail) < 2 or len(heard) < len(tail):
        return False
    for start in range(len(heard) - len(tail) + 1):
        if heard[start : start + len(tail)] == tail:
            return True
    return False


def _usable_text(text: str) -> bool:
    compact = "".join(character for character in text if character not in PUNCTUATION_ONLY and not character.isspace())
    return sum(1 for character in compact if "\u4e00" <= character <= "\u9fff") >= 2


def select_transcript(output: str, *, minimum_confidence: float = 0.45) -> dict:
    candidates: list[dict] = []
    for line in output.splitlines():
        try:
            message = json.loads(line.strip())
        except (json.JSONDecodeError, TypeError):
            continue
        text = message.get("text")
        confidence = message.get("confidence", 1.0)
        normalized = text.strip() if isinstance(text, str) else ""
        if (
            normalized
            and _usable_text(normalized)
            and "<|nospeech|>" not in normalized
            and isinstance(confidence, (int, float))
            and confidence >= minimum_confidence
        ):
            candidates.append(message)
    if not candidates:
        raise ValueError("ASR output contains no acceptable transcript")
    final = [candidate for candidate in candidates if candidate.get("is_final") is True]
    return max(final, key=lambda item: item.get("confidence", 0)) if final else candidates[-1]


def listen_once(
    interface: str,
    *,
    binary: Path | None = None,
    timeout_s: int = 30,
    minimum_confidence: float = 0.45,
) -> str:
    path = binary or ROOT / "build/robot/r1_asr_listener"
    completed = subprocess.run(
        [str(path), interface, str(timeout_s)],
        text=True,
        capture_output=True,
        timeout=timeout_s + 5,
        check=False,
    )
    if completed.returncode:
        raise RuntimeError(completed.stderr.strip() or "R1 ASR failed")
    return select_transcript(completed.stdout, minimum_confidence=minimum_confidence)["text"]
