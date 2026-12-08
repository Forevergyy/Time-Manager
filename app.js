// 界面逻辑：数据存 localStorage。任何改动都会对所选日期整体重排。
const KEY = "timeManager.v3";
const OLD_KEY = "timeManager.v2";
const DAY_START = 9 * 60;
const DAY_END = 22 * 60;
const HOUR_PX = 56;
const PRI = {
  3: { label: "高", color: "#ff6b5a" },
  2: { label: "中", color: "#4a90e2" },
  1: { label: "低", color: "#8e8e93" },
};
// 展示顺序周一到周日，对应 Date.getDay() 的取值
const WEEK = [
  { label: "一", dow: 1 }, { label: "二", dow: 2 }, { label: "三", dow: 3 }, { label: "四", dow: 4 },
  { label: "五", dow: 5 }, { label: "六", dow: 6 }, { label: "日", dow: 0 },
];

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
const parseYmd = (s) => {
  const [y, m, d] = s.split("-").map(Number);
  return new Date(y, m - 1, d);
};
const addDays = (s, n) => {
  const d = parseYmd(s);
  d.setDate(d.getDate() + n);
  return ymdOf(d);
};

let state = load();
let viewDate = todayStr();
let priority = 2;
let fixMode = "week"; // week = 按星期重复；date = 仅所选日期
let fixDays = new Set([1, 2, 3, 4, 5, 6, 0]);

function load() {
  const empty = { tasks: [], fixed: [], imported: [] };
  try {
    const cur = localStorage.getItem(KEY);
    if (cur) return { ...empty, ...JSON.parse(cur) };
    const old = JSON.parse(localStorage.getItem(OLD_KEY));
    if (old) {
      // 从 v2 迁移：待办归到今天，固定时段视为每天重复
      return {
        tasks: (old.tasks || []).map((t) => ({ ...t, date: todayStr() })),
        fixed: (old.fixed || []).map((f) => ({ ...f, days: null, date: null })),
        imported: old.imported || [],
      };
    }
  } catch {}
  return empty;
}

const save = () => localStorage.setItem(KEY, JSON.stringify(state));

function dayBusy(date) {
  return [
    ...state.fixed
      .filter((f) => fixedAppliesOn(f, date))
      .map((f) => ({ start: f.start, end: f.end, name: f.name, kind: "fixed" })),
    ...state.imported
      .filter((e) => e.date === date)
      .map((e) => ({ start: e.start, end: e.end, name: e.name, kind: "cal" })),
  ];
}

const dayTasks = (date) => state.tasks.filter((t) => (t.date || todayStr()) === date);

function plan(date) {
  const nowMin = date === todayStr() ? new Date().getHours() * 60 + new Date().getMinutes() : 0;
  return schedule(dayTasks(date), dayBusy(date), { dayStart: DAY_START, dayEnd: DAY_END, nowMin });
}

function render() {
  const { placed, unplaced } = plan(viewDate);
  renderDays();
  renderHeader(placed);
  renderTimeline(placed, dayBusy(viewDate));
  $("unplacedCard").hidden = unplaced.length === 0;
  $("unplaced").innerHTML = unplaced
    .map((t) => `<li class="unplaced"><span class="grow">${esc(t.name)}</span><span class="meta">${fmtDur(t.minutes)}</span>
      <button class="link mv" data-id="${t.id}">移到次日</button></li>`)
    .join("");
  renderTasks();
  renderWeekChips();
  renderFixed();
  renderImported();
}

function renderDays() {
  const today = todayStr();
  let html = "";
  for (let i = 0; i < 7; i++) {
    const d = addDays(today, i);
    const dt = parseYmd(d);
    const label = i === 0 ? "今天" : "周" + "日一二三四五六"[dt.getDay()];
    const n = dayTasks(d).length;
    html += `<button class="day${d === viewDate ? " on" : ""}" data-d="${d}"><small>${label}</small><b>${dt.getDate()}</b>${n ? `<i></i>` : ""}</button>`;
  }
  $("days").innerHTML = html;
}

function renderHeader(placed) {
  $("date").textContent = parseYmd(viewDate).toLocaleDateString("zh-CN", { month: "long", day: "numeric", weekday: "long" });
  const list = dayTasks(viewDate);
  const total = list.reduce((s, t) => s + t.minutes, 0);
  const planned = placed.reduce((s, t) => s + (t.end - t.start), 0);
  $("stats").textContent = `待办 ${list.length} 项 · 共 ${fmtDur(total)} · 已排 ${fmtDur(planned)}`;
  $("addTarget").textContent = `将添加到 ${parseYmd(viewDate).getMonth() + 1} 月 ${parseYmd(viewDate).getDate()} 日`;
}

function renderTimeline(placed, busy) {
  const blocks = [
    ...busy.map((b) => ({ ...b, cls: b.kind })),
    ...placed.map((t) => ({
      start: t.start, end: t.end, cls: "task", color: PRI[t.priority].color,
      name: t.parts > 1 ? `${t.name}（${t.part}/${t.parts}）` : t.name,
    })),
  ];
  const el = $("timeline");
  if (!blocks.length) {
    el.style.height = "auto";
    el.innerHTML = `<p class="empty">这一天还没有安排，添加待办试试</p>`;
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
  for (let t = lo; t <= hi; t += 60) html += `<div class="hline" style="top:${y(t)}px"><span>${fmt(t)}</span></div>`;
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
  const list = dayTasks(viewDate);
  $("taskList").innerHTML = list.length
    ? list
        .map((t) => `<li><i class="dot" style="background:${PRI[t.priority].color}"></i>
          <span class="grow">${esc(t.name)}</span><span class="meta">${fmtDur(t.minutes)}</span>
          <button class="del" data-kind="tasks" data-id="${t.id}" aria-label="删除">✕</button></li>`)
        .join("")
    : `<li class="empty">这一天还没有待办</li>`;
}

function renderWeekChips() {
  $("weekChips").hidden = fixMode !== "week";
  $("weekChips").innerHTML = WEEK.map(
    (w) => `<button class="wk${fixDays.has(w.dow) ? " on" : ""}" data-dow="${w.dow}">${w.label}</button>`
  ).join("");
}

function fixedLabel(f) {
  if (f.date) return `${parseYmd(f.date).getMonth() + 1}/${parseYmd(f.date).getDate()} 仅当天`;
  if (!f.days || f.days.length === 0 || f.days.length === 7) return "每天";
  return "周" + WEEK.filter((w) => f.days.includes(w.dow)).map((w) => w.label).join("");
}

function renderFixed() {
  const today = todayStr();
  // 已过期的“仅当天”条目自动隐藏
  const list = state.fixed.filter((f) => !f.date || f.date >= today);
  $("fixedList").innerHTML = list.length
    ? list
        .map((f) => `<li><span class="grow">${esc(f.name)}<br><small class="meta">${fixedLabel(f)}</small></span>
          <span class="meta">${fmt(f.start)}–${fmt(f.end)}</span>
          <button class="del" data-kind="fixed" data-id="${f.id}" aria-label="删除">✕</button></li>`)
        .join("")
    : `<li class="empty">没有固定时段</li>`;
}

function renderImported() {
  const items = state.imported.filter((e) => e.date === viewDate);
  $("calList").innerHTML = items.length
    ? items.map((e) => `<li><span class="grow">${esc(e.name)}</span><span class="meta">${fmt(e.start)}–${fmt(e.end)}</span></li>`).join("")
    : `<li class="empty">这一天没有导入的日历事件</li>`;
}

$("days").onclick = (e) => {
  const b = e.target.closest(".day");
  if (!b) return;
  viewDate = b.dataset.d;
  render();
};

$("name").onkeydown = (e) => {
  if (e.key === "Enter") $("addTask").click();
};

document.querySelectorAll(".chip").forEach((c) => {
  c.onclick = () => ($("minutes").value = c.dataset.m);
});

document.querySelectorAll("#priSeg button").forEach((b) => {
  b.onclick = () => {
    priority = Number(b.dataset.p);
    document.querySelectorAll("#priSeg button").forEach((x) => x.classList.toggle("on", x === b));
  };
});

document.querySelectorAll("#fixSeg button").forEach((b) => {
  b.onclick = () => {
    fixMode = b.dataset.m;
    document.querySelectorAll("#fixSeg button").forEach((x) => x.classList.toggle("on", x === b));
    renderWeekChips();
  };
});

$("weekChips").onclick = (e) => {
  const b = e.target.closest(".wk");
  if (!b) return;
  const dow = Number(b.dataset.dow);
  fixDays.has(dow) ? fixDays.delete(dow) : fixDays.add(dow);
  renderWeekChips();
};

$("addTask").onclick = () => {
  const name = $("name").value.trim();
  const minutes = parseInt($("minutes").value, 10);
  if (!name || !(minutes > 0)) return alert("请填写事项名称和正确的分钟数");
  state.tasks.push({ id: uid(), name, minutes, priority, date: viewDate });
  $("name").value = "";
  save();
  render();
};

$("addFixed").onclick = () => {
  const name = $("fixName").value.trim() || "固定时段";
  const start = toMin($("fixStart").value);
  const end = toMin($("fixEnd").value);
  if (!(end > start)) return alert("结束时间需晚于开始时间");
  if (fixMode === "week" && fixDays.size === 0) return alert("请至少选择一个星期几");
  state.fixed.push({
    id: uid(), name, start, end,
    days: fixMode === "week" ? [...fixDays] : null,
    date: fixMode === "date" ? viewDate : null,
  });
  $("fixName").value = "";
  save();
  render();
};

document.body.addEventListener("click", (e) => {
  const del = e.target.closest("button.del");
  if (del) {
    state[del.dataset.kind] = state[del.dataset.kind].filter((x) => x.id !== del.dataset.id);
    save();
    render();
    return;
  }
  const mv = e.target.closest("button.mv");
  if (mv) {
    const t = state.tasks.find((x) => x.id === mv.dataset.id);
    if (t) t.date = addDays(t.date || todayStr(), 1);
    save();
    render();
  }
});

$("export").onclick = () => {
  const { placed } = plan(viewDate);
  const items = [
    ...dayBusy(viewDate).filter((b) => b.kind === "fixed"),
    ...placed.map((t) => ({
      name: t.parts > 1 ? `${t.name}（${t.part}/${t.parts}）` : t.name, start: t.start, end: t.end,
    })),
  ];
  if (!items.length) return alert("这一天还没有安排可导出");
  const blob = new Blob([buildICS(items, viewDate)], { type: "text/calendar;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `schedule-${viewDate}.ics`;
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
  alert(`已导入 ${events.length} 个事件，其中所选日期 ${state.imported.filter((x) => x.date === viewDate).length} 个`);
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
setInterval(() => {
  // 跨天后，把已过去的日期切回今天
  if (viewDate < todayStr()) viewDate = todayStr();
  render();
}, 60 * 1000);
