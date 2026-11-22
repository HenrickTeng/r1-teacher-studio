const $ = (id) => document.getElementById(id);
const keys = new Set();
const PANELS = ["keyboard", "gesture", "vision", "blocks", "agent", "greet", "imitate"];
let token = "";
let driving = false;
let activity = "keyboard";
let sending = false;
let again = false;
let lastHoldSend = 0;
let holdGapMs = 250;
let holdFlight = false;
let stack = [];
let catalogBlocks = [];

function paintTwist(twist) {
  const t = twist || {};
  $("twist").textContent = `${(t.vx || 0).toFixed(2)}, ${(t.vy || 0).toFixed(2)}, ${(t.omega || 0).toFixed(2)}`;
}

function showPanel(name) {
  activity = name || "keyboard";
  PANELS.forEach((id) => {
    $("panel-" + id).classList.toggle("hidden", id !== activity);
  });
  document.querySelectorAll("#features button").forEach((button) => {
    button.classList.toggle("on", button.dataset.activity === activity);
  });
}

function paintStatus(status) {
  if (!status) return;
  if ($("reply")) $("reply").textContent = status.error || status.reply || "";
  if ($("gesture-label")) $("gesture-label").textContent = status.gesture || "手势未开启";
  if ($("greet-label")) $("greet-label").textContent = status.greet || "近距迎宾未开启";
  if ($("camera-label") && status.camera) $("camera-label").textContent = status.camera;
}

function paintRoom(room) {
  if (!room) return;
  driving = !!room.driving;
  $("status").textContent = room.message || "";
  $("who").textContent = room.you ? `你是 ${room.you}` : "";
  $("claim").disabled = !room.open || room.needs_clear || driving;
  $("release").disabled = !driving;
  paintTwist(room.twist);
  if (room.driving && room.activity && room.activity !== activity) showPanel(room.activity);
  if (!room.open || !room.driving) {
    keys.clear();
    paintPad();
  }
}

async function post(path, body) {
  const res = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.json();
}

function renderPresets(presets) {
  const box = $("presets");
  box.innerHTML = "";
  (presets || []).forEach((item) => {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = item.title;
    button.onclick = async () => {
      const data = await post("/api/student/preset", { token, preset: item.id });
      if (!data.ok) $("status").textContent = data.error || "预设没有发出";
      paintRoom(data.classroom);
      paintStatus(data.status);
    };
    box.appendChild(button);
  });
}

function programPayload() {
  return {
    schema: "r1-student-program/v1",
    name: $("prog-name").value,
    author: $("prog-author").value,
    blocks: stack.map(({ title, ...rest }) => rest),
  };
}

function showInspect(data) {
  if (!data || !data.ok) {
    $("status").textContent = (data && data.error) || "看不出命令";
    return;
  }
  $("inspect-title").textContent = data.scope === "program" ? "整段程序发给 R1 的命令" : "这一块发给 R1 的命令";
  $("inspect-heading").textContent = data.heading || "";
  const list = $("inspect-steps");
  list.innerHTML = "";
  (data.steps || []).forEach((step) => {
    const item = document.createElement("li");
    const title = document.createElement("strong");
    title.textContent = step.summary || "";
    const command = document.createElement("div");
    command.textContent = step.command || "";
    const channel = document.createElement("small");
    channel.textContent = step.channel || "";
    item.append(title, command, channel);
    list.appendChild(item);
  });
  $("inspect-text").textContent = data.text || "";
  $("inspect-mask").classList.remove("hidden");
}

async function inspectBlocks(index) {
  const payload = programPayload();
  if (index !== undefined) payload.index = index;
  showInspect(await post("/api/student/program/inspect", { token, ...payload }));
}

function renderToolbox() {
  const box = $("toolbox");
  box.innerHTML = "";
  catalogBlocks.forEach((block) => {
    const row = document.createElement("div");
    row.className = "tool-row";
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = block.title;
    button.onclick = () => {
      stack.push({ ...block });
      renderStack();
    };
    const peek = document.createElement("button");
    peek.type = "button";
    peek.className = "ghost";
    peek.textContent = "看";
    peek.onclick = async () => {
      showInspect(await post("/api/student/program/inspect", {
        token,
        name: block.title,
        blocks: [{ ...block }],
      }));
    };
    row.append(button, peek);
    box.appendChild(row);
  });
}

function renderStack() {
  const list = $("stack");
  list.innerHTML = "";
  stack.forEach((block, index) => {
    const item = document.createElement("li");
    const label = document.createElement("span");
    label.textContent = `${index + 1}. ${block.title || block.name || block.type}`;
    const peek = document.createElement("button");
    peek.type = "button";
    peek.className = "ghost";
    peek.textContent = "看命令";
    peek.onclick = () => inspectBlocks(index);
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "ghost";
    remove.textContent = "去掉";
    remove.onclick = () => {
      stack.splice(index, 1);
      renderStack();
    };
    item.append(label, peek, remove);
    list.appendChild(item);
  });
}

function renderGroups(groups) {
  const box = $("my-groups");
  if (!box) return;
  box.innerHTML = "";
  Object.entries(groups || {}).forEach(([name, steps]) => {
    const row = document.createElement("p");
    row.textContent = `${name} → ${steps.join("，")}`;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "ghost";
    remove.textContent = "删除";
    remove.onclick = async () => {
      const data = await post("/api/student/groups/delete", { token, name });
      if (!data.ok) $("status").textContent = data.error || "没有删掉";
      if (data.blocks) catalogBlocks = data.blocks;
      renderToolbox();
      renderGroups(data.groups);
    };
    row.appendChild(remove);
    box.appendChild(row);
  });
}

$("join").onclick = async () => {
  $("join-error").textContent = "";
  const data = await post("/api/student/join", { name: $("name").value, pin: $("pin").value });
  if (!data.ok) {
    $("join-error").textContent = data.error || "加入失败";
    return;
  }
  token = data.token;
  $("join-card").classList.add("hidden");
  $("drive-card").classList.remove("hidden");
  paintRoom(data.classroom);
  const catalog = await post("/api/student/catalog", { token });
  if (catalog.ok) {
    catalogBlocks = catalog.blocks || [];
    renderPresets(catalog.presets);
    renderToolbox();
    renderGroups(catalog.groups);
  }
  $("preview").src = "/video.mjpg?token=" + encodeURIComponent(token);
};

$("claim").onclick = async () => {
  const data = await post("/api/student/claim", { token });
  if (!data.ok) $("status").textContent = data.error || "现在不能控制";
  paintRoom(data.classroom);
  if (data.ok) showPanel("keyboard");
};

$("release").onclick = async () => {
  keys.clear();
  paintPad();
  await post("/api/student/teleop", { token, keys: [] });
  const data = await post("/api/student/release", { token });
  paintRoom(data.classroom);
  showPanel("keyboard");
};

document.querySelectorAll("#features button").forEach((button) => {
  button.onclick = async () => {
    const name = button.dataset.activity;
    const data = await post("/api/student/activity", { token, activity: name });
    if (!data.ok) {
      $("status").textContent = data.error || "现在不能切换";
      paintRoom(data.classroom);
      return;
    }
    showPanel(name);
    paintRoom(data.classroom);
    paintStatus(data.status);
    if (name === "keyboard") $("pad").focus();
  };
});

function paintPad() {
  document.querySelectorAll("#pad kbd").forEach((el) => {
    el.classList.toggle("on", keys.has(el.dataset.key));
  });
}

async function sendTeleop() {
  if (!token || !driving || activity !== "keyboard") return;
  if (sending) {
    again = true;
    return;
  }
  sending = true;
  lastHoldSend = Date.now();
  try {
    const data = await post("/api/student/teleop", { token, keys: [...keys] });
    if (data.classroom) paintRoom(data.classroom);
    else if (data.error) $("status").textContent = data.error;
    if (data.vx !== undefined) paintTwist(data);
    if (data.duration) holdGapMs = 250;
  } finally {
    sending = false;
    if (again) {
      again = false;
      sendTeleop();
    }
  }
}

function watchKey(name, down) {
  if (!driving || activity !== "keyboard") return;
  const key = name.toLowerCase();
  if (!"qweasd".includes(key) && !key.startsWith("arrow")) return;
  if (down) keys.add(key);
  else keys.delete(key);
  paintPad();
  sendTeleop();
}

document.addEventListener("keydown", (event) => {
  if (event.repeat) return;
  const tag = document.activeElement && document.activeElement.tagName;
  if (tag === "INPUT") return;
  watchKey(event.key, true);
  if ("qweasd".includes(event.key.toLowerCase()) || event.key.startsWith("Arrow")) event.preventDefault();
});
document.addEventListener("keyup", (event) => watchKey(event.key, false));

$("pad").addEventListener("pointerdown", (event) => {
  const key = event.target && event.target.dataset && event.target.dataset.key;
  if (!key || !driving || activity !== "keyboard") return;
  keys.add(key);
  paintPad();
  sendTeleop();
});
function padUp(event) {
  const key = event.target && event.target.dataset && event.target.dataset.key;
  if (!key) return;
  keys.delete(key);
  paintPad();
  if (driving && activity === "keyboard") sendTeleop();
}
$("pad").addEventListener("pointerup", padUp);
$("pad").addEventListener("pointercancel", padUp);

$("ask-vision").onclick = async () => {
  const data = await post("/api/student/vision", { token, question: $("vision-question").value });
  if (!data.ok) $("status").textContent = data.error || "没有看成";
  paintRoom(data.classroom);
  paintStatus(data.status || { reply: data.reply, error: data.error });
};

$("run-prog").onclick = async () => {
  const data = await post("/api/student/program", { token, ...programPayload() });
  if (!data.ok) $("status").textContent = data.error || "程序没有运行";
  paintRoom(data.classroom);
  paintStatus(data.status);
};

$("check-prog").onclick = async () => {
  const data = await post("/api/student/program/validate", { token, ...programPayload() });
  $("status").textContent = data.ok ? "检查通过：" + (data.titles || []).join(" → ") : data.error || "检查没通过";
};

$("inspect-prog").onclick = () => inspectBlocks();
$("inspect-close").onclick = () => $("inspect-mask").classList.add("hidden");

$("save-prog").onclick = () => {
  const blob = new Blob([JSON.stringify(programPayload(), null, 2)], { type: "application/json" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = ($("prog-name").value || "program") + ".r1prog.json";
  link.click();
};

$("load-prog").onchange = async (event) => {
  const file = event.target.files && event.target.files[0];
  if (!file) return;
  const payload = JSON.parse(await file.text());
  $("prog-name").value = payload.name || "未命名";
  $("prog-author").value = payload.author || "同学";
  stack = (payload.blocks || []).map((block) => ({ ...block, title: block.title || block.name || block.type }));
  renderStack();
};

$("save-group").onclick = async () => {
  const steps = stack
    .filter((block) => block.name && ["action", "move", "turn"].includes(block.type))
    .map((block) => block.name);
  const data = await post("/api/student/groups", { token, name: $("group-name").value, steps });
  if (!data.ok) $("status").textContent = data.error || "没有存成动作组";
  if (data.blocks) catalogBlocks = data.blocks;
  renderToolbox();
  renderGroups(data.groups);
};

$("clear-prog").onclick = () => {
  stack = [];
  renderStack();
};

$("send-text").onclick = async () => {
  const data = await post("/api/student/text", { token, text: $("utterance").value });
  if (!data.ok) $("status").textContent = data.error || "没有发出";
  paintRoom(data.classroom);
  paintStatus(data.status);
};

$("listen").onclick = async () => {
  const data = await post("/api/student/listen", { token });
  if (!data.ok) $("status").textContent = data.error || "没有听成";
  paintRoom(data.classroom);
  paintStatus(data.status);
};

setInterval(() => {
  if (!keys.size || !driving || activity !== "keyboard" || holdFlight) return;
  const now = Date.now();
  if (now - lastHoldSend < holdGapMs) return;
  lastHoldSend = now;
  holdFlight = true;
  const held = [...keys];
  post("/api/student/teleop", { token, keys: held })
    .then((data) => {
      if (data.vx !== undefined) paintTwist(data);
      if (data.classroom) paintRoom(data.classroom);
      else if (data.error) $("status").textContent = data.error;
    })
    .catch(() => {})
    .finally(() => {
      holdFlight = false;
    });
}, 80);

setInterval(async () => {
  if (!token) return;
  const data = await post("/api/student/ping", { token });
  if (data.classroom) paintRoom(data.classroom);
  else if (!data.ok) {
    driving = false;
    $("status").textContent = data.error || "与教师电脑断开";
  }
  paintStatus(data.status);
}, 800);

window.addEventListener("pagehide", () => {
  if (!token) return;
  navigator.sendBeacon("/api/student/leave", new Blob([JSON.stringify({ token })], { type: "application/json" }));
});
