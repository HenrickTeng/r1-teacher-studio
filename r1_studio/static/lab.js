/* 技能封装、Python、大模型技能。动作只用教师台已经测过的白名单，不另加带路动作。 */
if (window.__labBooted) {
  /* 页面里加载了两份时，第二份直接停。 */
} else {
window.__labBooted = true;
const LAB_ACTIONS = [
  ["walk_forward", "前进", "步", "move"],
  ["walk_back", "后退", "步", "move"],
  ["turn_left", "左转", "度", "turn"],
  ["turn_right", "右转", "度", "turn"],
  ["stand", "站立", "秒", "arm"],
  ["wave", "招手", "次", "arm"],
  ["raise_hand", "举手", "次", "arm"],
  ["salute", "抱拳", "次", "arm"],
  ["nod", "点头", "次", "arm"],
  ["shake_head", "摇头", "次", "arm"],
  ["stretch", "伸懒腰", "次", "arm"],
  ["toss", "抛手", "次", "arm"],
];
const LAB_SAMPLE = `# robot.stand()
robot.wave(times=2)
robot.say("你好")
robot.move(vx=0.2, seconds=1)
robot.turn(degrees=90)
robot.nod(times=1)
robot.stop()`;
const SKILL_MD_EXAMPLE = {
  name: "welcome-guest",
  description: "有人走到门口、准备进来时使用。对方只是路过时不要用。",
  tools: ["wave", "nod", "say"],
  body: "# 门口迎宾\n\n## 步骤\n1. 先 wave 招手 2 次。\n2. say 说一句欢迎的话。\n3. nod 点头 1 次。\n\n## 注意\n- 不要坐下或下蹲。\n- 人靠得太近就停。",
};
const SITUATIONS = ["一位家长走到门口", "一个同学只是路过", "有人说：你好"];

const labSteps = [];
let project = null;
let selectedSkill = null;
let pyEditor = null;
let pyReady = false;
let pyFailed = false;
let pyRunToken = 0;

const lab$ = (id) => document.getElementById(id);
async function labApi(path, body) {
  const res = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body || {}),
  });
  const data = await res.json().catch(() => ({}));
  return data;
}

function defaultAmount(id) {
  if (id.startsWith("turn_")) return 90;
  if (id === "stand") return 1;
  return 1;
}

function renderPalette() {
  const box = lab$("skill-palette");
  if (!box) return;
  box.innerHTML = "";
  for (const [id, label, unit, color] of LAB_ACTIONS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "block " + color;
    btn.textContent = label;
    btn.onclick = () => addLabStep({ kind: "action", id, amount: defaultAmount(id), unit, label });
    box.appendChild(btn);
  }
}

function addLabStep(step) {
  labSteps.push(step);
  renderLabSteps();
}

function renderLabSteps() {
  const list = lab$("lab-skill-steps");
  if (!list) return;
  list.innerHTML = "";
  labSteps.forEach((step, index) => {
    const li = document.createElement("li");
    li.className = "block " + (step.kind === "say" ? "say" : step.kind === "wait" ? "wait" : "arm");
    const text = step.kind === "say" ? `说「${step.text}」` : step.kind === "wait" ? `等待 ${step.seconds} 秒` : `${step.label} ${step.amount}${step.unit}`;
    li.innerHTML = `<span>${text}</span>`;
    const del = document.createElement("button");
    del.type = "button";
    del.textContent = "×";
    del.onclick = () => { labSteps.splice(index, 1); renderLabSteps(); };
    li.appendChild(del);
    list.appendChild(li);
  });
}

function workflowPayload() {
  return labSteps.map((step) => {
    if (step.kind === "say") return { kind: "say", text: step.text };
    if (step.kind === "wait") return { kind: "wait", seconds: step.seconds };
    return { kind: "action", source: "builtin", id: step.id, amount: step.amount, unit: step.unit, label: step.label };
  });
}

async function armSkills() {
  await labApi("/api/mode", { mode: "skills" });
}

if (lab$("skill-say-add")) {
  lab$("skill-say-add").onclick = () => {
    const text = (lab$("skill-say-text").value || "").trim();
    if (!text) return;
    addLabStep({ kind: "say", text: text.slice(0, 40) });
  };
  lab$("skill-wait-add").onclick = () => addLabStep({ kind: "wait", seconds: 1 });
  lab$("lab-skill-run").onclick = async () => {
    const err = lab$("lab-skill-error");
    if (!labSteps.length) { err.textContent = "先从左边点一块积木。"; return; }
    err.textContent = "正在发给 R1…";
    await armSkills();
    const data = await labApi("/api/skill/run", { workflow: workflowPayload() });
    err.textContent = data.error || data.reply || "";
  };
  lab$("lab-skill-export").onclick = async () => {
    const res = await fetch("/api/skill/export", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: lab$("lab-skill-title").value || "技能", description: "", workflow: workflowPayload() }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      lab$("lab-skill-error").textContent = data.error || "导出失败";
      return;
    }
    const blob = await res.blob();
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = `${lab$("lab-skill-title").value || "skill"}.zip`;
    link.click();
  };
  lab$("lab-skill-import").onchange = async (event) => {
    const file = event.target.files && event.target.files[0];
    event.target.value = "";
    if (!file) return;
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    const data = await labApi("/api/skill/import", { zip_base64: btoa(binary) });
    lab$("lab-skill-error").textContent = data.error || data.reply || "";
    if (!data.workflow) return;
    lab$("lab-skill-title").value = data.title || "";
    labSteps.splice(0, labSteps.length, ...data.workflow.map((step) => {
      if (step.kind === "action") {
        const known = LAB_ACTIONS.find((item) => item[0] === step.id);
        return { kind: "action", id: step.id, amount: step.amount, unit: step.unit || (known ? known[2] : "次"), label: step.label || (known ? known[1] : step.id) };
      }
      return step;
    }));
    renderLabSteps();
  };
}

function blankProject() {
  return {
    id: "proj_" + Date.now().toString(36),
    name: "科技展接待",
    goal: "先问好，再按访客的话介绍或回答，最后道别。",
    skills: [
      { id: "s1", name: "来访欢迎", purpose: "有人打招呼时问好", triggers: ["你好", "您好"], x: 24, y: 24, workflow: [{ kind: "say", text: "你好，欢迎来到科技展" }, { kind: "action", id: "wave", amount: 1, unit: "次", label: "招手" }] },
      { id: "s2", name: "结束服务", purpose: "访客要走时道别", triggers: ["再见", "拜拜"], x: 260, y: 24, workflow: [{ kind: "say", text: "再见" }, { kind: "action", id: "nod", amount: 1, unit: "次", label: "点头" }] },
    ],
    edges: [{ from: "s1", to: "s2", label: "然后" }],
  };
}

function loadStore() {
  try { return JSON.parse(localStorage.getItem("r1-skill-projects") || "{}"); } catch (_err) { return {}; }
}
function saveStore(store) {
  localStorage.setItem("r1-skill-projects", JSON.stringify(store));
}
function rememberProject() {
  const store = loadStore();
  store[project.id] = project;
  saveStore(store);
  fillProjectList();
}
function fillProjectList() {
  const box = lab$("proj-open");
  if (!box) return;
  const store = loadStore();
  box.innerHTML = Object.values(store).map((item) => `<option value="${item.id}">${item.name}</option>`).join("");
  if (project) box.value = project.id;
}

function renderProject() {
  const canvas = lab$("proj-canvas");
  if (!canvas || !project) return;
  canvas.innerHTML = "";
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("width", "100%");
  svg.setAttribute("height", "100%");
  svg.style.position = "absolute";
  svg.style.inset = "0";
  svg.style.pointerEvents = "none";
  canvas.appendChild(svg);
  const byId = Object.fromEntries(project.skills.map((skill) => [skill.id, skill]));
  for (const edge of project.edges) {
    const a = byId[edge.from];
    const b = byId[edge.to];
    if (!a || !b) continue;
    const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
    line.setAttribute("x1", a.x + 180);
    line.setAttribute("y1", a.y + 36);
    line.setAttribute("x2", b.x);
    line.setAttribute("y2", b.y + 36);
    line.setAttribute("stroke", "#94a3b8");
    line.setAttribute("stroke-width", "2");
    svg.appendChild(line);
  }
  for (const skill of project.skills) {
    const card = document.createElement("div");
    card.className = "card-node" + (selectedSkill === skill.id ? " on" : "");
    card.style.left = skill.x + "px";
    card.style.top = skill.y + "px";
    card.innerHTML = `<strong>${skill.name}</strong><small>${(skill.triggers || []).join(" / ") || "还没写调用时机"}</small>`;
    card.onpointerdown = (event) => {
      selectedSkill = skill.id;
      const startX = event.clientX;
      const startY = event.clientY;
      const ox = skill.x;
      const oy = skill.y;
      card.setPointerCapture(event.pointerId);
      const move = (ev) => {
        skill.x = Math.max(8, ox + ev.clientX - startX);
        skill.y = Math.max(8, oy + ev.clientY - startY);
        card.style.left = skill.x + "px";
        card.style.top = skill.y + "px";
      };
      const up = () => {
        card.removeEventListener("pointermove", move);
        renderProject();
        showMini(skill);
      };
      card.addEventListener("pointermove", move);
      card.addEventListener("pointerup", up, { once: true });
    };
    canvas.appendChild(card);
  }
  lab$("proj-name").value = project.name;
}

function showMini(skill) {
  const list = lab$("proj-mini");
  if (!list || !skill) return;
  list.innerHTML = (skill.workflow || []).map((step) => {
    if (step.kind === "say") return `<li>说「${step.text}」</li>`;
    if (step.kind === "wait") return `<li>等待 ${step.seconds} 秒</li>`;
    return `<li>${step.label || step.id} ${step.amount || 1}${step.unit || ""}</li>`;
  }).join("") || "<li>这个 Skill 还没有积木</li>";
}

function routeLocally(text) {
  const raw = text.trim();
  if (!raw) return null;
  let best = null;
  for (const skill of project.skills) {
    for (const word of skill.triggers || []) {
      if (word && raw.includes(word) && (!best || word.length > best.word.length)) best = { skill, word };
    }
  }
  return best ? best.skill : null;
}

if (lab$("proj-canvas")) {
  project = blankProject();
  const stored = loadStore();
  if (stored[project.id] == null && Object.keys(stored).length) {
    project = Object.values(stored)[0];
  }
  fillProjectList();
  renderProject();
  lab$("proj-new").onclick = () => { project = blankProject(); selectedSkill = null; rememberProject(); renderProject(); };
  lab$("proj-save").onclick = () => { project.name = lab$("proj-name").value || project.name; rememberProject(); lab$("proj-ai-note").textContent = "已保存在这台电脑的浏览器里。"; };
  lab$("proj-open").onchange = () => {
    const found = loadStore()[lab$("proj-open").value];
    if (found) { project = found; renderProject(); }
  };
  lab$("proj-export").onclick = () => {
    project.name = lab$("proj-name").value || project.name;
    const blob = new Blob([JSON.stringify(project, null, 2)], { type: "application/json" });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = `${project.name}.json`;
    link.click();
  };
  lab$("proj-import").onchange = async (event) => {
    const file = event.target.files && event.target.files[0];
    event.target.value = "";
    if (!file) return;
    project = JSON.parse(await file.text());
    rememberProject();
    renderProject();
  };
  lab$("proj-add").onclick = () => {
    const index = project.skills.length;
    project.skills.push({ id: "s" + Date.now().toString(36), name: "新 Skill", purpose: "", triggers: [], x: 24 + (index % 3) * 220, y: 140, workflow: [] });
    if (project.skills.length > 1) {
      const prev = project.skills[project.skills.length - 2];
      const last = project.skills[project.skills.length - 1];
      project.edges.push({ from: prev.id, to: last.id, label: "然后" });
    }
    renderProject();
  };
  lab$("proj-ai-send").onclick = async () => {
    const note = lab$("proj-ai-note");
    const ask = (lab$("proj-ai-text").value || "").trim();
    if (!ask) return;
    note.textContent = "正在问大模型…";
    const allowed = LAB_ACTIONS.map((item) => item[0]).join("、");
    const data = await labApi("/api/llm/ask", {
      system: "你帮老师改一个机器人技能项目。只输出 JSON，不要解释。格式：{\"name\":\"\",\"goal\":\"\",\"skills\":[{\"name\":\"\",\"purpose\":\"\",\"triggers\":[\"\"],\"workflow\":[{\"kind\":\"say\",\"text\":\"\"},{\"kind\":\"action\",\"id\":\"wave\",\"amount\":1}]}]}. 动作 id 只能是：" + allowed + "。不要发明坐下、蹲下或带路。",
      question: ask + "\n当前项目：" + JSON.stringify({ name: project.name, goal: project.goal, skills: project.skills.map((s) => ({ name: s.name, triggers: s.triggers, workflow: s.workflow })) }),
    });
    if (!data.ok) { note.textContent = data.error || "没有生成"; return; }
    const match = String(data.answer).match(/\{[\s\S]*\}/);
    if (!match) { note.textContent = "大模型没有按 JSON 回。原文：\n" + data.answer; return; }
    try {
      const parsed = JSON.parse(match[0]);
      const known = new Set(LAB_ACTIONS.map((item) => item[0]));
      project.name = parsed.name || project.name;
      project.goal = parsed.goal || project.goal;
      project.skills = (parsed.skills || []).slice(0, 8).map((skill, index) => ({
        id: "s" + index + Date.now().toString(36),
        name: String(skill.name || "Skill").slice(0, 20),
        purpose: String(skill.purpose || ""),
        triggers: Array.isArray(skill.triggers) ? skill.triggers.map(String).slice(0, 8) : [],
        x: 24 + (index % 3) * 220,
        y: 24 + Math.floor(index / 3) * 120,
        workflow: (skill.workflow || []).filter((step) => step.kind === "say" || (step.kind === "action" && known.has(step.id))).map((step) => {
          if (step.kind === "say") return { kind: "say", text: String(step.text || "").slice(0, 40) };
          const meta = LAB_ACTIONS.find((item) => item[0] === step.id);
          return { kind: "action", id: step.id, amount: Number(step.amount) || 1, unit: meta[2], label: meta[1] };
        }),
      }));
      project.edges = [];
      for (let i = 1; i < project.skills.length; i += 1) project.edges.push({ from: project.skills[i - 1].id, to: project.skills[i].id, label: "然后" });
      rememberProject();
      renderProject();
      note.textContent = "已按大模型的结果改了项目。请再看一遍积木，确认后才发给机器人。";
    } catch (error) {
      note.textContent = "没能读懂大模型的 JSON。";
    }
  };
  lab$("proj-send").onclick = async () => {
    const text = (lab$("proj-utter").value || "").trim();
    if (!text) return;
    const log = lab$("proj-log");
    log.innerHTML += `<p class="user"><strong>访客</strong> ${text}</p>`;
    let skill = null;
    let how = "关键词";
    const useLlm = lab$("proj-use-llm").checked;
    if (useLlm) {
      const data = await labApi("/api/llm/ask", {
        system: "根据访客的话，从技能列表里选一个 id。只输出 JSON：{\"id\":\"技能id\"} 或 {\"id\":\"\"}。",
        question: JSON.stringify({ say: text, skills: project.skills.map((s) => ({ id: s.id, name: s.name, triggers: s.triggers, purpose: s.purpose })) }),
      });
      if (data.ok) {
        const match = String(data.answer).match(/\{[\s\S]*\}/);
        if (match) {
          try {
            const picked = JSON.parse(match[0]).id;
            skill = project.skills.find((item) => item.id === picked) || null;
            if (skill) how = "大模型";
          } catch (_err) { /* 退回关键词 */ }
        }
      }
    }
    if (!skill) skill = routeLocally(text);
    if (!skill) {
      log.innerHTML += `<p>没有对应的 Skill。${how === "关键词" ? "在卡片的调用时机里写上访客会说的词。" : ""}</p>`;
      return;
    }
    selectedSkill = skill.id;
    renderProject();
    showMini(skill);
    log.innerHTML += `<p><strong>${how}选了「${skill.name}」</strong></p>`;
    lab$("proj-play").onclick = async () => {
      await armSkills();
      const data = await labApi("/api/skill/run", { workflow: skill.workflow });
      log.innerHTML += `<p>${data.error || data.reply || "已发给机器人"}</p>`;
    };
  };
}

function pyValue() {
  if (pyEditor) return pyEditor.getValue();
  return lab$("python-source") ? lab$("python-source").value : "";
}
function setPyValue(text) {
  if (pyEditor) pyEditor.setValue(text);
  if (lab$("python-source")) lab$("python-source").value = text;
}
function logPy(line) {
  const box = lab$("py-log");
  if (box) box.textContent += line + "\n";
}

async function bootPython() {
  const banner = lab$("py-fallback");
  if (!banner) return;
  if (lab$("python-source") && !lab$("python-source").value) lab$("python-source").value = LAB_SAMPLE;
  try {
    const script = document.createElement("script");
    script.src = "https://cdn.jsdelivr.net/npm/monaco-editor@0.52.2/min/vs/loader.js";
    await new Promise((resolve, reject) => {
      script.onload = resolve;
      script.onerror = reject;
      document.head.appendChild(script);
    });
    window.require.config({ paths: { vs: "https://cdn.jsdelivr.net/npm/monaco-editor@0.52.2/min/vs" } });
    await new Promise((resolve) => window.require(["vs/editor/editor.main"], resolve));
    pyEditor = window.monaco.editor.create(lab$("py-editor"), {
      value: lab$("python-source").value || LAB_SAMPLE,
      language: "python",
      minimap: { enabled: false },
      fontSize: 14,
      automaticLayout: true,
    });
    lab$("python-source").classList.add("hidden");
  } catch (_err) {
    lab$("py-editor").appendChild(lab$("python-source"));
  }
  try {
    const pyodide = await import("https://cdn.jsdelivr.net/pyodide/v0.27.0/full/pyodide.mjs");
    window.__pyodideLoader = pyodide.loadPyodide;
    pyReady = true;
  } catch (_err) {
    pyFailed = true;
    banner.classList.remove("hidden");
    banner.textContent = "Python 运行时没有加载成功，现在只认一行一条的 robot 指令，循环和变量用不了。刷新页面可以再试一次。";
  }
}

async function runPythonLab() {
  const token = ++pyRunToken;
  lab$("py-log").textContent = "";
  const code = pyValue();
  if (lab$("python-source")) lab$("python-source").value = code;
  let source = code;
  if (pyReady && window.__pyodideLoader) {
    try {
      if (!window.__py) window.__py = await window.__pyodideLoader();
      await window.__py.runPythonAsync(`
import json
_calls = []
class _Robot:
    def __getattr__(self, name):
        def _call(*_a, **kw):
            _calls.append([name, kw])
        return _call
robot = _Robot()
`);
      await window.__py.runPythonAsync(code);
      const calls = window.__py.runPython("json.dumps(_calls)");
      source = JSON.parse(calls).map(([name, kw]) => {
        const args = Object.entries(kw).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join(", ");
        return `robot.${name}(${args})`;
      }).join("\n");
      logPy("Python 已执行，得到 " + (source ? source.split("\n").length : 0) + " 条指令。");
    } catch (error) {
      logPy(String(error));
      return;
    }
  } else if (pyFailed) {
    logPy("按一行一条的 robot 指令发给机器人。");
  }
  if (token !== pyRunToken) return;
  await armSkills();
  const data = await labApi("/api/python/run", { source });
  logPy(data.error || data.reply || "已发给机器人");
}

if (lab$("py-run")) {
  bootPython();
  lab$("py-run").onclick = () => runPythonLab();
  lab$("py-stop").onclick = async () => {
    pyRunToken += 1;
    await labApi("/api/estop", {});
    logPy("已软急停。正在走的这一步请按遥控器。");
  };
  lab$("py-reset").onclick = () => {
    setPyValue(LAB_SAMPLE);
    lab$("py-log").textContent = "";
  };
}

const llmDoc = { ...SKILL_MD_EXAMPLE, tools: [...SKILL_MD_EXAMPLE.tools] };
function renderLlmTools() {
  const box = lab$("llm-tools");
  if (!box) return;
  box.innerHTML = "";
  for (const [id, label] of [...LAB_ACTIONS, ["say", "说话"], ["wait", "等待"]]) {
    const labelEl = document.createElement("label");
    const input = document.createElement("input");
    input.type = "checkbox";
    input.value = id;
    input.checked = llmDoc.tools.includes(id);
    input.onchange = () => {
      llmDoc.tools = [...box.querySelectorAll("input:checked")].map((item) => item.value);
    };
    labelEl.appendChild(input);
    labelEl.append(" " + label);
    box.appendChild(labelEl);
  }
}
function skillMarkdown() {
  return ["---", `name: ${llmDoc.name}`, `description: ${llmDoc.description}`, `allowed-tools: ${llmDoc.tools.join(", ")}`, "---", "", llmDoc.body.trim(), ""].join("\n");
}
if (lab$("llm-tools")) {
  renderLlmTools();
  lab$("llm-name").value = llmDoc.name;
  lab$("llm-desc").value = llmDoc.description;
  lab$("llm-body").value = llmDoc.body;
  lab$("llm-step-3").onclick = () => lab$("llm-pane-3").classList.remove("hidden");
  const sit = lab$("llm-situations");
  sit.innerHTML = "";
  for (const text of SITUATIONS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "ghost";
    btn.textContent = text;
    btn.onclick = async () => {
      llmDoc.name = lab$("llm-name").value.trim() || llmDoc.name;
      llmDoc.description = lab$("llm-desc").value.trim();
      llmDoc.body = lab$("llm-body").value;
      lab$("llm-raw").textContent = "正在问大模型…";
      const data = await labApi("/api/llm/ask", {
        system: "你控制一台宇树 R1。先看 description 判断该不该用这个技能。不该用只回一行 SKIP: 原因。该用就一行一个 CALL: 工具名(参数=值)。只用允许的工具。",
        question: skillMarkdown() + "\n现在的情况：" + text,
      });
      lab$("llm-raw").textContent = data.ok ? data.answer : (data.error || "没有回应");
    };
    sit.appendChild(btn);
  }
  lab$("llm-download").onclick = () => {
    llmDoc.name = lab$("llm-name").value.trim() || "skill";
    llmDoc.description = lab$("llm-desc").value.trim();
    llmDoc.body = lab$("llm-body").value;
    const blob = new Blob([skillMarkdown()], { type: "text/markdown" });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = "SKILL.md";
    link.click();
  };
  lab$("llm-run").onclick = async () => {
    const answer = lab$("llm-raw").textContent || "";
    const steps = [];
    for (const line of answer.split(/\n/)) {
      const found = line.match(/CALL\s*[:：]\s*([A-Za-z_]+)\s*\((.*)\)/i);
      if (!found) continue;
      const name = found[1].toLowerCase();
      if (!llmDoc.tools.includes(name)) continue;
      if (name === "say") {
        const quoted = found[2].match(/["“](.+?)["”]/);
        if (quoted) steps.push({ kind: "say", text: quoted[1].slice(0, 40) });
        continue;
      }
      if (name === "wait") {
        const n = Number((found[2].match(/[\d.]+/) || [1])[0]);
        steps.push({ kind: "wait", seconds: n || 1 });
        continue;
      }
      const meta = LAB_ACTIONS.find((item) => item[0] === name);
      if (!meta) continue;
      const n = Number((found[2].match(/[\d.]+/) || [1])[0]);
      steps.push({ kind: "action", source: "builtin", id: name, amount: n || 1, unit: meta[2], label: meta[1] });
    }
    if (!steps.length) { lab$("llm-raw").textContent += "\n没有可执行的 CALL。"; return; }
    await armSkills();
    const data = await labApi("/api/skill/run", { workflow: steps });
    lab$("llm-raw").textContent += "\n" + (data.error || data.reply || "已发给机器人");
  };
}

if (lab$("stereo-port")) {
  const saved = localStorage.getItem("r1-stereo-port") || "8766";
  lab$("stereo-port").value = saved;
  const apply = () => {
    const port = String(lab$("stereo-port").value || "8766").replace(/\D/g, "") || "8766";
    localStorage.setItem("r1-stereo-port", port);
    lab$("stereo-frame").src = `http://127.0.0.1:${port}/`;
  };
  lab$("stereo-open").onclick = apply;
  apply();
}

try {
  renderPalette();
  renderLabSteps();
  window.__labReady = true;
} catch (err) {
  window.__labReady = false;
  console.error(err);
}
}
