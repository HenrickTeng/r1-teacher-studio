/* 单个技能的积木流程，对齐课程平台 /skillpack。 */
window.R1_BLOCKS = [
  { id: "walk_forward", label: "前进", unit: "步", color: "move", min: 1, max: 10, step: 1, amount: 1 },
  { id: "walk_back", label: "后退", unit: "步", color: "move", min: 1, max: 10, step: 1, amount: 1 },
  { id: "side_left", label: "左移", unit: "步", color: "move", min: 1, max: 10, step: 1, amount: 1 },
  { id: "side_right", label: "右移", unit: "步", color: "move", min: 1, max: 10, step: 1, amount: 1 },
  { id: "turn_left", label: "左转", unit: "度", color: "turn", min: 15, max: 360, step: 15, amount: 90 },
  { id: "turn_right", label: "右转", unit: "度", color: "turn", min: 15, max: 360, step: 15, amount: 90 },
  { id: "stand", label: "站立", unit: "秒", color: "arm", min: 0.5, max: 10, step: 0.5, amount: 2 },
  { id: "sit", label: "坐下", unit: "秒", color: "arm", min: 0.5, max: 10, step: 0.5, amount: 2, simOnly: true },
  { id: "crouch", label: "蹲下", unit: "秒", color: "arm", min: 0.5, max: 10, step: 0.5, amount: 2, simOnly: true },
  { id: "wave", label: "招手", unit: "次", color: "arm", min: 1, max: 20, step: 1, amount: 1 },
  { id: "wave_left", label: "左手招手", unit: "次", color: "arm", min: 1, max: 20, step: 1, amount: 1 },
  { id: "raise_hand", label: "举手", unit: "次", color: "arm", min: 1, max: 20, step: 1, amount: 1 },
  { id: "salute", label: "抱拳", unit: "次", color: "arm", min: 1, max: 20, step: 1, amount: 1 },
  { id: "point_left", label: "向左指", unit: "次", color: "arm", min: 1, max: 20, step: 1, amount: 1 },
  { id: "point_right", label: "向右指", unit: "次", color: "arm", min: 1, max: 20, step: 1, amount: 1 },
  { id: "present_left", label: "这边请（左）", unit: "次", color: "arm", min: 1, max: 20, step: 1, amount: 1 },
  { id: "present_right", label: "这边请（右）", unit: "次", color: "arm", min: 1, max: 20, step: 1, amount: 1 },
  { id: "come_here", label: "请过来", unit: "次", color: "arm", min: 1, max: 20, step: 1, amount: 1 },
  { id: "open_arms", label: "张开双臂", unit: "次", color: "arm", min: 1, max: 20, step: 1, amount: 1 },
  { id: "hands_forward", label: "双手向前", unit: "次", color: "arm", min: 1, max: 20, step: 1, amount: 1 },
  { id: "clap", label: "鼓掌", unit: "次", color: "arm", min: 1, max: 20, step: 1, amount: 1 },
  { id: "nod", label: "点头", unit: "次", color: "arm", min: 1, max: 20, step: 1, amount: 1 },
  { id: "shake_head", label: "摇头", unit: "次", color: "arm", min: 1, max: 20, step: 1, amount: 1 },
  { id: "look_left", label: "向左看", unit: "次", color: "arm", min: 1, max: 20, step: 1, amount: 1 },
  { id: "look_right", label: "向右看", unit: "次", color: "arm", min: 1, max: 20, step: 1, amount: 1 },
  { id: "stretch", label: "伸懒腰", unit: "次", color: "arm", min: 1, max: 20, step: 1, amount: 1 },
  { id: "toss", label: "抛手", unit: "次", color: "arm", min: 1, max: 20, step: 1, amount: 1 },
];

(function () {
  const $ = (id) => document.getElementById(id);
  if (!$("flow-steps")) return;
  const MIME = "application/x-skillpack-block";
  const MAX_STEPS = 40;
  const MAX_NEST = 3;
  let packId = "";
  let steps = [];
  let motions = [];
  let motionsKey = "";
  let note = "";
  let trigger = null;
  let hideTriggers = false;
  const WAKE_PRESETS = ["你好小白", "小白小白", "小爱同学", "你好小智", "天猫精灵", "小度小度"];
  const VISION_TARGETS = [
    ["person", "人"], ["cup", "杯子"], ["bottle", "瓶子"], ["book", "书"], ["chair", "椅子"],
    ["cell phone", "手机"], ["laptop", "笔记本电脑"], ["cat", "猫"], ["dog", "狗"], ["sports ball", "球"],
  ];

  function blockOf(id) {
    return window.R1_BLOCKS.find((item) => item.id === id);
  }
  function isContainer(step) {
    return !!step && (step.kind === "for" || step.kind === "if");
  }
  function branchOf(node, branch) {
    if (node.kind === "for") return node.children || [];
    return branch === "else" ? (node.else || []) : (node.then || []);
  }
  function withBranch(node, branch, list) {
    if (node.kind === "for") return Object.assign({}, node, { children: list });
    return branch === "else" ? Object.assign({}, node, { else: list }) : Object.assign({}, node, { then: list });
  }
  function listAt(wf, path) {
    let cur = wf;
    for (const seg of path) {
      const node = cur[seg.at];
      if (!node || !isContainer(node)) return null;
      cur = branchOf(node, seg.branch);
    }
    return cur;
  }
  function replaceListAt(wf, path, next) {
    if (!path.length) return next;
    const seg = path[0];
    const rest = path.slice(1);
    const node = wf[seg.at];
    if (!node || !isContainer(node)) return wf;
    const inner = replaceListAt(branchOf(node, seg.branch), rest, next);
    return wf.map((item, index) => (index === seg.at ? withBranch(node, seg.branch, inner) : item));
  }
  function subtreeDepth(step) {
    if (!isContainer(step)) return 0;
    const kids = step.kind === "for" ? (step.children || []) : [].concat(step.then || [], step.else || []);
    return 1 + kids.reduce((max, child) => Math.max(max, subtreeDepth(child)), 0);
  }
  function countSteps(wf) {
    return wf.reduce((total, step) => {
      if (step.kind === "for") return total + 1 + countSteps(step.children || []);
      if (step.kind === "if") return total + 1 + countSteps(step.then || []) + countSteps(step.else || []);
      return total + 1;
    }, 0);
  }
  function pruneEmpty(list) {
    const out = [];
    list.forEach((step) => {
      if (step.kind === "for") {
        const kids = pruneEmpty(step.children || []);
        if (kids.length) out.push(Object.assign({}, step, { children: kids }));
      } else if (step.kind === "if") {
        const thenList = pruneEmpty(step.then || []);
        const elseList = pruneEmpty(step.else || []);
        if (thenList.length || elseList.length) out.push(Object.assign({}, step, { then: thenList, else: elseList }));
      } else out.push(step);
    });
    return out;
  }
  function samePath(a, b) {
    return a.length === b.length && a.every((seg, index) => seg.at === b[index].at && seg.branch === b[index].branch);
  }
  function tryInsert(wf, slot, step) {
    if (countSteps(wf) + countSteps([step]) > MAX_STEPS) return { wf, refused: "积木最多 40 块，放不下了" };
    if (slot.path.length + subtreeDepth(step) > MAX_NEST) return { wf, refused: "嵌套最多 3 层，放进这里就太深了" };
    const target = listAt(wf, slot.path);
    if (!target) return { wf, refused: null };
    const at = Math.min(Math.max(0, slot.index), target.length);
    return { wf: replaceListAt(wf, slot.path, target.slice(0, at).concat([step], target.slice(at))), refused: null };
  }
  function removeRaw(wf, slot) {
    const target = listAt(wf, slot.path);
    if (!target) return wf;
    return replaceListAt(wf, slot.path, target.filter((_, index) => index !== slot.index));
  }
  function tryMove(wf, from, to) {
    const src = listAt(wf, from.path);
    if (!src) return { wf, refused: null };
    const step = src[from.index];
    if (!step) return { wf, refused: null };
    if (isContainer(step) && to.path.length > from.path.length) {
      const inside = from.path.every((seg, index) => seg.at === to.path[index].at) && to.path[from.path.length].at === from.index;
      if (inside) return { wf, refused: "不能把一个积木拖进它自己的里面" };
    }
    const target = { path: to.path.map((seg) => Object.assign({}, seg)), index: to.index };
    const level = from.path.length;
    if (samePath(from.path, to.path.slice(0, level))) {
      if (to.path.length > level) {
        if (to.path[level].at > from.index) target.path[level] = Object.assign({}, to.path[level], { at: to.path[level].at - 1 });
      } else if (to.index > from.index) target.index = to.index - 1;
    }
    const removed = removeRaw(wf, from);
    if (!listAt(removed, target.path)) return { wf, refused: null };
    const inserted = tryInsert(removed, target, step);
    if (inserted.wf === removed) return { wf, refused: inserted.refused };
    return { wf: pruneEmpty(inserted.wf), refused: null };
  }
  function apply(result) {
    if (result.refused) note = result.refused;
    else note = "";
    if (result.wf !== steps) steps = result.wf;
    render();
  }
  function fresh(kind, block, custom) {
    if (kind === "say") return { kind: "say", text: "你好" };
    if (kind === "wait") return { kind: "wait", seconds: 1 };
    if (kind === "for") return { kind: "for", times: 2, var: "i", children: [] };
    if (kind === "if") return { kind: "if", cond: "obstacle_ahead", condLabel: "前方有障碍", simBranch: "then", then: [], else: [] };
    if (custom) return { kind: "action", source: "custom", id: custom.id, amount: 1, unit: "次", label: custom.name };
    return { kind: "action", source: "builtin", id: block.id, amount: block.amount, unit: block.unit, label: block.label };
  }
  function stepFromPayload(payload) {
    if (payload.control) return fresh(payload.control);
    if (payload.customId) return fresh(null, null, { id: payload.customId, name: payload.label });
    const block = blockOf(payload.blockId);
    return block ? fresh(null, block) : null;
  }
  function beginDrag(event, payload) {
    event.stopPropagation();
    event.dataTransfer.setData(MIME, JSON.stringify(payload));
    event.dataTransfer.effectAllowed = "copyMove";
  }
  function readDrag(event) {
    const raw = event.dataTransfer.getData(MIME);
    if (!raw) return null;
    try { return JSON.parse(raw); } catch (_err) { return null; }
  }

  function addBlockButton(box, className, label, payload) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "block " + className;
    btn.textContent = label;
    btn.draggable = true;
    btn.ondragstart = (event) => beginDrag(event, payload);
    btn.onclick = () => {
      const step = stepFromPayload(payload);
      if (step) apply(tryInsert(steps, { path: [], index: steps.length }, step));
    };
    box.appendChild(btn);
  }
  function renderPalette() {
    const box = $("flow-palette");
    box.innerHTML = "";
    const byColor = { move: [], turn: [], arm: [] };
    window.R1_BLOCKS.forEach((block) => (byColor[block.color] || byColor.arm).push(block));
    function addGroup(title) {
      const details = document.createElement("details");
      details.className = "palette-group";
      details.open = true;
      const summary = document.createElement("summary");
      summary.textContent = title;
      details.appendChild(summary);
      box.appendChild(details);
      return details;
    }
    const control = addGroup("控制");
    [["group", "循环 for", "for"], ["group", "判断 if", "if"], ["wait", "等待", "wait"], ["say", "说话", "say"]].forEach(([tone, label, kind]) => {
      addBlockButton(control, tone, label, { from: "palette", control: kind });
    });
    if (!hideTriggers) {
      const hats = addGroup("触发（什么时候开始）");
      [["看到…", "vision", "摄像头看见某样东西才开始做下面的积木"], ["听到…", "voice", "麦克风听见你起的名字才开始做下面的积木"]].forEach(([label, kind, hint]) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "block group" + (trigger && trigger.kind === kind ? " trigger-on" : "");
        btn.textContent = label;
        btn.title = hint;
        btn.draggable = false;
        btn.onclick = () => setTrigger(kind);
        hats.appendChild(btn);
      });
    }
    [["移动", byColor.move], ["转向", byColor.turn], ["手臂与姿态", byColor.arm]].forEach(([title, blocks]) => {
      const details = addGroup(title);
      blocks.forEach((block) => addBlockButton(details, block.color, block.label + (block.simOnly ? " · 仅技能包" : ""), { from: "palette", blockId: block.id }));
    });
    const custom = addGroup("我录的");
    if (!motions.length) {
      const empty = document.createElement("p");
      empty.className = "hint";
      empty.textContent = "动作库里还没有自定义动作。到「动作库与技能」用模仿关键帧保存后，这里会出现。";
      custom.appendChild(empty);
    }
    motions.forEach((group) => addBlockButton(custom, "custom", group.name, { from: "palette", customId: group.id, label: group.name }));
  }

  function stepText(step) {
    if (step.kind === "say") return "说话";
    if (step.kind === "wait") return "等待";
    if (step.kind === "for") return "循环";
    if (step.kind === "if") return "如果";
    return step.label || step.id || "动作";
  }
  function toolButton(label, disabled, onClick) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "ghost";
    btn.textContent = label;
    btn.disabled = disabled;
    btn.onmousedown = (event) => event.stopPropagation();
    btn.onclick = (event) => { event.stopPropagation(); onClick(); };
    return btn;
  }
  const IF_CONDS = [
    ["obstacle_ahead", "前方有障碍"],
    ["at_target", "到达目标"],
    ["camera_person", "摄像头识别到人"],
    ["camera_person_near", "看到人且在设定距离内"],
    ["camera_left_hand", "本人左手举起"],
    ["camera_right_hand", "本人右手举起"],
    ["camera_both_hands", "本人双手举起"],
    ["camera_near", "有人在 1 米内"],
    ["custom", "自己写条件…"],
  ];
  function clampNumber(value, min, max, stepSize) {
    let number = Number(value);
    if (!Number.isFinite(number)) number = min;
    const snapped = Math.round(number / stepSize) * stepSize;
    return Math.round(Math.min(max, Math.max(min, snapped)) * 10) / 10;
  }
  function quietField(field) {
    field.draggable = false;
    field.onmousedown = (event) => event.stopPropagation();
    field.ondragstart = (event) => { event.preventDefault(); event.stopPropagation(); };
  }
  function stepper(value, min, max, stepSize, suffix, onChange) {
    const box = document.createElement("span");
    box.className = "stepper";
    const current = Math.round(Number(value) * 10) / 10;
    box.appendChild(toolButton("－", current <= min, () => onChange(clampNumber(current - stepSize, min, max, stepSize))));
    const input = document.createElement("input");
    input.type = "number";
    input.min = String(min);
    input.max = String(max);
    input.step = String(stepSize);
    input.value = String(current);
    input.setAttribute("aria-label", "参数");
    quietField(input);
    input.oninput = () => {
      const typed = Number(input.value);
      if (Number.isFinite(typed)) onChange(typed, false);
    };
    input.onblur = () => onChange(clampNumber(input.value, min, max, stepSize), true);
    input.onkeydown = (event) => {
      event.stopPropagation();
      if (event.key === "Enter") input.blur();
    };
    box.appendChild(input);
    if (suffix) {
      const unit = document.createElement("span");
      unit.textContent = suffix;
      box.appendChild(unit);
    }
    box.appendChild(toolButton("＋", current >= max, () => onChange(clampNumber(current + stepSize, min, max, stepSize))));
    return box;
  }
  function tools(slot, count) {
    const box = document.createElement("span");
    box.className = "flow-tools";
    box.appendChild(toolButton("上移", slot.index === 0, () => apply(tryMove(steps, slot, { path: slot.path, index: slot.index - 1 }))));
    box.appendChild(toolButton("下移", slot.index >= count - 1, () => apply(tryMove(steps, slot, { path: slot.path, index: slot.index + 2 }))));
    box.appendChild(toolButton("删除", false, () => apply({ wf: pruneEmpty(removeRaw(steps, slot)), refused: null })));
    return box;
  }
  function dropSlot(slot) {
    const key = JSON.stringify(slot);
    const row = document.createElement("div");
    row.className = "drop-slot";
    row.dataset.slot = key;
    const peg = document.createElement("span");
    peg.className = "peg";
    const line = document.createElement("span");
    line.className = "line";
    row.append(peg, line);
    const accept = (event) => {
      if (![...event.dataTransfer.types].includes(MIME)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
    };
    row.ondragenter = (event) => { accept(event); row.classList.add("on"); };
    row.ondragover = (event) => { accept(event); row.classList.add("on"); };
    row.ondragleave = () => row.classList.remove("on");
    row.ondrop = (event) => {
      event.preventDefault();
      event.stopPropagation();
      const payload = readDrag(event);
      if (!payload) return;
      if (payload.from === "flow") apply(tryMove(steps, { path: payload.path, index: payload.index }, slot));
      else {
        const step = stepFromPayload(payload);
        if (step) apply(tryInsert(steps, slot, step));
      }
    };
    return row;
  }
  function bindDrag(card, slot) {
    card.draggable = true;
    card.ondragstart = (event) => {
      const tag = event.target && event.target.tagName;
      if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA" || tag === "BUTTON") {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      beginDrag(event, { from: "flow", path: slot.path, index: slot.index });
    };
  }
  function commitParam(step, key, value, redraw) {
    step[key] = value;
    if (redraw) render();
  }
  function renderList(list, path, host) {
    host.appendChild(dropSlot({ path, index: 0 }));
    list.forEach((step, index) => {
      const slot = { path, index };
      const card = document.createElement("div");
      const tone = step.kind === "say" ? "say" : step.kind === "wait" ? "wait" : step.kind === "for" || step.kind === "if" ? "group" : (blockOf(step.id) || {}).color || (step.source === "custom" ? "custom" : "arm");
      card.className = "flow-card " + tone;
      bindDrag(card, slot);
      const head = document.createElement("div");
      head.className = "toolbar";
      const title = document.createElement("strong");
      title.textContent = stepText(step);
      head.appendChild(title);
      if (step.kind === "action") {
        const block = blockOf(step.id);
        head.appendChild(stepper(step.amount, block ? block.min : 1, block ? block.max : 20, block ? block.step : 1, step.unit || "", (value, redraw) => {
          commitParam(step, "amount", value, redraw !== false);
        }));
      }
      if (step.kind === "say") {
        const input = document.createElement("input");
        input.className = "block-field";
        input.maxLength = 40;
        input.value = step.text || "";
        input.placeholder = "要说什么？";
        input.setAttribute("aria-label", "要说的话");
        quietField(input);
        input.oninput = () => { step.text = input.value.slice(0, 40); };
        head.appendChild(input);
      }
      if (step.kind === "wait") head.appendChild(stepper(step.seconds, 0.1, 10, 0.1, "秒", (value, redraw) => commitParam(step, "seconds", value, redraw !== false)));
      if (step.kind === "for") {
        const name = document.createElement("input");
        name.className = "block-field var";
        name.value = step.var || step.varName || "i";
        name.maxLength = 16;
        name.title = "循环变量名（字母开头，如 i、j）";
        name.setAttribute("aria-label", "循环变量名");
        quietField(name);
        name.oninput = () => { if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name.value)) step.var = name.value; };
        head.appendChild(name);
        head.appendChild(stepper(step.times, 2, 10, 1, "遍", (value, redraw) => commitParam(step, "times", value, redraw !== false)));
      }
      if (step.kind === "if") {
        const select = document.createElement("select");
        select.className = "block-field";
        select.setAttribute("aria-label", "判断条件");
        quietField(select);
        IF_CONDS.forEach(([key, label]) => {
          const option = document.createElement("option");
          option.value = key;
          option.textContent = label;
          select.appendChild(option);
        });
        if (!IF_CONDS.some(([key]) => key === step.cond)) {
          const option = document.createElement("option");
          option.value = step.cond || "condition";
          option.textContent = step.condLabel || "选一个条件…";
          select.appendChild(option);
        }
        select.value = step.cond || "obstacle_ahead";
        select.onchange = () => {
          step.cond = select.value;
          const known = IF_CONDS.find(([key]) => key === step.cond);
          if (step.cond !== "custom") step.condLabel = known ? known[1] : step.cond;
          if (step.cond === "camera_person_near" && !step.meters) step.meters = 2;
          render();
        };
        head.appendChild(select);
        if (step.cond === "custom") {
          const custom = document.createElement("input");
          custom.className = "block-field";
          custom.maxLength = 20;
          custom.placeholder = "如：看到红色";
          custom.value = step.condLabel || "";
          custom.setAttribute("aria-label", "自定义条件");
          quietField(custom);
          custom.oninput = () => { step.condLabel = custom.value.slice(0, 20); };
          head.appendChild(custom);
        }
        if (step.cond === "camera_person_near") {
          head.appendChild(stepper(step.meters || 2, 0.5, 10, 0.5, "米内", (value, redraw) => commitParam(step, "meters", value, redraw !== false)));
        }
        if (step.cond === "camera_near" || step.cond === "camera_person" || step.cond === "camera_person_near") {
          const live = document.createElement("span");
          live.className = "hint";
          live.textContent = step.cond === "camera_person"
            ? "运行时看摄像头"
            : "按偏近判断，不保证正好是这个米数。宁可早点停，也不要靠到人。";
          head.appendChild(live);
        } else {
          head.appendChild(toolButton(step.simBranch === "else" ? "走「否则」" : "走「如果」", false, () => {
            step.simBranch = step.simBranch === "else" ? "then" : "else";
            render();
          }));
        }
      }
      head.appendChild(tools(slot, list.length));
      card.appendChild(head);
      if (step.kind === "for" || step.kind === "if") {
        const branches = step.kind === "for"
          ? [[undefined, "循环里面", step.children || [], "把积木拖到这里，它们会连着做 " + step.times + " 遍"]]
          : [["then", "如果「" + (step.condLabel || "条件") + "」成立", step.then || [], "条件成立时做什么？把积木拖到这里"], ["else", "否则", step.else || [], "条件不成立时做什么？可以留空"]];
        branches.forEach(([branch, label, children, hint]) => {
          const nest = document.createElement("div");
          nest.className = "flow-nest";
          const name = document.createElement("div");
          name.textContent = label;
          nest.appendChild(name);
          const inner = document.createElement("div");
          renderList(children, path.concat([{ at: index, branch }]), inner);
          nest.appendChild(inner);
          if (!children.length) {
            const empty = document.createElement("p");
            empty.className = "hint";
            empty.textContent = hint;
            nest.appendChild(empty);
          }
          card.appendChild(nest);
        });
      }
      host.appendChild(card);
      host.appendChild(dropSlot({ path, index: index + 1 }));
    });
  }
  function render() {
    const host = $("flow-steps");
    host.innerHTML = "";
    if (trigger && !hideTriggers) host.appendChild(triggerHat());
    renderList(steps, [], host);
    if (!steps.length) {
      const empty = document.createElement("div");
      empty.className = "flow-empty";
      empty.textContent = "从积木列表拖一块下来，或点一下加到末尾。";
      host.appendChild(empty);
    }
    $("flow-insert").textContent = note || "拖进技能后，直接在积木里改步数、角度、秒数或要说的话。也可以拖到缝里改位置。";
  }

  function setTrigger(kind) {
    if (kind === "vision") trigger = { kind: "vision", label: "person", minScore: 0.5, maxMeters: null, holdMs: 500 };
    else trigger = { kind: "voice", wake: "你好小白" };
    renderPalette();
    render();
  }

  function readTrigger(raw) {
    if (!raw || typeof raw !== "object") return null;
    if (raw.kind === "vision") {
      const meters = raw.maxMeters != null ? raw.maxMeters : raw.max_meters;
      return {
        kind: "vision",
        label: raw.label || "person",
        minScore: Number(raw.minScore != null ? raw.minScore : raw.min_score != null ? raw.min_score : 0.5),
        maxMeters: meters == null || meters === "" ? null : Number(meters),
        holdMs: Number(raw.holdMs != null ? raw.holdMs : raw.hold_ms != null ? raw.hold_ms : 500),
      };
    }
    if (raw.kind === "voice") return { kind: "voice", wake: String(raw.wake || "").slice(0, 8) };
    return null;
  }

  function triggerHat() {
    const card = document.createElement("div");
    card.className = "trigger-hat";
    const when = document.createElement("strong");
    when.textContent = "当";
    card.appendChild(when);
    if (trigger.kind === "vision") {
      card.appendChild(document.createTextNode("摄像头看到"));
      const select = document.createElement("select");
      select.setAttribute("aria-label", "看什么");
      VISION_TARGETS.forEach(([value, label]) => {
        const option = document.createElement("option");
        option.value = value;
        option.textContent = label;
        select.appendChild(option);
      });
      if (!VISION_TARGETS.some(([value]) => value === trigger.label)) {
        const option = document.createElement("option");
        option.value = trigger.label;
        option.textContent = trigger.label;
        select.appendChild(option);
      }
      select.value = trigger.label;
      quietField(select);
      select.onchange = () => { trigger.label = select.value; };
      card.appendChild(select);
    } else {
      card.appendChild(document.createTextNode("麦克风听到"));
      const input = document.createElement("input");
      input.type = "text";
      input.maxLength = 8;
      input.placeholder = "起个名字";
      input.setAttribute("aria-label", "唤醒词");
      input.value = trigger.wake || "";
      quietField(input);
      input.oninput = () => { trigger.wake = input.value.replace(/\s/g, "").slice(0, 8); };
      card.appendChild(input);
      WAKE_PRESETS.forEach((word) => {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "trigger-chip" + (trigger.wake === word ? " on" : "");
        chip.textContent = word;
        chip.onclick = () => { trigger.wake = word; render(); };
        card.appendChild(chip);
      });
    }
    const tail = document.createElement("span");
    tail.textContent = "时，开始做下面的积木";
    card.appendChild(tail);
    card.appendChild(toolButton("去掉", false, () => { trigger = null; renderPalette(); render(); }));
    const noteLine = document.createElement("p");
    noteLine.className = "hint";
    noteLine.textContent = "这块挂在技能最上面。点运行会先等这里的条件，等到了才做下面的积木。它也会写进技能包。";
    card.appendChild(noteLine);
    return card;
  }

  function triggerPayload() {
    if (!trigger || hideTriggers) return null;
    return JSON.parse(JSON.stringify(trigger));
  }
  async function post(path, body) {
    const res = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) });
    const data = await res.json().catch(() => ({}));
    return { res, data };
  }
  $("flow-run").onclick = async () => {
    const err = $("flow-error");
    if (!steps.length) { err.textContent = "先放一块积木。"; return; }
    if (!window.R1SkillRun.hold()) {
      err.textContent = "上一条还在运行。这次点击已忽略，不会再排队。";
      return;
    }
    try {
      const title = ($("flow-title").value || "这个 Skill").trim();
      const hat = triggerPayload();
      const waiting = hat && hat.kind === "voice"
        ? `先等麦克风听到「${hat.wake || "唤醒词"}」，再运行「${title}」。`
        : hat && hat.kind === "vision"
          ? `先等摄像头看到目标，再运行「${title}」。`
          : `运行这个 Skill「${title}」。`;
      const go = await confirmChoice({
        title: "运行这个 Skill",
        body: waiting,
        yes: "运行这个 Skill",
        no: "取消",
      });
      if (!go) return;
      err.textContent = hat && hat.kind === "voice"
        ? `正在听「${hat.wake || "唤醒词"}」，听到以后才做后面的积木…`
        : hat && hat.kind === "vision"
          ? "正在看摄像头，看到以后才做后面的积木…"
          : "正在运行这个 Skill…";
      const { data } = await post("/api/skill/run", { workflow: steps, trigger: hat });
      err.textContent = data.error || data.reply || "这个 Skill 已运行完。";
    } finally {
      window.R1SkillRun.release();
    }
  };
  function skillBody() {
    return {
      id: packId,
      title: $("flow-title").value || "技能",
      description: "",
      workflow: steps,
      trigger: triggerPayload(),
    };
  }
  async function refreshLibrarySelect() {
    const box = $("flow-library");
    if (!box) return;
    const res = await fetch("/api/skill/library");
    const data = await res.json().catch(() => ({}));
    const current = box.value;
    box.innerHTML = "";
    const empty = document.createElement("option");
    empty.value = "";
    empty.textContent = (data.skills || []).length ? "本机技能库" : "技能库是空的";
    box.appendChild(empty);
    const titles = (data.skills || []).map((item) => item.name);
    (data.skills || []).forEach((item) => {
      const option = document.createElement("option");
      option.value = item.id;
      const repeated = titles.filter((name) => name === item.name).length > 1;
      option.textContent = repeated ? `${item.name}（${item.id}）` : item.name;
      box.appendChild(option);
    });
    if ([...box.options].some((option) => option.value === current)) box.value = current;
    if (window.R1Project && window.R1Project.refreshLibrary) window.R1Project.refreshLibrary();
  }
  async function keepInLibrary() {
    const { data } = await post("/api/skill/library/save", skillBody());
    if (!data.ok) return data.error || "没有存进本机技能库。";
    packId = data.id || packId;
    await refreshLibrarySelect();
    return `已存到本机技能库「${data.name}」（${data.id}）。同名标题会各存一份。`;
  }
  $("flow-export").onclick = async () => {
    const err = $("flow-error");
    const note = await keepInLibrary();
    const { res, data } = await post("/api/skill/export", skillBody());
    if (!res.ok) { err.textContent = data.error || note || "导出失败"; return; }
    const blob = await res.blob();
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = (packId || "skill") + ".zip";
    link.click();
    err.textContent = note + " 同时下载了一份 zip。";
  };
  if ($("flow-library-open")) {
    $("flow-library-open").onclick = async () => {
      const name = $("flow-library").value;
      const err = $("flow-error");
      if (!name) { err.textContent = "先在列表里选一个本机技能。"; return; }
      const { data } = await post("/api/skill/library/load", { name });
      if (!data.ok && !data.workflow) { err.textContent = data.error || "打不开。"; return; }
      window.R1Flow.load(data);
      err.textContent = data.reply || `已打开「${name}」。`;
    };
  }
  $("flow-import").onchange = (event) => {
    const file = event.target.files && event.target.files[0];
    event.target.value = "";
    if (file && window.R1Preview) window.R1Preview.open(file, "skillpack");
  };
  window.R1Flow = {
    load(data) {
      packId = data.id || "";
      $("flow-title").value = data.title || "";
      steps = JSON.parse(JSON.stringify(data.workflow || []));
      trigger = readTrigger(data.trigger);
      note = "";
      renderPalette();
      render();
      const extra = $("pack-extra");
      extra.textContent = [data.description, data.skill_md, data.python].filter(Boolean).join("\n\n");
    },
    capture() {
      return {
        title: $("flow-title").value,
        workflow: JSON.parse(JSON.stringify(steps)),
        trigger: triggerPayload(),
      };
    },
    setProjectEdit(name) {
      const bar = $("flow-back");
      hideTriggers = !!name;
      if (bar) bar.classList.toggle("hidden", !name);
      const label = $("flow-back-name");
      if (label) label.textContent = name || "";
      renderPalette();
      render();
    },
    keepInLibrary,
    setMotions(items) {
      const key = JSON.stringify((items || []).map((item) => [item.id, item.name, item.frames]));
      if (key === motionsKey) return;
      motionsKey = key;
      motions = items || [];
      renderPalette();
    },
  };
  function showBlocksView(name) {
    const view = name === "project" ? "project" : "flow";
    if (view === "project" && window.R1Project && window.R1Project.isEditing()) {
      window.R1Project.closeEditor();
      return;
    }
    document.querySelectorAll("[data-blocks-view]").forEach((button) => {
      button.classList.toggle("active", button.dataset.blocksView === view);
    });
    const flow = $("blocks-flow");
    const project = $("blocks-project");
    if (flow) flow.classList.toggle("hidden", view !== "flow");
    if (project) project.classList.toggle("hidden", view !== "project");
    if (typeof syncStageViews === "function") syncStageViews();
  }
  document.querySelectorAll("[data-blocks-view]").forEach((button) => {
    button.onclick = () => showBlocksView(button.dataset.blocksView);
  });
  const back = $("flow-back-btn");
  if (back) back.onclick = () => { if (window.R1Project) window.R1Project.closeEditor(); };
  window.R1Blocks = { show: showBlocksView };
  renderPalette();
  render();
  refreshLibrarySelect();
})();
