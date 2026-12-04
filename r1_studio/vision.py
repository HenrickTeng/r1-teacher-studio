"""校园识别：看一眼 + 对话。优先公司 DeepSeek 多模态（默认 deepseek-flash / V4.1），
本地检测器作后备。有校园背景就按平面指路；没有具体馆藏就只说类型和寻找方向。
"""

from __future__ import annotations

import json
import os
import re
from dataclasses import dataclass
from pathlib import Path
from urllib import error, request

from r1_agent.catalog import ROOT
from r1_agent.planner import (
    chat_body,
    extract_message_text,
    load_deepseek_key,
    load_deepseek_model,
    load_deepseek_url,
    normalize_chat_url,
)

VISION_PHRASES = (
    "进入物体识别",
    "进入物品识别",
    "物体识别模式",
    "物品识别模式",
    "失物识别",
    "失物招领",
    "识别一下",
    "这是什么",
    "看看这是什么",
    "帮我认一下",
    "这本书该放",
    "该书放",
    "该放在哪",
    "该放哪里",
    "该放那儿",
    "该放那里",
    "放哪儿",
    "去哪找",
    "去哪儿找",
    "这是什么书",
    "帮我看看",
    "看一下这个",
    "校园导览",
)

CAMPUS_DIR = ROOT / "scenes" / "campus"

COCO_TO_LOST = {
    "bottle": ("水瓶", "水瓶或饮料瓶"),
    "wine glass": ("杯子", "杯子"),
    "cup": ("杯子", "杯子"),
    "bowl": ("餐具", "碗或餐盒"),
    "backpack": ("书包", "书包"),
    "handbag": ("包", "手提包"),
    "suitcase": ("箱子", "行李箱或大包"),
    "umbrella": ("雨伞", "雨伞"),
    "book": ("书本", "书本或作业本"),
    "cell phone": ("手机", "手机"),
    "remote": ("遥控器", "遥控器"),
    "laptop": ("电脑", "笔记本电脑"),
    "keyboard": ("文具", "键盘"),
    "mouse": ("文具", "鼠标"),
    "scissors": ("文具", "剪刀"),
    "clock": ("其他", "时钟或手表"),
    "tie": ("衣物", "领带或衣物"),
    "teddy bear": ("玩具", "毛绒玩具"),
    "sports ball": ("球类", "球"),
    "bottle cap": ("水瓶", "瓶盖"),
    "green ball": ("球类", "绿色的球"),
    "red ball": ("球类", "红色的球"),
    "orange ball": ("球类", "橙色的球"),
    "yellow ball": ("球类", "黄色的球"),
    "blue ball": ("球类", "蓝色的球"),
    "purple ball": ("球类", "紫色的球"),
}

# 近距离举着纯色球时，检测器常把它猜成电视、椅子、甜甜圈。这些低分结果让路。
_HELD_NOISE = {"tv", "chair", "couch", "dining table", "bed", "donut", "cake", "pizza", "toilet"}

# EfficientDet 的 COCO 类别。物品列表只显示中文，不再回落成英文标签。
COCO_ZH = {
    "person": "人",
    "bicycle": "自行车",
    "car": "汽车",
    "motorcycle": "摩托车",
    "airplane": "飞机",
    "bus": "公交车",
    "train": "火车",
    "truck": "卡车",
    "boat": "船",
    "traffic light": "红绿灯",
    "fire hydrant": "消防栓",
    "stop sign": "停止标志",
    "parking meter": "停车计时器",
    "bench": "长椅",
    "bird": "鸟",
    "cat": "猫",
    "dog": "狗",
    "horse": "马",
    "sheep": "羊",
    "cow": "牛",
    "elephant": "大象",
    "bear": "熊",
    "zebra": "斑马",
    "giraffe": "长颈鹿",
    "backpack": "书包",
    "umbrella": "雨伞",
    "handbag": "手提包",
    "tie": "领带",
    "suitcase": "行李箱",
    "frisbee": "飞盘",
    "skis": "滑雪板",
    "snowboard": "单板滑雪板",
    "sports ball": "球",
    "kite": "风筝",
    "baseball bat": "棒球棒",
    "baseball glove": "棒球手套",
    "skateboard": "滑板",
    "surfboard": "冲浪板",
    "tennis racket": "网球拍",
    "bottle": "水瓶",
    "wine glass": "杯子",
    "cup": "杯子",
    "fork": "叉子",
    "knife": "刀子",
    "spoon": "勺子",
    "bowl": "碗",
    "banana": "香蕉",
    "apple": "苹果",
    "sandwich": "三明治",
    "orange": "橙子",
    "broccoli": "西兰花",
    "carrot": "胡萝卜",
    "hot dog": "热狗",
    "pizza": "披萨",
    "donut": "甜甜圈",
    "cake": "蛋糕",
    "chair": "椅子",
    "couch": "沙发",
    "potted plant": "盆栽",
    "bed": "床",
    "dining table": "餐桌",
    "toilet": "马桶",
    "tv": "电视",
    "laptop": "笔记本电脑",
    "mouse": "鼠标",
    "remote": "遥控器",
    "keyboard": "键盘",
    "cell phone": "手机",
    "microwave": "微波炉",
    "oven": "烤箱",
    "toaster": "烤面包机",
    "sink": "水槽",
    "refrigerator": "冰箱",
    "book": "书本",
    "clock": "时钟",
    "vase": "花瓶",
    "scissors": "剪刀",
    "teddy bear": "毛绒玩具",
    "hair drier": "吹风机",
    "toothbrush": "牙刷",
}


@dataclass(frozen=True)
class Detection:
    label: str
    score: float
    box: tuple[float, float, float, float] = (0.0, 0.0, 1.0, 1.0)

    @property
    def category(self) -> str:
        mapped = COCO_TO_LOST.get(self.label.lower())
        return mapped[0] if mapped else "其他"

    @property
    def title_zh(self) -> str:
        mapped = COCO_TO_LOST.get(self.label.lower())
        if mapped:
            return mapped[1]
        return COCO_ZH.get(self.label.lower(), "物品")


def is_vision_intent(text: str) -> bool:
    compact = re.sub(r"\s+", "", text)
    return any(phrase in compact for phrase in VISION_PHRASES)


def load_campus_text(name: str = "context.txt") -> str:
    path = CAMPUS_DIR / name
    try:
        return path.read_text(encoding="utf-8").strip()
    except FileNotFoundError:
        return ""


def campus_system_prompt(campus_context: str) -> str:
    rules = (
        "你是校园里的 Unitree R1 课堂助手，能看眼前物品，回答失物招领、问路、"
        "「这本书该放哪」这类有逻辑的校园问题。"
        "用两三句适合中学生的中文。不要提 API、模型或检测分数。"
        "规则：校园背景里写明的地点、楼层、房间、书架必须遵守；"
        "背景没写的地点，禁止编造具体楼层、房间号、架号。"
        "没有馆藏平面时：先说物品类型（如语文课本、水瓶），再给合理寻找方向"
        "（教学楼、班级图书角、失物招领处、问老师），并说明这是根据常识的建议。"
        "有图书馆平面时：书按学科放到对应楼层区域；水杯书包雨伞等非图书交还书处失物柜。"
        "画面里的人是来问问题的同学，不是失物。不要说看到了 person，不要把人登记成失物。"
        "有两位及以上同学、又没有举起的物品时，只说：同学们好。请把需要我识别的东西举到面前。"
        "有多位同学并且看清了举起的物品时，先说同学们好，再只说那件物品。"
        "只有一位同学并且看清了物品时，先说同学你好，再只描述那件物品。"
    )
    context = (campus_context or "").strip()
    if context:
        return rules + "\n\n【校园背景】\n" + context
    return rules + "\n\n【校园背景】未提供具体场所平面。不要编造楼层房间号。"


def _iou(a: tuple[float, float, float, float], b: tuple[float, float, float, float]) -> float:
    ax1, ay1, ax2, ay2 = a
    bx1, by1, bx2, by2 = b
    ix1, iy1 = max(ax1, bx1), max(ay1, by1)
    ix2, iy2 = min(ax2, bx2), min(ay2, by2)
    inter = max(0.0, ix2 - ix1) * max(0.0, iy2 - iy1)
    if inter <= 0:
        return 0.0
    area_a = max(0.0, ax2 - ax1) * max(0.0, ay2 - ay1)
    area_b = max(0.0, bx2 - bx1) * max(0.0, by2 - by1)
    union = area_a + area_b - inter
    return inter / union if union else 0.0


def count_people(items: list[Detection], *, min_score: float = 0.35) -> int:
    """重叠很大的人框算同一个人。举手的同学仍算一位，不会被当成失物。"""
    boxes = [
        item.box
        for item in items
        if item.label.lower() == "person" and item.score >= min_score
    ]
    boxes.sort(key=lambda box: (box[2] - box[0]) * (box[3] - box[1]), reverse=True)
    kept: list[tuple[float, float, float, float]] = []
    for box in boxes:
        if all(_iou(box, other) < 0.45 for other in kept):
            kept.append(box)
    return len(kept)


def lost_objects(items: list[Detection], *, min_score: float = 0.35) -> list[Detection]:
    objects = [item for item in items if item.label.lower() != "person" and item.score >= min_score]
    objects.sort(key=lambda item: item.score, reverse=True)
    return objects


def campus_user_text(question: str, detections: list[Detection]) -> str:
    asked = (question or "").strip() or "请看眼前画面：这是什么？如果是校园物品，说明类型，以及可以怎么处理或去哪。"
    objects = lost_objects(detections, min_score=0.0)
    labels = "、".join(f"{item.title_zh}({item.category})" for item in objects[:6]) or "没有认出举起的物品"
    people = count_people(detections)
    who = "没有看到同学" if people == 0 else f"大约 {people} 位同学在镜头前"
    return f"同学问：{asked}\n画面情况：{who}。人不是失物。\n本地检测参考（可与画面不一致）：{labels}"


def summarize_detections(items: list[Detection], *, min_score: float = 0.35) -> str:
    return local_campus_reply(items, min_score=min_score)


_SCREEN_LIKE = {"tv", "laptop", "cell phone", "remote"}


def _asked_about_book(question: str) -> bool:
    compact = re.sub(r"\s+", "", question or "")
    return any(word in compact for word in ("书", "课本", "作业"))


def local_campus_reply(items: list[Detection], *, min_score: float = 0.35, question: str = "") -> str:
    people = count_people(items, min_score=min_score)
    objects = lost_objects(items, min_score=min_score)
    if _asked_about_book(question):
        top = objects[0].label.lower() if objects else ""
        if top != "book" and top in {"", *_SCREEN_LIKE}:
            if people >= 2:
                return "同学们好。你们举着的我先按书来认。请把封面正对镜头，一次举一本。"
            if people == 1:
                return "同学你好。你举着的我先按书来认。请把封面正对镜头，字要能看清。"
            return "我先按书来认。请把封面正对镜头，字要能看清。"
    if people >= 2 and not objects:
        return "同学们好。请把需要我识别的东西举到面前，一次举一件就好。"
    if people == 1 and not objects:
        return "同学你好。请把要我识别的东西举到镜头前面。"
    if not objects:
        return "这一帧里我没有认出常见的校园失物。请把物品举到镜头前面，再试一次。"
    top = objects[0]
    extra = [item.title_zh for item in objects[1:3] if item.category != top.category]
    if people >= 2:
        line = f"同学们好。举在前面的看起来是{top.title_zh}，属于{top.category}类失物。"
    elif people == 1:
        line = f"同学你好。你举着的看起来是{top.title_zh}，属于{top.category}类失物。"
    else:
        line = f"我看到最可能是{top.title_zh}，属于{top.category}类失物。"
    if extra:
        line += "另外还看到" + "、".join(extra) + "。"
    line += "请到失物招领处登记，不要把别人的东西带走。"
    return line


def _chat_complete(messages: list[dict], *, api_key: str, api_url: str, model: str, timeout_s: float = 25) -> str:
    body = chat_body(model, messages, temperature=0.2, max_tokens=280)
    req = request.Request(
        normalize_chat_url(api_url),
        data=body,
        headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
        method="POST",
    )
    with request.urlopen(req, timeout=timeout_s) as response:
        envelope = json.loads(response.read())
    return extract_message_text(envelope["choices"][0]["message"])


def ask_campus(
    *,
    question: str,
    detections: list[Detection],
    jpeg: bytes = b"",
    campus_context: str = "",
    history: list[dict] | None = None,
    api_key: str = "",
    api_url: str = "",
    model: str = "",
) -> str:
    """看图+校园背景对话。多模态失败则退回纯文本；再失败用本地检测草稿。"""
    key = (api_key or load_deepseek_key() or os.getenv("VLM_API_KEY") or "").strip()
    url = api_url or os.getenv("VLM_API_URL") or load_deepseek_url()
    name = (model or os.getenv("VLM_MODEL") or load_deepseek_model()).strip()
    ask_campus.last_error = ""
    draft = local_campus_reply(detections, question=question)
    people = count_people(detections)
    objects = lost_objects(detections)
    if people >= 2 and not objects:
        return draft
    if not key:
        return draft
    system = campus_system_prompt(campus_context)
    user = campus_user_text(question, detections)
    prior = []
    for turn in (history or [])[-8:]:
        role = turn.get("role")
        content = turn.get("content")
        if role in ("user", "assistant") and isinstance(content, str) and content.strip():
            prior.append({"role": role, "content": content.strip()})
    text_messages = [{"role": "system", "content": system}, *prior, {"role": "user", "content": user}]
    if jpeg:
        import base64

        b64 = base64.b64encode(jpeg).decode("ascii")
        vision_messages = [
            {"role": "system", "content": system},
            *prior,
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": user},
                    {"type": "image_url", "image_url": {"url": f"data:image/jpeg;base64,{b64}"}},
                ],
            },
        ]
        try:
            return _chat_complete(vision_messages, api_key=key, api_url=url, model=name) or draft
        except error.HTTPError as exc:
            ask_campus.last_error = _vision_http_error(exc)
            return draft
        except (error.URLError, TimeoutError, KeyError, json.JSONDecodeError, IndexError, TypeError, OSError):
            ask_campus.last_error = "校园识图没有连上，这次只能用本地检测。"
    try:
        return _chat_complete(text_messages, api_key=key, api_url=url, model=name) or draft
    except error.HTTPError as exc:
        ask_campus.last_error = _vision_http_error(exc)
        return draft
    except (error.URLError, TimeoutError, KeyError, json.JSONDecodeError, IndexError, TypeError, OSError):
        ask_campus.last_error = ask_campus.last_error or "校园识图没有连上，这次只能用本地检测。"
        return draft


def _vision_http_error(exc: error.HTTPError) -> str:
    if exc.code in (401, 403):
        return "校园识图接口拒绝了当前密钥，这次只能用本地检测。请在本页重新保存有效密钥。"
    return f"校园识图接口返回 {exc.code}，这次只能用本地检测。"


def enrich_reply_deepseek(labels: list[str], draft: str) -> str:
    fake = [Detection(label=name, score=1.0) for name in labels]
    return ask_campus(question="请用课堂用语说检测结果", detections=fake, jpeg=b"", campus_context="")


def describe_frame_vlm(jpeg: bytes) -> str:
    return ask_campus(question="用一句中文说出画面里最可能的校园物品", detections=[], jpeg=jpeg)


class MediaPipeObjectDetector:
    def __init__(self, model_path: Path | None = None) -> None:
        import urllib.request

        from mediapipe.tasks.python import BaseOptions
        from mediapipe.tasks.python.vision import ObjectDetector, ObjectDetectorOptions, RunningMode
        import mediapipe as mp

        path = model_path or (ROOT / "r1_studio" / "assets" / "efficientdet_lite0.tflite")
        path.parent.mkdir(parents=True, exist_ok=True)
        if not path.is_file() or path.stat().st_size < 100_000:
            url = (
                "https://storage.googleapis.com/mediapipe-models/object_detector/"
                "efficientdet_lite0/float16/1/efficientdet_lite0.tflite"
            )
            urllib.request.urlretrieve(url, path)
        options = ObjectDetectorOptions(
            base_options=BaseOptions(model_asset_path=str(path)),
            running_mode=RunningMode.IMAGE,
            max_results=8,
            score_threshold=0.28,
        )
        self._detector = ObjectDetector.create_from_options(options)
        self._mp = mp

    def detect_bgr(self, frame) -> list[Detection]:
        items = self._detect_once(frame)
        height, width = frame.shape[:2]
        if width < 80 or height < 80:
            return items
        frac = 0.7
        crop_w, crop_h = int(width * frac), int(height * frac)
        x0, y0 = (width - crop_w) // 2, (height - crop_h) // 2
        crop = frame[y0 : y0 + crop_h, x0 : x0 + crop_w]
        for item in self._detect_once(crop):
            items.append(
                Detection(
                    label=item.label,
                    score=item.score,
                    box=(
                        (item.box[0] * crop_w + x0) / width,
                        (item.box[1] * crop_h + y0) / height,
                        (item.box[2] * crop_w + x0) / width,
                        (item.box[3] * crop_h + y0) / height,
                    ),
                )
            )
        return _merge_detections(items)

    def _detect_once(self, frame) -> list[Detection]:
        import cv2

        rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
        image = self._mp.Image(image_format=self._mp.ImageFormat.SRGB, data=rgb)
        result = self._detector.detect(image)
        h, w = frame.shape[:2]
        items: list[Detection] = []
        for det in result.detections or []:
            cat = det.categories[0]
            bbox = det.bounding_box
            items.append(
                Detection(
                    label=(cat.category_name or "object").replace("_", " "),
                    score=float(cat.score or 0),
                    box=(
                        bbox.origin_x / w,
                        bbox.origin_y / h,
                        (bbox.origin_x + bbox.width) / w,
                        (bbox.origin_y + bbox.height) / h,
                    ),
                )
            )
        return items


def _merge_detections(items: list[Detection]) -> list[Detection]:
    kept: list[Detection] = []
    for item in sorted(items, key=lambda one: one.score, reverse=True):
        if any(item.label.lower() == other.label.lower() and _iou(item.box, other.box) > 0.45 for other in kept):
            continue
        kept.append(item)
    return kept[:8]


def _hue_ball_label(hue: float) -> str:
    if hue < 10 or hue >= 170:
        return "red ball"
    if hue < 22:
        return "orange ball"
    if hue < 35:
        return "yellow ball"
    if hue < 90:
        return "green ball"
    if hue < 130:
        return "blue ball"
    return "purple ball"


def detect_color_ball(frame) -> Detection | None:
    """举在镜头中间的纯色球。通用检测器经常把它认成家具或食物。"""
    try:
        import cv2
        import numpy as np
    except Exception:
        return None
    if frame is None or getattr(frame, "size", 0) == 0:
        return None
    height, width = frame.shape[:2]
    if width < 40 or height < 40:
        return None
    hsv = cv2.cvtColor(frame, cv2.COLOR_BGR2HSV)
    mask = cv2.inRange(hsv, (0, 90, 50), (180, 255, 255))
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))
    mask = cv2.morphologyEx(mask, cv2.MORPH_OPEN, kernel)
    mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, kernel)
    contours, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    best: Detection | None = None
    best_score = 0.0
    frame_area = float(width * height)
    for contour in contours:
        area = cv2.contourArea(contour)
        if area < 0.006 * frame_area or area > 0.30 * frame_area:
            continue
        peri = cv2.arcLength(contour, True)
        if peri <= 0:
            continue
        circularity = 4 * 3.1416 * area / (peri * peri)
        if circularity < 0.55:
            continue
        x, y, bw, bh = cv2.boundingRect(contour)
        if bw < 14 or bh < 14 or not 0.65 <= bw / float(bh) <= 1.5:
            continue
        moments = cv2.moments(contour)
        if moments["m00"] <= 0:
            continue
        cx = moments["m10"] / moments["m00"]
        cy = moments["m01"] / moments["m00"]
        if abs(cx - width / 2) > width * 0.34 or abs(cy - height * 0.48) > height * 0.38:
            continue
        roi = hsv[y : y + bh, x : x + bw]
        if roi.size == 0:
            continue
        score = min(0.93, 0.58 + circularity * 0.3)
        if score <= best_score:
            continue
        best_score = score
        best = Detection(
            label=_hue_ball_label(float(np.median(roi[:, :, 0]))),
            score=score,
            box=(x / width, y / height, (x + bw) / width, (y + bh) / height),
        )
    return best


def prefer_held_object(items: list[Detection], held: Detection | None) -> list[Detection]:
    if held is None:
        return items
    kept = [
        item
        for item in items
        if not (item.label.lower() in _HELD_NOISE and item.score < 0.72)
    ]
    kept.append(held)
    kept.sort(key=lambda item: item.score, reverse=True)
    return kept


def person_boxes(items: list[Detection], *, min_score: float = 0.25) -> list[tuple[float, float, float, float]]:
    return [
        item.box
        for item in items
        if item.label.lower() == "person" and item.score >= min_score
    ]


def detect_frame(frame) -> list[Detection]:
    try:
        return MediaPipeObjectDetector().detect_bgr(frame)
    except Exception:
        return []
