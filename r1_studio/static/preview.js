/* 把课程平台导出的文件打开成和原来一样的预览。 */
(function () {
  const $ = (id) => document.getElementById(id);
  const WHEN = {
    arrive: "有人走过来",
    near: "有人靠得太近",
    leave: "人走开了",
    hand_left: "对方举起左手",
    hand_right: "对方举起右手",
    hand_both: "对方举起双手",
    speech: "对方说的话里有",
  };

  function showTab(name) {
    const button = document.querySelector(`nav button[data-tab="${name}"]`);
    if (button) button.click();
  }

  function esc(value) {
    return String(value || "").replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]));
  }

  function stepText(step) {
    if (!step || typeof step !== "object") return "";
    if (step.kind === "say") return "说：" + esc(step.text);
    if (step.kind === "wait") return "等待 " + esc(step.seconds || step.amount) + " 秒";
    if (step.kind === "for") return "循环 " + esc(step.times) + " 次";
    if (step.kind === "if") return "判断 " + esc(step.prompt || step.condition);
    if (step.kind === "action") return esc(step.label || step.id || "动作") + (step.amount ? " " + esc(step.amount) + esc(step.unit) : "");
    return step.kind || "";
  }

  function renderSteps(steps) {
    if (!Array.isArray(steps) || !steps.length) return "<p class='hint'>还没有积木。</p>";
    return "<ol class='flow-tree'>" + steps.map((step) => {
      let inner = "";
      if (step.kind === "for") inner = renderSteps(step.children);
      if (step.kind === "if") inner = "<div>成立</div>" + renderSteps(step.then) + "<div>否则</div>" + renderSteps(step.else);
      return "<li>" + stepText(step) + inner + "</li>";
    }).join("") + "</ol>";
  }

  function renderService(service, note) {
    const host = $("service-preview");
    const tip = $("service-note");
    if (tip) tip.textContent = note || "";
    if (!host || !service) return;
    const skills = service.skills || [];
    const byId = Object.fromEntries(skills.map((item) => [item.id, item.name]));
    const rules = (service.rules || []).map((rule) => {
      const when = WHEN[rule.when] || rule.when;
      const word = rule.keyword ? "「" + rule.keyword + "」" : "";
      const who = byId[rule.skillId] || rule.skillId || "未指定";
      return "<li>" + esc(when + word) + " → " + esc(who) + (rule.interrupt ? "（可打断）" : "（不打断）") + "</li>";
    }).join("");
    host.innerHTML = skills.map((skill) => (
      "<article class='service-card'><strong>" + esc(skill.name) + "</strong><p>" + esc(skill.desc || skill.purpose) + "</p>" +
      (skill.llm ? "<p class='hint'>" + esc(skill.llm) + "</p>" : "") + renderSteps(skill.workflow) + "</article>"
    )).join("") + (rules ? "<h3>什么时候做哪个</h3><ol>" + rules + "</ol>" : "");
  }

  function projectAsService(project) {
    return {
      title: project.name,
      skills: (project.skills || []).map((skill) => ({ ...skill, desc: skill.purpose, llm: skill.instructions })),
      rules: [],
    };
  }

  async function open(file, prefer) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    const res = await fetch("/api/import/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filename: file.name, base64: btoa(binary) }),
    });
    const data = await res.json().catch(() => ({ ok: false, error: "预览接口没有返回。" }));
    if (!data.ok) {
      const err = $("flow-error") || $("service-note") || $("py-log");
      if (err) err.textContent = data.error || "导入失败";
      return;
    }
    if (data.kind === "skillpack") {
      showTab("blocks");
      if (window.R1Blocks) window.R1Blocks.show("flow");
      if (window.R1Flow) window.R1Flow.load(data);
      const note = window.R1Flow && window.R1Flow.keepInLibrary
        ? await window.R1Flow.keepInLibrary()
        : "已按技能包里的积木流程预览。";
      if ($("flow-error")) $("flow-error").textContent = note;
      return;
    }
    if (data.kind === "project") {
      if (window.R1Lab) window.R1Lab.showProject(data.project);
      const note = [data.project.goal, data.project.rules, data.project.agent_md].filter(Boolean).join("\n\n");
      renderService(projectAsService(data.project), note);
      if (prefer === "service") showTab("skilllab");
      else {
        showTab("blocks");
        if (window.R1Blocks) window.R1Blocks.show("project");
      }
      if ($("flow-error")) $("flow-error").textContent = "已按项目包里的 Skill 卡片预览。编排服务页能看到同一份技能和调度说明。";
      return;
    }
    if (data.kind === "python") {
      showTab("python");
      if (window.R1Lab) window.R1Lab.setPython(data.python || "");
      if ($("py-log")) $("py-log").textContent = "已载入 " + (data.title || file.name) + "，还没有运行。";
      return;
    }
    if (data.kind === "skill_md") {
      showTab("llmskill");
      if (window.R1Lab) window.R1Lab.showSkillMd(data);
      if (data.python && window.R1Lab) window.R1Lab.setPython(data.python);
      return;
    }
    if (data.kind === "service") {
      showTab("skilllab");
      renderService(data.service, "已按服务过程 JSON 预览。");
    }
  }

  for (const [id, prefer] of [["py-import", "python"], ["llm-import", "skill_md"], ["service-import", "service"]]) {
    const input = $(id);
    if (!input) continue;
    input.onchange = (event) => {
      const file = event.target.files && event.target.files[0];
      event.target.value = "";
      if (file) open(file, prefer);
    };
  }
  window.R1Preview = { open };
})();
