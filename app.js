// 界面逻辑：数据存 localStorage。每次改动或每分钟都会自动重排，无需手动“生成”。
const KEY = "timeManager.v2";
const DAY_START = 9 * 60;
const DAY_END = 22 * 60;
const HOUR_PX = 56;
const PRI = {
  3: { label: "高", color: "#ff6b5a" },
  2: { label: "中", color: "#4a90e2" },
  1: { label: "低", color: "#8e8e93" },
};

let state = load();
let priority = 2;

function load() {
  const empty = { tasks: [], fixed: [], imported: [] };
  try {
    return { ...empty, ...JSON.parse(localStorage.getItem(KEY)) };
  } catch {
    return empty;
  }
}

const save = () => localStorage.setItem(KEY, JSON.stringify(state));
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmt = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
const fmtDur = (m) => (m >= 60 ? `${Math.floor(m / 60)} 小时${m % 60 ? ` ${m % 60} 分` : ""}` : `${m} 分钟`);
const toMin = (hhmm) => {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
};
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const todayStr = () => ymdOf(new Date());

// 今天被占用的时段：手动固定时段 + 导入日历里的当天事件
function todayBusy() {
  const today = todayStr();
  return [
    ...state.fixed.map((f) => ({ start: f.start, end: f.end, name: f.name, kind: "fixed" })),
    ...state.imported
      .filter((e) => e.date === today)
      .map((e) => ({ start: e.start, end: e.end, name: e.name, kind: "cal" })),
  ];
}

function plan() {
  const now = new Date();
  const nowMin = now.getHours() * 60 + now.getMinutes();
  return schedule(state.tasks, todayBusy(), { dayStart: DAY_START, dayEnd: DAY_END, nowMin });
}

function render() {
  const { placed, unplaced } = plan();
  renderHeader(placed);
  renderTimeline(placed, todayBusy());
  $("unplacedCard").hidden = unplaced.length === 0;
  $("unplaced").innerHTML = unplaced
    .map((t) => `<li class="unplaced"><span class="grow">${esc(t.name)}</span><span class="meta">${fmtDur(t.minutes)}</span></li>`)
    .join("");
  renderTasks();
  renderFixed();
  renderImported();
}

function renderHeader(placed) {
  $("date").textContent = new Date().toLocaleDateString("zh-CN", { month: "long", day: "numeric", weekday: "long" });
  const total = state.tasks.reduce((s, t) => s + t.minutes, 0);
  const planned = placed.reduce((s, t) => s + t.minutes, 0);
  $("stats").textContent = `待办 ${state.tasks.length} 项 · 共 ${fmtDur(total)} · 今日已排 ${fmtDur(planned)}`;
}

function renderTimeline(placed, busy) {
  const blocks = [
    ...busy.map((b) => ({ ...b, cls: b.kind })),
    ...placed.map((t) => ({ start: t.start, end: t.end, name: t.name, cls: "task", color: PRI[t.priority].color })),
  ];
  const el = $("timeline");
  if (!blocks.length) {
    el.style.height = "auto";
    el.innerHTML = `<p class="empty">添加待办后，这里会出现今天的安排</p>`;
    return;
  }
  let lo = DAY_START;
  let hi = DAY_END;
  for (const b of blocks) {
    lo = Math.min(lo, Math.floor(b.start / 60) * 60);
    hi = Math.max(hi, Math.ceil(b.end / 60) * 60);
  }
  const y = (m) => ((m - lo) / 60) * HOUR_PX;
  let html = "";
  for (let t = lo; t <= hi; t += 60) {
    html += `<div class="hline" style="top:${y(t)}px"><span>${fmt(t)}</span></div>`;
  }
  html += blocks
    .map((b) => {
      const top = y(b.start);
      const height = Math.max(26, y(b.end) - top - 3);
      const color = b.color ? `--c:${b.color};` : "";
      return `<div class="block ${b.cls}" style="top:${top}px;height:${height}px;${color}">
        <b>${esc(b.name)}</b><small>${fmt(b.start)}–${fmt(b.end)}</small></div>`;
    })
    .join("");
  el.style.height = `${y(hi)}px`;
  el.innerHTML = html;
}

function renderTasks() {
  $("taskList").innerHTML = state.tasks.length
    ? state.tasks
        .map((t) => `<li><i class="dot" style="background:${PRI[t.priority].color}"></i>
          <span class="grow">${esc(t.name)}</span><span class="meta">${fmtDur(t.minutes)}</span>
          <button class="del" data-kind="tasks" data-id="${t.id}" aria-label="删除">✕</button></li>`)
        .join("")
    : `<li class="empty">还没有待办</li>`;
}

function renderFixed() {
  $("fixedList").innerHTML = state.fixed.length
    ? state.fixed
        .map((f) => `<li><span class="grow">${esc(f.name)}</span><span class="meta">${fmt(f.start)}–${fmt(f.end)}</span>
          <button class="del" data-kind="fixed" data-id="${f.id}" aria-label="删除">✕</button></li>`)
        .join("")
    : `<li class="empty">没有固定时段</li>`;
}

function renderImported() {
  const today = todayStr();
  const items = state.imported.filter((e) => e.date === today);
  $("calList").innerHTML = items.length
    ? items.map((e) => `<li><span class="grow">${esc(e.name)}</span><span class="meta">${fmt(e.start)}–${fmt(e.end)}</span></li>`).join("")
    : `<li class="empty">今天没有导入的日历事件</li>`;
}

$("name").onkeydown = (e) => {
  if (e.key === "Enter") $("addTask").click();
};

document.querySelectorAll(".chip").forEach((c) => {
  c.onclick = () => ($("minutes").value = c.dataset.m);
});

document.querySelectorAll(".seg button").forEach((b) => {
  b.onclick = () => {
    priority = Number(b.dataset.p);
    document.querySelectorAll(".seg button").forEach((x) => x.classList.toggle("on", x === b));
  };
});

$("addTask").onclick = () => {
  const name = $("name").value.trim();
  const minutes = parseInt($("minutes").value, 10);
  if (!name || !(minutes > 0)) return alert("请填写事项名称和正确的分钟数");
  state.tasks.push({ id: uid(), name, minutes, priority });
  $("name").value = "";
  save();
  render();
};

$("addFixed").onclick = () => {
  const name = $("fixName").value.trim() || "固定时段";
  const start = toMin($("fixStart").value);
  const end = toMin($("fixEnd").value);
  if (!(end > start)) return alert("结束时间需晚于开始时间");
  state.fixed.push({ id: uid(), name, start, end });
  $("fixName").value = "";
  save();
  render();
};

document.body.addEventListener("click", (e) => {
  const btn = e.target.closest("button.del");
  if (!btn) return;
  const key = btn.dataset.kind;
  state[key] = state[key].filter((x) => x.id !== btn.dataset.id);
  save();
  render();
});

$("export").onclick = () => {
  const { placed } = plan();
  const items = [
    ...todayBusy().filter((b) => b.kind === "fixed"),
    ...placed.map((t) => ({ name: t.name, start: t.start, end: t.end })),
  ];
  if (!items.length) return alert("今天还没有安排可导出");
  const blob = new Blob([buildICS(items, todayStr())], { type: "text/calendar;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `schedule-${todayStr()}.ics`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
};

$("icsFile").onchange = async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  const events = parseICS(await file.text());
  const today = todayStr();
  state.imported = events.filter((x) => x.date >= today);
  save();
  render();
  const n = state.imported.filter((x) => x.date === today).length;
  alert(`已导入 ${events.length} 个事件，其中今天 ${n} 个`);
};

$("clearCal").onclick = () => {
  state.imported = [];
  save();
  render();
};

$("clear").onclick = () => {
  if (!confirm("清空所有待办、固定时段和导入的日历？")) return;
  state = { tasks: [], fixed: [], imported: [] };
  save();
  render();
};

render();
setInterval(render, 60 * 1000);
