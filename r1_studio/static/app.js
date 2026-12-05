const state = {
  tab: "teleop",
  armed: null,
  cameraSource: "",
  switching: false,
  keys: new Set(),
  catalog: { actions: [], compositions: {}, speech: {} },
  stack: [],
  teleopBusy: false,
  teleopAgain: false,
  holdGapMs: 450,
  lastHoldSend: 0,
};

const FEATURE_NAMES = {
  teleop: "键盘遥控",
  gesture: "手势操作",
  vision: "校园识别",
  blocks: "积木流程",
  skilllab: "Skill 项目",
  python: "Python",
  llmskill: "大模型技能",
  stereo: "双目立体视觉",
  agent: "语音问答",
  greet: "近距迎宾",
  imitate: "动作模仿",
  skills: "动作库与技能",
  wrestle: "扳手腕",
  classroom: "学生控制",
};

const ACTIVITY_NAMES = {
  keyboard: "键盘遥控",
  gesture: "手势操作",
  vision: "校园识别",
  blocks: "流程图",
  agent: "语音问答",
  greet: "近距迎宾",
  imitate: "动作模仿",
};

const SKILL_BUILTINS = (window.R1_BLOCKS || []).map((block) => [block.id, block.label, block.unit]);

const motionDraft = { id: "", name: "", frames: [], lastCapture: 0 };
const skillSteps = [];
const PYTHON_SAMPLE = `# 可用指令：robot.stand() move(vx, seconds) turn(degrees) wave(times) raise_hand() salute() nod(times) stop() say("话") wait(seconds)
# sit() 真机不执行。stand() 只把双臂收回准备姿态。循环会先展开成一条条 robot 指令。
# move：vx 为正前进，为负后退。要写 ±0.5，1 秒大约一步。vx=0.2 走 1 秒只会倾一下，迈不出步。
# turn：degrees 为正左转，为负右转。例如 90 是左转 90 度，-90 是右转 90 度。
robot.stand()
for guest in range(2):
    robot.wave(times=1)
    robot.say("你好")
    robot.wait(seconds=0.5)
robot.nod(times=1)
robot.stop()`;

const WRESTLE_HINT =
  "扳手腕要进调试模式。调试结束后必须给 R1 关机再开机、确认走跑，再点「已重新开机」。网页不能替你开机。";

const CAM_NAMES = {
  laptop: "笔记本摄像头",
  r1: "R1 机载摄像头",
};

const SAFETY =
  "已经发给机器人的指令无法从网页撤回。软急停只停后续下发；正在走的步态请立刻按遥控器急停。";

const $ = (id) => document.getElementById(id);

window.R1SkillRun = {
  busy: false,
  hold() {
    if (this.busy) return false;
    this.busy = true;
    this.paint(true);
    return true;
  },
  release() {
    this.busy = false;
    this.paint(false);
  },
  paint(disabled) {
    ["proj-play", "proj-run", "proj-send", "flow-run", "lab-skill-run", "llm-run"].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.disabled = disabled;
    });
  },
};

function syncStageViews() {
  document.querySelectorAll(".stage-view").forEach((img) => {
    const panel = img.closest(".panel");
    const buried = img.closest(".hidden");
    const on = panel && !panel.classList.contains("hidden") && !buried;
    if (on && !img.getAttribute("src")) img.src = "/video.mjpg";
    if (!on) img.removeAttribute("src");
  });
}

async function api(path, body) {
  const res = await fetch(path, {
    method: body === undefined ? "GET" : "POST",
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return res.json();
}

function paintState(data, light = false) {
  if (!data) return;
  $("reply").textContent = data.reply || "";
  $("error").textContent = data.error || "";
  if (!state.switching && data.mode) state.armed = data.mode === "idle" ? null : data.mode;
  $("mode-chip").textContent = state.armed ? FEATURE_NAMES[state.armed] : "未开启";
  $("hw-chip").textContent = data.hardware
    ? (data.robot_ready === false ? "连接中" : "真机")
    : "仿真";
  $("busy-chip").textContent = data.busy ? "忙碌" : "空闲";
  $("camera-label").textContent = data.camera || "";
  if ($("cam-laptop") && $("cam-r1")) {
    $("cam-laptop").classList.toggle("active", data.camera_source === "laptop");
    $("cam-r1").classList.toggle("active", data.camera_source === "r1");
  }
  paintGestureSheet(data);
  $("gesture-label").textContent = data.gesture || "";
  if ($("imitate-label")) $("imitate-label").textContent = data.imitate || "";
  if ($("greet-label")) $("greet-label").textContent = data.greet || "";
  if (data.greet_detail) {
    const g = data.greet_detail;
    if ($("greet-dist")) {
      $("greet-dist").textContent = g.distance_m == null ? "—" : Number(g.distance_m).toFixed(2) + " m";
    }
    if ($("greet-zone")) $("greet-zone").textContent = g.zone || "unknown";
    if ($("greet-source")) $("greet-source").textContent = g.source || "—";
  }
  if ($("wrestle-status")) {
    $("wrestle-status").textContent = data.r1_needs_reboot
      ? "当前：已离开走跑。回来前请给 R1 重新开机，再点「已重新开机」。"
      : "当前：仍可使用教师操作台（走跑）。";
  }
  paintClassroom(data);
  const detail = data.gesture_detail;
  if (detail) {
    $("recog-label").textContent = detail.label || data.gesture || "—";
    $("recog-poses").textContent =
      (detail.strategy === "pose" ? "姿势：" : "手：") + ((detail.poses || []).join(" / ") || "无");
    $("recog-twist").innerHTML =
      `<code>vx ${(detail.vx || 0).toFixed(2)}　vy ${(detail.vy || 0).toFixed(2)}　ω ${(detail.omega || 0).toFixed(2)}</code>`;
    if ($("cam-twist") && state.armed !== "teleop") {
      $("cam-twist").textContent =
        `vx ${(detail.vx || 0).toFixed(2)}　vy ${(detail.vy || 0).toFixed(2)}　ω ${(detail.omega || 0).toFixed(2)}`;
    }
    const skip = detail.skip || "";
    const issued = detail.issued === true;
    const holding = skip.indexOf("节流") >= 0;
    if (data.mode === "gesture" && detail.kind === "drive" && (issued || holding)) {
      $("recog-kind").textContent = issued ? "已下发速度" : "速度保持中";
    } else if (detail.kind === "cheer") {
      $("recog-kind").textContent = "欢呼";
    } else if (detail.kind === "stop") {
      $("recog-kind").textContent = "停";
    } else {
      $("recog-kind").textContent = skip || "未下发（悬停/未开手势不会走）";
    }
    if ($("recog-operator")) {
      const st = detail.operator || "off";
      const text = st === "locked"
        ? (detail.strategy === "pose" ? "操控者：已锁定（全身 Pose）" : "操控者：已锁定")
        : st === "hunting"
          ? (detail.operator_label || "操控者：侧平举锁定")
          : "操控者：笔记本用手部关键点";
      $("recog-operator").textContent = text;
    }
  }
  if (!light) {
    state.cameraSource = data.camera_source || state.cameraSource;
  }
  paintTeleopHud();
  if ($("arm-banner")) {
    $("arm-banner").textContent = state.armed
      ? `使用中：${FEATURE_NAMES[state.armed]}。换选项卡或摄像头会先停止新指令。`
      : "当前没有开启课堂功能。点「开始」才会向 R1 发指令。";
  }
  if (light) return;
  if (data.presets) renderPresets(data.presets);
  if (data.groups) renderGroups(data.groups);
  if (data.motions) renderMotionLibrary(data.motions);
  if (data.vision && data.vision.items) {
    $("vision-items").innerHTML = data.vision.items
      .map((item) => `<li>${item.title}（${item.category}）${Math.round(item.score * 100)}%</li>`)
      .join("");
  }
  const campus = data.campus;
  if (campus && !light) {
    if ($("llm-url") && !$("llm-url").value && campus.url) $("llm-url").value = campus.url;
    if ($("llm-model") && !$("llm-model").value && campus.model) $("llm-model").value = campus.model;
    if ($("library-on")) $("library-on").checked = !!campus.library_on;
    if ($("vision-chat")) {
      $("vision-chat").innerHTML = (campus.turns || [])
        .map((turn) => `<p class="${turn.role}"><strong>${turn.role === "user" ? "问" : "R1"}</strong> ${turn.content}</p>`)
        .join("");
    }
  }
}

function renderPresets(presets) {
  const box = $("presets");
  box.innerHTML = "";
  for (const item of presets) {
    const btn = document.createElement("button");
    btn.textContent = `${item.title}\n${item.hint}`;
    btn.style.whiteSpace = "pre-line";
    btn.onclick = async () => {
      if (state.armed !== "teleop") {
        await confirmChoice({ title: "请先开始键盘遥控", body: "点「开始键盘遥控」后再用预设。", yes: "知道了" });
        return;
      }
      paintState(await api("/api/run", { preset: item.id }));
    };
    box.appendChild(btn);
  }
}

function toolboxItems(catalog, groups) {
  const move = catalog.actions.filter((a) => a.kind === "move");
  const turn = catalog.actions.filter((a) => a.kind === "turn");
  const arm = catalog.actions.filter((a) => a.kind === "arm");
  const items = [
    { type: "say", title: "说话", color: "say", extra: { text: "你好，同学们" } },
    { type: "wait", title: "等待 1 秒", color: "wait", extra: { seconds: 1 } },
    ...move.map((a) => ({ type: "move", title: a.title, color: "move", extra: { name: a.name, repeat: 1 } })),
    ...turn.map((a) => ({ type: "turn", title: a.title, color: "turn", extra: { name: a.name } })),
    ...arm.map((a) => ({ type: "action", title: a.title, color: "arm", extra: { name: a.name } })),
    ...Object.keys(catalog.compositions || {}).map((name) => ({
      type: "group",
      title: "组合：" + name,
      color: "group",
      extra: { name },
    })),
  ];
  for (const name of Object.keys(groups || {})) {
    items.push({ type: "custom", title: "我的：" + name, color: "custom", extra: { name } });
  }
  return items;
}

function renderToolbox(catalog, groups) {
  const box = $("toolbox");
  if (!box) return;
  box.innerHTML = "<strong>方块箱</strong><p class=\"hint\">点彩色方块加入程序；点「看」只预览命令，不会动机器人。</p>";
  for (const item of toolboxItems(catalog, groups)) {
    const row = document.createElement("div");
    row.className = "tool-row";
    const btn = document.createElement("button");
    btn.className = "tool " + item.color;
    btn.textContent = item.title;
    btn.onclick = () => {
      state.stack.push({ type: item.type, title: item.title, ...item.extra });
      renderStack();
    };
    const peek = document.createElement("button");
    peek.className = "peek " + item.color;
    peek.textContent = "看";
    peek.title = "看这个方块会发给 R1 什么命令";
    peek.onclick = async (event) => {
      event.stopPropagation();
      showInspect(await api("/api/program/inspect", {
        name: item.title,
        blocks: [{ type: item.type, ...item.extra }],
      }));
    };
    row.appendChild(btn);
    row.appendChild(peek);
    box.appendChild(row);
  }
}

function renderStack() {
  const stack = $("stack");
  if (!stack) return;
  stack.innerHTML = "";
  state.stack.forEach((block, index) => {
    const li = document.createElement("li");
    li.className = "tool " + (block.type === "action" ? "arm" : block.type);
    const label = document.createElement("span");
    label.textContent = `${index + 1}. ${block.title || block.name}`;
    const actions = document.createElement("span");
    const peek = document.createElement("button");
    peek.className = "peek";
    peek.textContent = "看命令";
    peek.onclick = () => inspectBlocks(index);
    const del = document.createElement("button");
    del.textContent = "×";
    del.onclick = () => {
      state.stack.splice(index, 1);
      renderStack();
    };
    actions.appendChild(peek);
    actions.appendChild(del);
    li.appendChild(label);
    li.appendChild(actions);
    stack.appendChild(li);
  });
}

function programPayload() {
  return {
    schema: "r1-student-program/v1",
    name: $("prog-name").value,
    author: $("prog-author").value,
    blocks: state.stack.map(({ title, ...rest }) => rest),
  };
}

function renderGroups(groups) {
  const box = $("my-groups");
  if (!box) return;
  box.innerHTML = "";
  for (const [name, steps] of Object.entries(groups || {})) {
    const row = document.createElement("p");
    row.textContent = name + " → " + steps.join("，");
    const del = document.createElement("button");
    del.className = "ghost";
    del.textContent = "删除";
    del.onclick = async () => {
      const data = await api("/api/groups/delete", { name });
      await refresh();
      paintState(data);
    };
    row.appendChild(del);
    box.appendChild(row);
  }
}

async function refresh() {
  const data = await api("/api/state");
  paintState(data);
  const catalog = await api("/api/catalog");
  state.catalog = catalog;
  renderToolbox(catalog, data.groups || {});
  return data;
}

function currentKeys() {
  return [...state.keys];
}

function paintTeleopHud() {
  document.querySelectorAll("#teleop-keys kbd").forEach((el) => {
    el.classList.toggle("down", state.keys.has(el.dataset.key));
  });
  if (!$("teleop-status")) return;
  if (state.armed !== "teleop") {
    $("teleop-status").textContent = "未开始：键盘和下面的 QWEASD 都不会发给机器人。先点「开始键盘遥控」。";
    return;
  }
  const held = currentKeys().filter((key) => key !== "shift");
  $("teleop-status").textContent = held.length
    ? "正在发给机器人：" + held.join(" ").toUpperCase() + "。松开或点空格会停。"
    : "已开始：请先点一下 QWEASD 格子（格子会亮），再按键盘。切走浏览器再切回来也是为了重新点进这一页。";
}

const PROBE_PRESETS = {
  forward: { vx: 0.5, vy: 0, omega: 0, duration: 1 },
  back: { vx: -0.5, vy: 0, omega: 0, duration: 1 },
  left: { vx: 0, vy: 0.5, omega: 0, duration: 1 },
  right: { vx: 0, vy: -0.5, omega: 0, duration: 1 },
};

function fillProbe(preset) {
  $("probe-vx").value = String(preset.vx);
  $("probe-vy").value = String(preset.vy);
  $("probe-omega").value = String(preset.omega);
  $("probe-duration").value = String(preset.duration);
}

if ($("probe-send")) {
  document.querySelectorAll("[data-probe]").forEach((button) => {
    button.onclick = () => fillProbe(PROBE_PRESETS[button.dataset.probe]);
  });
  $("probe-send").onclick = async () => {
    const vx = Number($("probe-vx").value);
    const vy = Number($("probe-vy").value);
    const omega = Number($("probe-omega").value);
    const duration = Number($("probe-duration").value);
    if (![vx, vy, omega, duration].every(Number.isFinite)) {
      $("probe-result").textContent = "四个数都要填成数字。";
      return;
    }
    if (!window.R1SkillRun.hold()) {
      $("probe-result").textContent = "上一条还在运行。这次点击已忽略，不会再排队。";
      return;
    }
    try {
      const go = await confirmChoice({
        title: "发送这一次",
        body: `发给机器人 SetVelocity(${vx}, ${vy}, ${omega}, ${duration} 秒)。走完就停。`,
        yes: "发送这一次",
        no: "取消",
      });
      if (!go) return;
      $("probe-result").textContent = "正在发送…";
      const data = await api("/api/loco/probe", { vx, vy, omega, duration });
      $("probe-result").textContent = data.error || data.command || data.reply || "已发送。";
      if (data.ok) paintState(await api("/api/state"));
    } finally {
      window.R1SkillRun.release();
    }
  };
}

async function sendTeleop() {
  if (state.armed !== "teleop") return;
  if (state.teleopBusy) {
    state.teleopAgain = true;
    return;
  }
  state.teleopBusy = true;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 4000);
  try {
    const res = await fetch("/api/teleop", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ keys: currentKeys(), slow: state.keys.has("shift") }),
      signal: ctrl.signal,
    });
    const data = await res.json();
    if (data.vx !== undefined) {
      $("twist").textContent = `${data.vx.toFixed(2)}, ${data.vy.toFixed(2)}, ${data.omega.toFixed(2)}`;
      if ($("cam-twist")) {
        $("cam-twist").textContent =
          `vx ${data.vx.toFixed(2)}　vy ${data.vy.toFixed(2)}　ω ${data.omega.toFixed(2)}`;
      }
    }
    if (data.duration) state.holdGapMs = Math.max(400, Math.round(Number(data.duration) * 900));
    if (data.error) $("error").textContent = data.error;
    else if (data.ok) $("error").textContent = "";
  } catch (_err) {
    $("error").textContent = "这次按键没发出去。请点一下 QWEASD 格子再按，或看终端是否卡在 StopMove。";
  } finally {
    clearTimeout(timer);
    state.teleopBusy = false;
    if (state.teleopAgain) {
      state.teleopAgain = false;
      sendTeleop();
    }
  }
}

async function haltTeleop() {
  state.keys.clear();
  state.teleopAgain = false;
  state.teleopBusy = false;
  paintTeleopHud();
  try {
    const data = await api("/api/teleop", { keys: [] });
    if (data.vx !== undefined) {
      $("twist").textContent = `${data.vx.toFixed(2)}, ${data.vy.toFixed(2)}, ${data.omega.toFixed(2)}`;
      if ($("cam-twist")) {
        $("cam-twist").textContent =
          `vx ${data.vx.toFixed(2)}　vy ${data.vy.toFixed(2)}　ω ${data.omega.toFixed(2)}`;
      }
    }
  } catch (_err) {
    /* 服务端 0.8s 无新指令会停 */
  }
}

function paintGestureSheet(data) {
  const sheet = $("gesture-sheet");
  if (!sheet) return;
  const r1 = (data.camera_source || state.cameraSource) === "r1";
  if ($("gesture-list-laptop")) $("gesture-list-laptop").classList.toggle("hidden", r1);
  if ($("gesture-list-r1")) $("gesture-list-r1").classList.toggle("hidden", !r1);
  if ($("gesture-sheet-title")) {
    $("gesture-sheet-title").textContent = r1 ? "R1 机载摄像头手势" : "笔记本摄像头手势";
  }
  const poses = ((data.gesture_detail || {}).poses || []).slice();
  const kindPose = (data.gesture_detail || {}).kind === "cheer" ? "peace" : "";
  const active = new Set(poses);
  if (poses.filter((p) => p === "palm").length >= 2) active.add("palms");
  if (kindPose) active.add(kindPose);
  const shape = poses[0] || "";
  document.querySelectorAll(".gesture-list li").forEach((item) => {
    const key = item.dataset.pose;
    item.classList.toggle("active", active.has(key) || key === shape);
  });
}

function showInspect(data) {
  if (!data || !data.ok) {
    $("error").textContent = (data && data.error) || "看不出命令";
    return;
  }
  $("inspect-title").textContent = data.scope === "program" ? "整段程序发给 R1 的命令" : "这一块发给 R1 的命令";
  $("inspect-heading").textContent = data.heading || "";
  $("inspect-steps").innerHTML = (data.steps || [])
    .map((step) => `<li><strong>${step.summary}</strong><br /><code>${step.command}</code><br /><small>${step.channel}</small></li>`)
    .join("");
  $("inspect-text").textContent = data.text || "";
  $("inspect-mask").classList.remove("hidden");
}

async function inspectBlocks(index) {
  const payload = programPayload();
  if (index !== undefined) payload.index = index;
  showInspect(await api("/api/program/inspect", payload));
}

function showTab(name) {
  state.tab = name;
  document.querySelectorAll("nav button").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
  ["teleop", "gesture", "vision", "blocks", "agent", "greet", "imitate", "skills", "wrestle", "classroom", "skilllab", "python", "llmskill", "stereo"].forEach((id) => {
    $("panel-" + id).classList.toggle("hidden", id !== name);
  });
  if ($("recog")) $("recog").classList.toggle("hidden", name !== "gesture" && name !== "greet");
  if ($("speed-line")) $("speed-line").classList.toggle("hidden", name === "gesture");
  if ($("campus-api")) $("campus-api").classList.toggle("hidden", name !== "vision");
  document.body.classList.toggle("tab-wide", ["blocks", "skilllab", "python", "llmskill", "stereo"].includes(name));
  syncStageViews();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function confirmChoice({ title, body, yes, no, warn }) {
  return new Promise((resolve) => {
    const line = $("confirm-warn");
    const previous = line.textContent;
    $("confirm-title").textContent = title;
    $("confirm-body").textContent = body;
    if (warn != null) line.textContent = warn;
    $("confirm-yes").textContent = yes || "确定";
    $("confirm-no").textContent = no || "取消";
    $("confirm-no").classList.toggle("hidden", !no);
    $("confirm-mask").classList.remove("hidden");
    const finish = (value) => {
      $("confirm-mask").classList.add("hidden");
      line.textContent = previous;
      $("confirm-yes").onclick = null;
      $("confirm-no").onclick = null;
      resolve(value);
    };
    $("confirm-yes").onclick = () => finish(true);
    $("confirm-no").onclick = () => finish(false);
  });
}

async function stopSending() {
  state.keys.clear();
  state.teleopAgain = false;
  state.teleopBusy = false;
  const previous = state.armed;
  state.armed = null;
  await api("/api/mode", { mode: "idle" });
  await sleep(280);
  return previous;
}

async function noticeStopped(name) {
  await confirmChoice({
    title: "已停止向 R1 发送新指令",
    body: (name ? `「${name}」已结束。` : "") + SAFETY,
    yes: "知道了",
  });
}

async function ensureWalkRunReady() {
  const data = await api("/api/state");
  paintState(data, true);
  if (!data.r1_needs_reboot) return true;
  const go = await confirmChoice({
    title: "请先给 R1 重新开机",
    body: WRESTLE_HINT,
    yes: "已经重新开机，继续",
    no: "还没开机，留在本页",
  });
  if (!go) return false;
  paintState(await api("/api/wrestle/cleared", {}));
  return true;
}

async function startFeature(name) {
  if (state.switching) return;
  if (state.armed === name) {
    showTab(name);
    return;
  }
  state.switching = true;
  try {
    if (name === "wrestle") {
      const go = await confirmChoice({
        title: "离开教师走跑，去扳手腕？",
        body: WRESTLE_HINT + "本页不会替你切调试，也不会在调试里发走跑步态。",
        yes: "停掉教师台并离开走跑",
        no: "取消",
      });
      if (!go) return;
    } else if (!(await ensureWalkRunReady())) {
      return;
    }
    if (state.armed) {
      const from = FEATURE_NAMES[state.armed];
      await stopSending();
      await noticeStopped(from);
    }
    showTab(name);
    state.armed = name;
    if (name === "teleop") {
      state.teleopBusy = false;
      state.keys.clear();
      const pad = $("teleop-keys");
      if (pad) pad.focus();
      const focus = document.activeElement;
      if (focus && (focus.tagName === "INPUT" || focus.tagName === "TEXTAREA")) {
        focus.blur();
        if (pad) pad.focus();
      }
      paintTeleopHud();
    }
    const data = await api("/api/mode", { mode: name });
    if (state.armed === name) paintState(data);
  } finally {
    state.switching = false;
  }
}

async function stopFeature() {
  if (state.switching) return;
  if (!state.armed) {
    await confirmChoice({
      title: "当前没有开启的功能",
      body: "没有正在向 R1 发送的新指令。",
      yes: "知道了",
    });
    return;
  }
  state.switching = true;
  try {
    const from = FEATURE_NAMES[state.armed];
    await stopSending();
    await noticeStopped(from);
  } finally {
    state.switching = false;
  }
}

const STEREO_APP = "宇树 Unitree Explore App 的「设置 → 运维服务 → 服务状态」";

async function confirmStereoSwitch(name) {
  const from = state.tab;
  if (from === name || (from !== "stereo" && name !== "stereo")) return true;
  const entering = name === "stereo";
  return confirmChoice({
    title: entering ? "切换到双目立体视觉" : "离开双目立体视觉",
    body: entering
      ? `请先打开${STEREO_APP}。关掉 video_hub，打开 Stereo patch PC1。两个不要同时开。改好后点确认再切换。`
      : `请先回到${STEREO_APP}。关掉 Stereo patch PC1，重新打开 video_hub。教师台的机载画面要等 video_hub 开回来才有。改好后点确认再切换。`,
    yes: "已经改好，切换",
    no: "取消",
  });
}

async function requestTab(name) {
  if (state.switching) return;
  if (state.tab === name) return;
  state.switching = true;
  try {
    if (!(await confirmStereoSwitch(name))) return;
    if (state.armed && state.armed !== name) {
      const from = FEATURE_NAMES[state.armed];
      await stopSending();
      const go = await confirmChoice({
        title: "已停止向 R1 发送新指令",
        body: `刚才开着「${from}」。${SAFETY}切换到「${FEATURE_NAMES[name]}」后也要再点「开始」才会发指令。`,
        yes: "关闭并切换过去",
        no: "留在当前页（需重新点开始）",
      });
      if (!go) return;
    }
    showTab(name);
  } finally {
    state.switching = false;
  }
}

async function requestCamera(source) {
  if (state.switching) return;
  if ((state.cameraSource || "") === source) return;
  state.switching = true;
  try {
    if (state.armed) {
      const from = FEATURE_NAMES[state.armed];
      await stopSending();
      const go = await confirmChoice({
        title: "已停止向 R1 发送新指令",
        body: `换摄像头前已停掉「${from}」。${SAFETY}换过去后要重新点「开始」。`,
        yes: "关闭功能并切换摄像头",
        no: "不换摄像头（需重新点开始）",
      });
      if (!go) return;
    }
    const payload = source === "r1" ? { source: "r1" } : { source: "laptop", camera: 0 };
    paintState(await api("/api/camera", payload));
    state.cameraSource = source;
  } finally {
    state.switching = false;
  }
}

document.querySelectorAll("nav button").forEach((btn) => {
  btn.onclick = () => requestTab(btn.dataset.tab);
});

$("estop").onclick = async () => {
  state.armed = null;
  state.keys.clear();
  paintState(await api("/api/estop", {}));
};
$("clear-estop").onclick = async () => paintState(await api("/api/estop/clear", {}));
$("send-text").onclick = async () => {
  paintState(await api("/api/text", { text: $("utterance").value }));
};
$("listen").onclick = async () => paintState(await api("/api/listen", {}));
function paintClassroom(data) {
  const room = data && data.classroom;
  if (!room || !$("class-status")) return;
  $("class-pin").textContent = room.open ? room.pin || "—" : "—";
  $("class-holder").textContent = room.holder || "没有";
  const twist = room.twist || {};
  $("class-twist").textContent =
    `vx ${(twist.vx || 0).toFixed(2)}　vy ${(twist.vy || 0).toFixed(2)}　ω ${(twist.omega || 0).toFixed(2)}`;
  if (!room.open) {
    $("class-status").textContent = "未开启。学生现在打不开遥控。";
  } else if (room.needs_clear) {
    $("class-status").textContent = "已开启，但软急停还没解除。请按顶栏「恢复」，学生才能走。";
  } else {
    $("class-status").textContent = room.holder
      ? `已开启。${room.holder} 正在用${ACTIVITY_NAMES[room.activity] || "键盘遥控"}。`
      : "已开启。还没有学生拿控制权。";
  }
  $("class-urls").innerHTML = (room.urls || [])
    .map((item) => `<li><code>${item.url}</code>　${item.note || ""}</li>`)
    .join("") || "<li>还没有教室网地址。开启后会列出这台电脑的局域网地址。</li>";
  const esc = (text) => String(text || "").replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]));
  $("class-students").innerHTML = (room.students || [])
    .map((item) => `<tr><td>${esc(item.name)}</td><td>${item.driving ? "控制中" : "等待"}</td><td>${item.age_s}s</td></tr>`)
    .join("") || "<tr><td colspan='3'>还没有学生加入</td></tr>";
}

$("start-classroom").onclick = () => startFeature("classroom");
$("stop-classroom").onclick = () => stopFeature();
$("kick-student").onclick = async () => paintState(await api("/api/classroom/kick", {}));
$("start-teleop").onclick = () => startFeature("teleop");
$("stop-teleop").onclick = () => stopFeature();
$("start-gesture").onclick = () => startFeature("gesture");
$("stop-gesture").onclick = () => stopFeature();
$("start-vision").onclick = () => startFeature("vision");
$("stop-vision").onclick = () => stopFeature();
if ($("start-blocks")) $("start-blocks").onclick = () => startFeature("blocks");
if ($("stop-blocks")) $("stop-blocks").onclick = () => stopFeature();
$("start-agent").onclick = () => startFeature("agent");
$("stop-agent").onclick = () => stopFeature();
$("start-greet").onclick = () => startFeature("greet");
$("stop-greet").onclick = () => stopFeature();
$("start-imitate").onclick = () => startFeature("imitate");
$("stop-imitate").onclick = () => stopFeature();

function renderMotionLibrary(items) {
  const box = $("motion-library");
  if (!box) return;
  const current = box.value;
  box.innerHTML = (items || []).map((item) => `<option value="${item.id}">${item.name}（${item.frames} 帧）</option>`).join("");
  if (current) box.value = current;
  if (window.R1Flow) window.R1Flow.setMotions(items);
  const action = $("skill-action");
  if (!action || action.dataset.ready === "1" && action.dataset.motions === JSON.stringify(items)) return;
  const selected = action.value;
  const builtin = SKILL_BUILTINS.map(([id, label, unit]) => `<option value="builtin:${id}" data-unit="${unit}">${label}</option>`).join("");
  const custom = (items || []).map((item) => `<option value="custom:${item.id}">我录的：${item.name}</option>`).join("");
  action.innerHTML = builtin + custom;
  action.dataset.ready = "1";
  action.dataset.motions = JSON.stringify(items || []);
  if (selected) action.value = selected;
}

function renderMotionDraft() {
  const list = $("motion-frames");
  if (!list) return;
  list.innerHTML = motionDraft.frames.map((frame, index) => {
    const gap = index ? `<input data-gap="${index}" type="number" min="0.05" max="3600" step="0.05" value="${frame.interval}" /> 秒后到达` : "起始姿势";
    return `<li>#${index + 1} ${gap}
      <button type="button" data-move-up="${index}" class="ghost">上移</button>
      <button type="button" data-move-down="${index}" class="ghost">下移</button>
      <button type="button" data-dup-frame="${index}" class="ghost">复制这一帧</button>
      <button type="button" data-drop-frame="${index}" class="ghost">删除</button></li>`;
  }).join("");
  $("motion-status").textContent = motionDraft.frames.length
    ? `${motionDraft.frames.length} 帧${motionDraft.id ? " · 已关联保存的动作组" : " · 未保存"}`
    : "暂无关键帧。先开「动作模仿」，再回来记帧。";
}

function renderSkillSteps() {
  $("skill-steps").innerHTML = skillSteps.map((step, index) => {
    const text = step.kind === "wait" ? `等待 ${step.seconds} 秒` : `${step.label} ${step.amount}${step.unit || ""}`;
    return `<li>${text} <button type="button" data-drop-skill="${index}" class="ghost">删除</button></li>`;
  }).join("");
}

$("start-skills").onclick = () => startFeature("skills");
$("stop-skills").onclick = () => stopFeature();
if ($("python-source") && !$("python-source").value) $("python-source").value = PYTHON_SAMPLE;

$("capture-frame").onclick = async () => {
  const data = await api("/api/motion/snapshot", {});
  paintState(data);
  if (!data.ok && data.error) return;
  const frame = data.frame;
  const now = Date.now();
  frame.interval = motionDraft.frames.length
    ? Math.min(3600, Math.max(0.05, Math.round((now - motionDraft.lastCapture) / 10) / 100))
    : 0;
  motionDraft.lastCapture = now;
  motionDraft.frames.push(frame);
  renderMotionDraft();
};

$("save-motion").onclick = async () => {
  const data = await api("/api/motion/save", {
    id: motionDraft.id,
    name: $("motion-name").value,
    frames: motionDraft.frames,
  });
  paintState(data);
  if (data.ok) {
    motionDraft.id = data.id;
    renderMotionLibrary(data.motions);
  }
};

$("play-motion").onclick = async () => {
  const id = motionDraft.id || $("motion-library").value;
  if (!id) return;
  paintState(await api("/api/motion/play", { id }));
};

$("download-motion").onclick = async () => {
  const id = motionDraft.id || $("motion-library").value;
  if (!id) return;
  const doc = await api("/api/motion/export", { id });
  const blob = new Blob([JSON.stringify(doc, null, 2)], { type: "application/json" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = `${doc.title || "motion"}.json`;
  link.click();
};

$("upload-motion").onchange = async (event) => {
  const file = event.target.files && event.target.files[0];
  event.target.value = "";
  if (!file) return;
  const payload = JSON.parse(await file.text());
  const data = await api("/api/motion/save", payload);
  if (data.ok) renderMotionLibrary(data.motions);
};

$("open-motion").onclick = async () => {
  const id = $("motion-library").value;
  if (!id) return;
  const group = await api("/api/motion/get", { id });
  if (!group.ok) return;
  motionDraft.id = group.id;
  motionDraft.frames = group.frames;
  $("motion-name").value = group.name;
  renderMotionDraft();
};

$("delete-motion").onclick = async () => {
  const id = $("motion-library").value;
  if (!id) return;
  const data = await api("/api/motion/delete", { id });
  if (data.ok) renderMotionLibrary(data.motions);
};

$("motion-frames").onclick = (event) => {
  const data = event.target && event.target.dataset;
  if (!data) return;
  const swapEnds = () => {
    if (motionDraft.frames[0]) motionDraft.frames[0].interval = 0;
  };
  if (data.dropFrame !== undefined) {
    motionDraft.frames.splice(Number(data.dropFrame), 1);
    swapEnds();
    renderMotionDraft();
    return;
  }
  if (data.moveUp !== undefined) {
    const index = Number(data.moveUp);
    if (index > 0) {
      const [frame] = motionDraft.frames.splice(index, 1);
      motionDraft.frames.splice(index - 1, 0, frame);
      swapEnds();
      renderMotionDraft();
    }
    return;
  }
  if (data.moveDown !== undefined) {
    const index = Number(data.moveDown);
    if (index < motionDraft.frames.length - 1) {
      const [frame] = motionDraft.frames.splice(index, 1);
      motionDraft.frames.splice(index + 1, 0, frame);
      swapEnds();
      renderMotionDraft();
    }
    return;
  }
  if (data.dupFrame !== undefined) {
    const index = Number(data.dupFrame);
    const copy = JSON.parse(JSON.stringify(motionDraft.frames[index]));
    copy.interval = index === motionDraft.frames.length - 1 ? 0.6 : copy.interval || 0.6;
    motionDraft.frames.splice(index + 1, 0, copy);
    swapEnds();
    renderMotionDraft();
  }
};
$("motion-frames").onchange = (event) => {
  const index = event.target && event.target.dataset && event.target.dataset.gap;
  if (index === undefined) return;
  motionDraft.frames[Number(index)].interval = Number(event.target.value);
};

function selectedSkill() {
  const value = $("skill-action").value || "builtin:wave";
  const [source, id] = value.split(":");
  const option = $("skill-action").selectedOptions[0];
  return {
    kind: "action",
    source,
    id,
    amount: (() => {
      const unit = source === "custom" ? "次" : (option && option.dataset.unit) || "次";
      const value = Number($("skill-amount").value || 1);
      if (unit === "度" && value < 15) return 90;
      if (unit === "秒" && value < 0.5) return 1;
      return value;
    })(),
    unit: source === "custom" ? "次" : (option && option.dataset.unit) || "次",
    label: option ? option.textContent : id,
  };
}

$("skill-add").onclick = () => {
  skillSteps.push(selectedSkill());
  renderSkillSteps();
};
$("skill-wait").onclick = () => {
  skillSteps.push({ kind: "wait", seconds: Number($("skill-amount").value || 1) });
  renderSkillSteps();
};
$("skill-steps").onclick = (event) => {
  const index = event.target && event.target.dataset && event.target.dataset.dropSkill;
  if (index === undefined) return;
  skillSteps.splice(Number(index), 1);
  renderSkillSteps();
};
$("skill-run").onclick = async () => {
  if (!skillSteps.length) {
    $("error").textContent = "还没有技能步骤。请先导入技能包。";
    return;
  }
  if (state.armed !== "skills") {
    await startFeature("skills");
    if (state.armed !== "skills") return;
  }
  paintState(await api("/api/skill/run", { workflow: skillSteps }));
};
$("skill-export").onclick = async () => {
  const res = await fetch("/api/skill/export", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title: $("skill-title").value, description: "", workflow: skillSteps }),
  });
  if (!res.ok) {
    const data = await res.json();
    paintState(data);
    return;
  }
  const blob = await res.blob();
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = `${$("skill-title").value || "skill"}.zip`;
  link.click();
};
if ($("upload-skill")) $("upload-skill").onchange = async (event) => {
  const file = event.target.files && event.target.files[0];
  event.target.value = "";
  if (!file) return;
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  const data = await api("/api/skill/import", { zip_base64: btoa(binary) });
  paintState(data);
  if (!data.ok || !data.workflow) return;
  $("skill-title").value = data.title || "";
  skillSteps.splice(0, skillSteps.length, ...data.workflow);
  renderSkillSteps();
  if (data.motions) renderMotionLibrary(data.motions);
};
if ($("python-run")) $("python-run").onclick = async () => {
  paintState(await api("/api/python/run", { source: $("python-source").value }));
};
$("start-wrestle").onclick = () => startFeature("wrestle");
$("clear-wrestle").onclick = async () => {
  const go = await confirmChoice({
    title: "确认 R1 已经重新开机？",
    body: "请确认已经关机再开机，并且机器人站稳走跑。点确定后才能再开键盘、手势、语音或跟臂。",
    yes: "已重新开机",
    no: "还没有",
  });
  if (!go) return;
  state.armed = null;
  paintState(await api("/api/wrestle/cleared", {}));
  await api("/api/mode", { mode: "idle" });
};
$("cam-laptop").onclick = () => requestCamera("laptop");
$("cam-r1").onclick = () => requestCamera("r1");
$("capture-vision").onclick = async () => {
  if (state.armed !== "vision") {
    await confirmChoice({ title: "请先开始校园识别", body: "点「开始校园识别」后再提问。", yes: "知道了" });
    return;
  }
  const question = ($("vision-question") && $("vision-question").value) || "";
  const data = await api("/api/vision", { speak: true, question });
  paintState(await api("/api/state"));
};
if ($("save-campus")) {
  $("save-campus").onclick = async () => {
    paintState(await api("/api/campus", {
      api_key: $("llm-key").value,
      api_url: $("llm-url").value,
      model: $("llm-model").value,
      extra: $("campus-extra").value,
      library_on: $("library-on").checked,
    }));
  };
}
if ($("run-prog")) $("run-prog").onclick = async () => {
  if (state.armed !== "blocks") {
    await confirmChoice({ title: "请先开始图形化", body: "点「开始图形化」后再运行程序。", yes: "知道了" });
    return;
  }
  paintState(await api("/api/program/run", programPayload()));
};
if ($("check-prog")) $("check-prog").onclick = async () => {
  const data = await api("/api/program/validate", programPayload());
  $("error").textContent = data.ok ? "检查通过：" + (data.titles || []).join(" → ") : data.error;
};
if ($("inspect-prog")) $("inspect-prog").onclick = () => inspectBlocks();
if ($("inspect-close")) {
  $("inspect-close").onclick = () => $("inspect-mask").classList.add("hidden");
}
if ($("save-prog")) $("save-prog").onclick = () => {
  const blob = new Blob([JSON.stringify(programPayload(), null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = ($("prog-name").value || "program") + ".r1prog.json";
  a.click();
};
if ($("load-prog")) $("load-prog").onchange = async (event) => {
  const file = event.target.files[0];
  if (!file) return;
  const payload = JSON.parse(await file.text());
  $("prog-name").value = payload.name || "未命名";
  $("prog-author").value = payload.author || "同学";
  state.stack = (payload.blocks || []).map((block) => ({ ...block, title: block.name || block.type }));
  renderStack();
};
if ($("save-group")) $("save-group").onclick = async () => {
  const steps = state.stack
    .filter((block) => block.name && ["action", "move", "turn"].includes(block.type))
    .map((block) => block.name);
  const data = await api("/api/groups", { name: $("group-name").value, steps });
  if (!data.ok) $("error").textContent = data.error || "";
  await refresh();
};

const KEY_MAP = {
  KeyW: "w",
  KeyA: "a",
  KeyS: "s",
  KeyD: "d",
  KeyQ: "q",
  KeyE: "e",
  ArrowUp: "arrowup",
  ArrowDown: "arrowdown",
  ArrowLeft: "arrowleft",
  ArrowRight: "arrowright",
  ShiftLeft: "shift",
  ShiftRight: "shift",
};

document.addEventListener("keydown", (event) => {
  const tag = (event.target && event.target.tagName) || "";
  if (tag === "INPUT" || tag === "TEXTAREA") return;
  if ($("confirm-mask") && !$("confirm-mask").classList.contains("hidden")) return;
  if (state.armed !== "teleop") return;
  if (event.code === "Space") {
    event.preventDefault();
    haltTeleop();
    return;
  }
  const name = KEY_MAP[event.code];
  if (!name) return;
  event.preventDefault();
  if (event.repeat) return;
  state.keys.add(name);
  state.lastHoldSend = Date.now();
  paintTeleopHud();
  sendTeleop();
}, true);
document.addEventListener("keyup", (event) => {
  const name = KEY_MAP[event.code];
  if (!name) return;
  state.keys.delete(name);
  paintTeleopHud();
  if (state.armed === "teleop") sendTeleop();
}, true);
if ($("teleop-keys")) {
  $("teleop-keys").addEventListener("pointerdown", (event) => {
    const key = event.target && event.target.dataset && event.target.dataset.key;
    if (!key) return;
    event.preventDefault();
    if (state.armed !== "teleop") return;
    $("teleop-keys").focus();
    event.target.setPointerCapture(event.pointerId);
    state.keys.add(key);
    state.lastHoldSend = Date.now();
    paintTeleopHud();
    sendTeleop();
  });
  const padUp = (event) => {
    const key = event.target && event.target.dataset && event.target.dataset.key;
    if (!key) return;
    state.keys.delete(key);
    paintTeleopHud();
    if (state.armed === "teleop") sendTeleop();
  };
  $("teleop-keys").addEventListener("pointerup", padUp);
  $("teleop-keys").addEventListener("pointercancel", padUp);
}
document.addEventListener("visibilitychange", () => {
  if (document.hidden && state.armed === "teleop") haltTeleop();
});
setInterval(() => {
  if (!state.keys.size) return;
  const now = Date.now();
  if (now - state.lastHoldSend < (state.holdGapMs || 450)) return;
  state.lastHoldSend = now;
  sendTeleop();
}, 80);
setInterval(refresh, 2000);
setInterval(async () => {
  paintState(await api("/api/state"), true);
}, 250);
refresh();
showTab(state.tab);
