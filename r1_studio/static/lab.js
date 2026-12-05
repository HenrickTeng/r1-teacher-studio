/* 技能封装、Python、大模型技能。动作只用教师台已经测过的白名单，不另加带路动作。 */
if (window.__labBooted) {
  /* 页面里加载了两份时，第二份直接停。 */
} else {
window.__labBooted = true;
const LAB_ACTIONS = (window.R1_BLOCKS || []).map((block) => [block.id, block.label, block.unit, block.color]);
const LAB_SAMPLE = `# 可用指令：robot.stand() move(vx, seconds) turn(degrees) wave(times) raise_hand() salute() nod(times) stop() say("话") wait(seconds)
# sit() 真机不执行。stand() 只把双臂收回准备姿态。循环会先展开成一条条 robot 指令。
# move：vx 为正前进，为负后退。要写 ±0.5，1 秒大约一步。vx=0.2 走 1 秒只会倾一下，迈不出步。
# turn：degrees 为正左转，为负右转。例如 90 是左转 90 度，-90 是右转 90 度。
robot.stand()
for guest in range(2):
    robot.wave(times=1)
    robot.say("你好")
    robot.wait(seconds=0.5)
robot.move(vx=0.5, seconds=1)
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
let labInsert = null;
let project = null;
let selectedSkill = null;
let projectLive = false;
let editingProject = false;
let flowBackup = null;
let sheetKey = "";
let lastPick = { id: "", at: 0 };
let pyEditor = null;
let pyReady = false;
let pyFailed = false;
let pyRunToken = 0;

const lab$ = (id) => document.getElementById(id);
async function fillLibrary(box) {
  if (!box) return;
  const res = await fetch("/api/skill/library");
  const data = await res.json().catch(() => ({}));
  const current = box.value;
  box.innerHTML = "";
  const fresh = document.createElement("option");
  fresh.value = "__new__";
  fresh.textContent = "新建";
  box.appendChild(fresh);
  const titles = (data.skills || []).map((item) => item.name);
  (data.skills || []).forEach((item) => {
    const option = document.createElement("option");
    option.value = item.id;
    const repeated = titles.filter((name) => name === item.name).length > 1;
    option.textContent = repeated ? `${item.name}（${item.id}）` : item.name;
    box.appendChild(option);
  });
  if ([...box.options].some((option) => option.value === current)) box.value = current;
  else box.value = "__new__";
}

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
  const block = (window.R1_BLOCKS || []).find((item) => item.id === id);
  if (block) return block.amount;
  return 1;
}

function renderPalette() {
  const box = lab$("skill-palette");
  if (!box) return;
  box.innerHTML = "<p class=\"palette-title\">动作积木</p>";
  for (const [id, label, unit, color] of LAB_ACTIONS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "block " + color;
    btn.textContent = label;
    btn.onclick = () => addLabStep({ kind: "action", id, amount: defaultAmount(id), unit, label });
    box.appendChild(btn);
  }
}

function labTarget() {
  if (!labInsert) return labSteps;
  const step = labSteps[labInsert.index];
  if (!step) return labSteps;
  if (labInsert.branch === "then") return step.then;
  if (labInsert.branch === "else") return step.else;
  return step.children || labSteps;
}

function addLabStep(step) {
  labTarget().push(step);
  renderLabSteps();
}

function renderLabSteps() {
  const list = lab$("lab-skill-steps");
  if (!list) return;
  list.innerHTML = "";
  const paint = (host, items, nested) => {
    items.forEach((step, index) => {
      const li = document.createElement("li");
      li.className = "flow-card";
      const text = step.kind === "say" ? `说「${step.text}」` : step.kind === "wait" ? `等待 ${step.seconds} 秒` : step.kind === "for" ? `循环 ${step.times} 次` : step.kind === "if" ? `判断 · 试跑走${step.simBranch === "else" ? "否则" : "成立"}` : `${step.label} ${step.amount}${step.unit}`;
      li.textContent = text + " ";
      if (!nested) {
        const del = document.createElement("button");
        del.type = "button";
        del.className = "ghost";
        del.textContent = "删除";
        del.onclick = () => { items.splice(index, 1); if (labInsert && labInsert.index === index) labInsert = null; renderLabSteps(); };
        li.appendChild(del);
        if (step.kind === "for" || step.kind === "if") {
          const focus = document.createElement("button");
          focus.type = "button";
          focus.className = "ghost";
          focus.textContent = "往里面加";
          focus.onclick = () => { labInsert = { index, branch: step.kind === "if" ? "then" : "children" }; renderLabSteps(); };
          li.appendChild(focus);
          if (step.kind === "if") {
            const flip = document.createElement("button");
            flip.type = "button";
            flip.className = "ghost";
            flip.textContent = "换试跑分支";
            flip.onclick = () => { step.simBranch = step.simBranch === "else" ? "then" : "else"; renderLabSteps(); };
            li.appendChild(flip);
          }
        }
      }
      host.appendChild(li);
      if (step.kind === "for") {
        const ol = document.createElement("ol");
        ol.className = "flow-tree";
        paint(ol, step.children, true);
        li.appendChild(ol);
      }
      if (step.kind === "if") {
        ["then", "else"].forEach((branch) => {
          const ol = document.createElement("ol");
          ol.className = "flow-tree";
          paint(ol, step[branch], true);
          li.appendChild(ol);
        });
      }
    });
  };
  paint(list, labSteps, false);
  const err = lab$("lab-skill-error");
  if (err && !err.textContent) err.textContent = labInsert ? "新积木会加进选中的循环或判断。" : "";
}

function workflowPayload(source = labSteps) {
  return source.map((step) => {
    if (step.kind === "say") return { kind: "say", text: step.text };
    if (step.kind === "wait") return { kind: "wait", seconds: step.seconds };
    if (step.kind === "for") return { kind: "for", times: step.times, var: step.var || "i", children: workflowPayload(step.children || []) };
    if (step.kind === "if") return { kind: "if", simBranch: step.simBranch || "then", then: workflowPayload(step.then || []), else: workflowPayload(step.else || []) };
    return { kind: "action", source: step.source || "builtin", id: step.id, amount: step.amount, unit: step.unit, label: step.label };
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
  if (lab$("skill-for-add")) lab$("skill-for-add").onclick = () => addLabStep({ kind: "for", times: 2, var: "i", children: [] });
  if (lab$("skill-if-add")) lab$("skill-if-add").onclick = () => addLabStep({ kind: "if", simBranch: "then", then: [], else: [] });
  lab$("lab-skill-run").onclick = async () => {
    const err = lab$("lab-skill-error");
    if (!labSteps.length) { err.textContent = "先从左边点一块积木。"; return; }
    if (!window.R1SkillRun.hold()) {
      err.textContent = "上一条还在运行。这次点击已忽略，不会再排队。";
      return;
    }
    try {
      err.textContent = "正在运行这个 Skill…";
      await armSkills();
      const data = await labApi("/api/skill/run", { workflow: workflowPayload() });
      err.textContent = data.error || data.reply || "这个 Skill 已运行完。";
    } finally {
      window.R1SkillRun.release();
    }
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
  if (!project.skills.some((skill) => skill.id === selectedSkill)) {
    selectedSkill = project.skills[0] ? project.skills[0].id : null;
  }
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
    line.setAttribute("stroke", "#10b981");
    line.setAttribute("stroke-width", "2");
    svg.appendChild(line);
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "edge-chip";
    chip.textContent = edge.label ? edge.label : "×";
    chip.title = "点掉这条线，可以重新连";
    chip.style.left = ((a.x + 180 + b.x) / 2) + "px";
    chip.style.top = ((a.y + 36 + b.y + 36) / 2) + "px";
    chip.onclick = () => {
      project.edges = project.edges.filter((item) => !(item.from === edge.from && item.to === edge.to));
      rememberProject();
      renderProject();
    };
    canvas.appendChild(chip);
  }
  for (const skill of project.skills) {
    const card = document.createElement("div");
    card.className = "card-node" + (selectedSkill === skill.id ? " on" : "");
    card.dataset.skillId = skill.id;
    card.style.left = skill.x + "px";
    card.style.top = skill.y + "px";
    card.innerHTML = `<strong></strong><small></small><button type="button" class="card-edit">编辑</button><button type="button" class="link-handle" title="拖到另一张 Skill 上">●</button>`;
    card.querySelector("strong").textContent = skill.name;
    card.querySelector("small").textContent = (skill.triggers || []).join(" / ") || "还没写调用时机";
    card.querySelector(".card-edit").onpointerdown = (event) => event.stopPropagation();
    card.querySelector(".card-edit").onclick = (event) => {
      event.stopPropagation();
      openSkillEditor(skill.id);
    };
    const handle = card.querySelector(".link-handle");
    handle.onpointerdown = (event) => {
      event.stopPropagation();
      event.preventDefault();
      handle.setPointerCapture(event.pointerId);
      const up = (ev) => {
        const hit = document.elementFromPoint(ev.clientX, ev.clientY);
        const target = hit && hit.closest("[data-skill-id]");
        const to = target && target.dataset.skillId;
        if (to && to !== skill.id && !project.edges.some((item) => item.from === skill.id && item.to === to)) {
          project.edges.push({ from: skill.id, to: to, label: "" });
          rememberProject();
        }
        renderProject();
      };
      handle.addEventListener("pointerup", up, { once: true });
    };
    card.onpointerdown = (event) => {
      if (event.target.closest(".card-edit, .link-handle")) return;
      selectedSkill = skill.id;
      const startX = event.clientX;
      const startY = event.clientY;
      let px = startX;
      let py = startY;
      const ox = skill.x;
      const oy = skill.y;
      card.setPointerCapture(event.pointerId);
      const move = (ev) => {
        px = ev.clientX;
        py = ev.clientY;
        skill.x = Math.max(8, ox + px - startX);
        skill.y = Math.max(8, oy + py - startY);
        card.style.left = skill.x + "px";
        card.style.top = skill.y + "px";
      };
      const up = () => {
        card.removeEventListener("pointermove", move);
        const moved = Math.hypot(px - startX, py - startY) > 6;
        if (moved) {
          rememberProject();
          renderProject();
          return;
        }
        const now = Date.now();
        const again = lastPick.id === skill.id && now - lastPick.at < 450;
        lastPick = { id: skill.id, at: now };
        selectedSkill = skill.id;
        if (again) {
          openSkillEditor(skill.id);
          return;
        }
        renderProject();
        showMini(skill);
      };
      card.addEventListener("pointermove", move);
      card.addEventListener("pointerup", up, { once: true });
    };
    canvas.appendChild(card);
  }
  lab$("proj-name").value = project.name;
  let reachX = 720;
  let reachY = 360;
  for (const skill of project.skills) {
    reachX = Math.max(reachX, (skill.x || 0) + 240);
    reachY = Math.max(reachY, (skill.y || 0) + 140);
  }
  canvas.style.width = reachX + "px";
  canvas.style.minHeight = reachY + "px";
  renderSkillList();
  renderSheet();
  const current = project.skills.find((skill) => skill.id === selectedSkill);
  if (current) showMini(current);
}

function miniLine(step) {
  const text = (value) => String(value || "").replace(/[&<>]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[ch]));
  if (step.kind === "say") return "说「" + text(step.text) + "」";
  if (step.kind === "wait") return "等待 " + text(step.seconds) + " 秒";
  if (step.kind === "for") return "循环 " + text(step.times) + " 次<ul>" + (step.children || []).map((item) => "<li>" + miniLine(item) + "</li>").join("") + "</ul>";
  if (step.kind === "if") return "判断<ul><li>成立：" + (step.then || []).map(miniLine).join("，") + "</li><li>否则：" + (step.else || []).map(miniLine).join("，") + "</li></ul>";
  return text(step.label || step.id) + " " + text(step.amount || 1) + text(step.unit || "");
}
function showMini(skill) {
  const list = lab$("proj-mini");
  if (!list || !skill) return;
  const rows = (skill.workflow || []).map((step) => "<li>" + miniLine(step) + "</li>").join("");
  list.innerHTML = rows || "<li>这个 Skill 还没有积木</li>";
}

function parseTriggers(raw) {
  return String(raw || "").split(/[、,，;；\s]+/).map((part) => part.trim()).filter(Boolean).slice(0, 12);
}

function renderSkillList() {
  const host = lab$("proj-skill-list");
  if (!host || !project) return;
  host.innerHTML = "";
  const title = document.createElement("div");
  title.className = "hint";
  title.textContent = "Skill " + project.skills.length + " · 点一下选中，双击进入";
  host.appendChild(title);
  for (const skill of project.skills) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "proj-item" + (selectedSkill === skill.id ? " on" : "");
    button.textContent = skill.name + " · " + (skill.workflow || []).length + " 块";
    button.onclick = () => {
      const now = Date.now();
      const again = lastPick.id === skill.id && now - lastPick.at < 450;
      lastPick = { id: skill.id, at: now };
      selectedSkill = skill.id;
      if (again) {
        openSkillEditor(skill.id);
        return;
      }
      renderProject();
      showMini(skill);
    };
    host.appendChild(button);
  }
}

function renderSheet() {
  const host = lab$("proj-sheet");
  if (!host || !project) return;
  const skill = project.skills.find((item) => item.id === selectedSkill);
  if (!skill) {
    host.innerHTML = "";
    sheetKey = "";
    return;
  }
  if (sheetKey === skill.id) return;
  sheetKey = skill.id;
  host.innerHTML = "";
  const box = document.createElement("details");
  box.className = "proj-sheet";
  box.open = true;
  const summary = document.createElement("summary");
  const titleOf = () => "什么时候用这张 Skill" + (skill.name ? " · " + skill.name : "");
  summary.textContent = titleOf();
  const hint = (text) => {
    const line = document.createElement("p");
    line.className = "hint sheet-hint";
    line.textContent = text;
    return line;
  };
  const nameLabel = document.createElement("label");
  nameLabel.className = "sheet-field";
  nameLabel.append(document.createTextNode("名字"));
  const name = document.createElement("input");
  name.value = skill.name || "";
  name.maxLength = 30;
  name.placeholder = "如：来访欢迎";
  name.oninput = () => {
    skill.name = name.value.slice(0, 30);
    summary.textContent = titleOf();
    const card = document.querySelector(`[data-skill-id="${skill.id}"] strong`);
    if (card) card.textContent = skill.name;
    rememberProject();
  };
  nameLabel.append(name);
  const grid = document.createElement("div");
  grid.className = "sheet-grid";
  const triggerLabel = document.createElement("label");
  triggerLabel.className = "sheet-field";
  triggerLabel.append(document.createTextNode("访客说到这些词，就用它"));
  const triggers = document.createElement("input");
  triggers.value = (skill.triggers || []).join("、");
  triggers.placeholder = "如：你好、介绍，用顿号隔开";
  triggers.oninput = () => {
    skill.triggers = parseTriggers(triggers.value);
    const small = document.querySelector(`[data-skill-id="${skill.id}"] small`);
    if (small) small.textContent = skill.triggers.join(" / ") || "还没写调用时机";
    rememberProject();
  };
  triggerLabel.append(triggers, hint("词和词之间用顿号隔开。对话测试关掉大模型时，就按这些词选这张 Skill。"));
  grid.append(nameLabel, triggerLabel);
  const actions = document.createElement("div");
  actions.className = "sheet-actions";
  const edit = document.createElement("button");
  edit.type = "button";
  edit.textContent = "改里面的积木";
  edit.onclick = () => openSkillEditor(skill.id);
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "ghost";
  remove.textContent = "从项目里删掉";
  remove.onclick = () => removeSkill(skill.id);
  actions.append(edit, remove);
  const aiOption = document.createElement("div");
  aiOption.className = "sheet-option";
  const ai = document.createElement("label");
  ai.className = "check";
  const aiBox = document.createElement("input");
  aiBox.type = "checkbox";
  aiBox.checked = !!skill.aiReply;
  ai.append(aiBox, document.createTextNode(" 访客提问时，先按资料回答"));
  const materials = document.createElement("textarea");
  materials.rows = 3;
  materials.placeholder = "把展品介绍等资料贴在这里。勾上上面那一项后才会用到。";
  materials.value = skill.materials || "";
  materials.oninput = () => { skill.materials = materials.value.slice(0, 2000); rememberProject(); };
  const endOption = document.createElement("div");
  endOption.className = "sheet-option";
  const end = document.createElement("label");
  end.className = "check";
  const endBox = document.createElement("input");
  endBox.type = "checkbox";
  endBox.checked = skill.role === "end";
  end.append(endBox, document.createTextNode(" 这张是道别，做完这次接待就结束"));
  const syncExtra = () => {
    skill.aiReply = aiBox.checked;
    skill.role = endBox.checked ? "end" : "normal";
    materials.classList.toggle("hidden", !aiBox.checked);
    rememberProject();
  };
  aiBox.onchange = syncExtra;
  endBox.onchange = syncExtra;
  materials.classList.toggle("hidden", !skill.aiReply);
  aiOption.append(ai, hint("勾上后可以贴资料。本机点运行时，机器人仍只做积木里的动作，不会照资料开口回答。"), materials);
  endOption.append(end, hint("勾上后会记成道别。本机按箭头运行项目时，做完它还会继续后面的 Skill。"));
  box.append(summary, grid, actions, aiOption, endOption);
  host.appendChild(box);
}

function openSkillEditor(id) {
  const skill = project.skills.find((item) => item.id === id);
  if (!skill || !window.R1Flow || !window.R1Blocks) return;
  selectedSkill = id;
  if (!editingProject) {
    flowBackup = window.R1Flow.capture();
    editingProject = true;
  }
  window.R1Flow.load({ title: skill.name, workflow: skill.workflow || [] });
  window.R1Flow.setProjectEdit(skill.name);
  window.R1Blocks.show("flow");
}

function closeSkillEditor() {
  if (!editingProject) return;
  const skill = project.skills.find((item) => item.id === selectedSkill);
  if (skill && window.R1Flow) {
    const snap = window.R1Flow.capture();
    skill.name = (snap.title || skill.name).slice(0, 30);
    skill.workflow = snap.workflow;
    rememberProject();
  }
  editingProject = false;
  sheetKey = "";
  if (window.R1Flow) {
    window.R1Flow.setProjectEdit("");
    if (flowBackup) window.R1Flow.load({ title: flowBackup.title, workflow: flowBackup.workflow, trigger: flowBackup.trigger });
  }
  flowBackup = null;
  if (window.R1Blocks) window.R1Blocks.show("project");
  renderProject();
  const current = project.skills.find((item) => item.id === selectedSkill);
  if (current) showMini(current);
}

async function removeSkill(id) {
  const skill = project.skills.find((item) => item.id === id);
  if (!skill) return;
  const go = await confirmChoice({
    title: "删除这个 Skill",
    body: `删除「${skill.name}」，连到它的箭头一并去掉。`,
    yes: "删除",
    no: "取消",
  });
  if (!go) return;
  project.skills = project.skills.filter((item) => item.id !== id);
  project.edges = (project.edges || []).filter((edge) => edge.from !== id && edge.to !== id);
  if (selectedSkill === id) selectedSkill = project.skills[0] ? project.skills[0].id : null;
  sheetKey = "";
  rememberProject();
  renderProject();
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
  if (lab$("proj-goal")) {
    lab$("proj-goal").value = project.goal || "";
    lab$("proj-goal").oninput = () => { project.goal = lab$("proj-goal").value; rememberProject(); };
  }
  if (lab$("proj-rules")) {
    lab$("proj-rules").value = project.rules || "";
    lab$("proj-rules").oninput = () => { project.rules = lab$("proj-rules").value; rememberProject(); };
  }
  lab$("proj-new").onclick = () => { project = blankProject(); selectedSkill = null; projectLive = false; rememberProject(); renderProject(); };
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
  lab$("proj-import").onchange = (event) => {
    const file = event.target.files && event.target.files[0];
    event.target.value = "";
    if (file && window.R1Preview) window.R1Preview.open(file, "project");
  };
  fillLibrary(lab$("proj-library"));
  lab$("proj-add").onclick = async () => {
    const choice = lab$("proj-library").value || "__new__";
    const index = project.skills.length;
    const spot = { x: 24 + (index % 3) * 220, y: 140 };
    let skill;
    if (choice === "__new__") {
      skill = { id: "s" + Date.now().toString(36), name: "新 Skill", purpose: "", triggers: [], ...spot, workflow: [] };
    } else {
      const data = await labApi("/api/skill/library/load", { name: choice });
      if (!data.workflow) { lab$("proj-status").textContent = data.error || "打不开。"; return; }
      const triggers = data.trigger && data.trigger.kind === "voice" && data.trigger.wake ? [data.trigger.wake] : [];
      skill = {
        id: "s" + Date.now().toString(36),
        name: data.title || choice,
        purpose: data.description || "",
        triggers,
        ...spot,
        workflow: data.workflow,
      };
    }
    project.skills.push(skill);
    if (project.skills.length > 1) {
      const prev = project.skills[project.skills.length - 2];
      project.edges.push({ from: prev.id, to: skill.id, label: "然后" });
    }
    selectedSkill = skill.id;
    rememberProject();
    renderProject();
    lab$("proj-status").textContent = choice === "__new__"
      ? "已加一张空 Skill。双击可以编辑积木。"
      : `已把「${skill.name}」加进这个项目。点「运行这个 Skill」就做这一张。`;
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
      note.textContent = "已按大模型的结果改了项目。请再看一遍积木，再点「运行这个 Skill」或「运行项目」。";
    } catch (error) {
      note.textContent = "没能读懂大模型的 JSON。";
    }
  };
function projectRunOrder() {
  const skills = project.skills || [];
  const byId = Object.fromEntries(skills.map((skill) => [skill.id, skill]));
  const incoming = Object.fromEntries(skills.map((skill) => [skill.id, 0]));
  const next = Object.fromEntries(skills.map((skill) => [skill.id, []]));
  for (const edge of project.edges || []) {
    if (!byId[edge.from] || !byId[edge.to] || edge.from === edge.to) continue;
    next[edge.from].push(edge.to);
    incoming[edge.to] += 1;
  }
  const queue = skills.filter((skill) => incoming[skill.id] === 0).map((skill) => skill.id);
  if (!queue.length && skills.length) queue.push(skills[0].id);
  const seen = new Set();
  const order = [];
  while (queue.length) {
    const id = queue.shift();
    if (!byId[id] || seen.has(id)) continue;
    seen.add(id);
    order.push(byId[id]);
    for (const to of next[id] || []) {
      incoming[to] -= 1;
      if (incoming[to] <= 0) queue.push(to);
    }
  }
  for (const skill of skills) {
    if (!seen.has(skill.id)) order.push(skill);
  }
  return order;
}

function skillBusyNote(log) {
  const line = "上一条还在运行。这次点击已忽略，不会再排队。";
  if (log) log.innerHTML += `<p>${line}</p>`;
  const status = lab$("proj-status");
  if (status) status.textContent = line;
}

async function runSkillNow(skill, log, lead) {
  if (log) log.innerHTML += `<p>${lead}</p>`;
  const status = lab$("proj-status");
  if (status) status.textContent = lead;
  await armSkills();
  const data = await labApi("/api/skill/run", { workflow: skill.workflow });
  const done = `「${skill.name}」${data.error || data.reply || "已运行完。"}`;
  if (log) log.innerHTML += `<p>${done}</p>`;
  if (status) status.textContent = done;
  return data;
}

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
    if (!projectLive) return;
    if (!window.R1SkillRun.hold()) {
      skillBusyNote(log);
      return;
    }
    try {
      await runSkillNow(skill, log, `运行项目：正在运行这个 Skill「${skill.name}」。`);
    } finally {
      window.R1SkillRun.release();
    }
  };
  lab$("proj-play").onclick = async () => {
    const skill = project.skills.find((item) => item.id === selectedSkill);
    const log = lab$("proj-log");
    if (!skill) {
      if (log) log.innerHTML += "<p>先点一张 Skill 卡片，再运行这个 Skill。</p>";
      return;
    }
    if (!window.R1SkillRun.hold()) {
      skillBusyNote(log);
      return;
    }
    try {
      const go = await confirmChoice({
        title: "运行这个 Skill",
        body: `运行这个 Skill「${skill.name}」。`,
        yes: "运行这个 Skill",
        no: "取消",
      });
      if (!go) return;
      await runSkillNow(skill, log, `正在运行这个 Skill「${skill.name}」。`);
    } finally {
      window.R1SkillRun.release();
    }
  };
  lab$("proj-run").onclick = async () => {
    const log = lab$("proj-log");
    const order = projectRunOrder();
    const name = (lab$("proj-name").value || project.name || "这个项目").trim();
    if (!order.length) {
      if (log) log.innerHTML += "<p>这个项目还没有 Skill。</p>";
      return;
    }
    if (!window.R1SkillRun.hold()) {
      skillBusyNote(log);
      return;
    }
    try {
      const chain = order.map((skill) => skill.name).join(" → ");
      const go = await confirmChoice({
        title: "运行项目",
        body: `运行项目「${name}」。按箭头依次运行：${chain}。`,
        yes: "运行项目",
        no: "取消",
      });
      if (!go) return;
      projectLive = true;
      const status = lab$("proj-status");
      if (status) status.textContent = `运行项目「${name}」：${chain}`;
      for (let index = 0; index < order.length; index += 1) {
        const skill = order[index];
        selectedSkill = skill.id;
        renderProject();
        showMini(skill);
        if (!skill.workflow || !skill.workflow.length) {
          if (log) log.innerHTML += `<p>「${skill.name}」没有积木，跳过。</p>`;
          continue;
        }
        const data = await runSkillNow(skill, log, `运行项目「${name}」（${index + 1}/${order.length}）：「${skill.name}」。`);
        if (data.error) {
          if (status) status.textContent = `停在「${skill.name}」：${data.error}`;
          return;
        }
      }
      if (status) status.textContent = `运行项目「${name}」已走完：${chain}`;
      if (log) log.innerHTML += `<p>运行项目「${name}」已走完。</p>`;
    } finally {
      window.R1SkillRun.release();
    }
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
        def _call(*args, **kw):
            _calls.append([name, list(args), kw])
        return _call
robot = _Robot()
`);
      await window.__py.runPythonAsync(code);
      const calls = window.__py.runPython("json.dumps(_calls)");
      source = JSON.parse(calls).map(([name, args, kw]) => {
        const parts = [
          ...(args || []).map((value) => JSON.stringify(value)),
          ...Object.entries(kw || {}).map(([key, value]) => `${key}=${JSON.stringify(value)}`),
        ];
        return `robot.${name}(${parts.join(", ")})`;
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
function renderLlmHints() {
  const box = lab$("llm-hints");
  if (!box) return;
  const body = llmDoc.body || "";
  const hints = [
    [/^[a-z][a-z0-9-]{1,30}$/.test(llmDoc.name), "name 用英文小写和短横线，例如 welcome-guest"],
    [llmDoc.description.trim().length >= 10, "description 写清什么时候用这个技能"],
    [llmDoc.tools.length > 0, "至少选一个工具"],
    [/(\d+\.|步骤|先|然后|再)/.test(body), "正文写出步骤：先做什么、再做什么"],
    [/(不要|别|禁止|停|不能)/.test(body), "正文写出不要做什么、什么时候停下"],
  ];
  box.innerHTML = hints.map(([ok, text]) => `<li>${ok ? "✓" : "·"} ${text}</li>`).join("");
}
if (lab$("llm-tools")) {
  renderLlmTools();
  lab$("llm-name").value = llmDoc.name;
  lab$("llm-desc").value = llmDoc.description;
  lab$("llm-body").value = llmDoc.body;
  lab$("llm-step-3").onclick = () => {
    llmDoc.name = lab$("llm-name").value.trim() || llmDoc.name;
    llmDoc.description = lab$("llm-desc").value.trim();
    llmDoc.body = lab$("llm-body").value;
    renderLlmHints();
    lab$("llm-pane-3").classList.remove("hidden");
  };
  renderLlmHints();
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
      renderLlmHints();
      lab$("llm-raw").textContent = "正在问大模型…";
      const data = await labApi("/api/llm/ask", {
        system: "你控制一台宇树 R1。先看 description 判断该不该用这个技能。不该用只回一行 SKIP: 原因。该用就一行一个 CALL: 工具名(参数=值)。只用 allowed-tools 里的工具。",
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
    if (!window.R1SkillRun.hold()) {
      lab$("llm-raw").textContent += "\n上一条还在运行。这次点击已忽略，不会再排队。";
      return;
    }
    try {
      await armSkills();
      const data = await labApi("/api/skill/run", { workflow: steps });
      lab$("llm-raw").textContent += "\n" + (data.error || data.reply || "已运行完。");
    } finally {
      window.R1SkillRun.release();
    }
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

window.R1Project = {
  isEditing() { return editingProject; },
  closeEditor() { closeSkillEditor(); },
  refreshLibrary() { fillLibrary(lab$("proj-library")); },
};
window.R1Lab = {
  showProject(data) {
    project = data;
    projectLive = false;
    if (!Array.isArray(project.skills)) project.skills = [];
    if (!Array.isArray(project.edges)) project.edges = [];
    const name = lab$("proj-name");
    if (name) name.value = project.name || "";
    const goal = lab$("proj-goal");
    const rules = lab$("proj-rules");
    if (goal) goal.value = project.goal || "";
    if (rules) rules.value = project.rules || "";
    sheetKey = "";
    rememberProject();
    renderProject();
  },
  setPython(text) {
    setPyValue(text || "");
  },
  showSkillMd(data) {
    llmDoc.name = data.title || llmDoc.name;
    llmDoc.description = data.description || "";
    llmDoc.body = data.markdown || "";
    const known = new Set([...LAB_ACTIONS.map((item) => item[0]), "say", "wait"]);
    if (Array.isArray(data.tools) && data.tools.length) llmDoc.tools = data.tools.filter((id) => known.has(id));
    lab$("llm-name").value = llmDoc.name;
    lab$("llm-desc").value = llmDoc.description;
    lab$("llm-body").value = llmDoc.body;
    renderLlmTools();
    lab$("llm-pane-2").classList.remove("hidden");
    lab$("llm-pane-3").classList.add("hidden");
  },
};
try {
  renderPalette();
  renderLabSteps();
  window.__labReady = true;
} catch (err) {
  window.__labReady = false;
  console.error(err);
}
}
