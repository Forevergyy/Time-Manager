// 界面控制器：状态、视图、交互、拖拽、提醒、导入导出。
// 依赖 state.js（数据层）、scheduler.js（排期）、ics.js（日历）。

const $ = (id) => document.getElementById(id);
const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmt = (m) => {
  const mm = ((Math.round(m) % 1440) + 1440) % 1440;
  if (STATE?.settings?.timeFormat === "12h") {
    const h = Math.floor(mm / 60);
    const ap = h < 12 ? "AM" : "PM";
    const h12 = h % 12 === 0 ? 12 : h % 12;
    return `${h12}:${String(mm % 60).padStart(2, "0")} ${ap}`;
  }
  return `${String(Math.floor(mm / 60)).padStart(2, "0")}:${String(mm % 60).padStart(2, "0")}`;
};
const fmtDur = (m) => (m >= 60 ? `${Math.floor(m / 60)} 小时${m % 60 ? ` ${m % 60} 分` : ""}` : `${m} 分钟`);
const toMin = (hhmm) => {
  if (!hhmm) return 0;
  const [h, m] = hhmm.split(":").map(Number);
  return (h || 0) * 60 + (m || 0);
};
const fromMin = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
// <input type="time"> 不接受 24:00，用 23:59 表示当天结束
const fromMinInput = (m) => (m >= 1440 ? "23:59" : fromMin(m));
const todayStr = () => ymdLocal();
const nowMinutes = () => {
  const d = new Date();
  return d.getHours() * 60 + d.getMinutes();
};
const HOUR_PX = 64;
const PRI = {
  3: { label: "高", color: "var(--high)" },
  2: { label: "中", color: "var(--medium)" },
  1: { label: "低", color: "var(--low)" },
};
const PREF_LABEL = { morning: "上午", afternoon: "下午", evening: "晚上" };
const ENERGY_LABEL = { high: "高能量", medium: "中能量", low: "低能量" };
const WEEK_SHORT = ["日", "一", "二", "三", "四", "五", "六"];

let STATE = null;
let viewDate = todayStr();
let viewMode = "day";
let planCache = null;
let dayPlanCache = new Map();
let fixMode = "week";
let fixDays = new Set([1, 2, 3, 4, 5]);
let editTask = null;
let editSubtasks = [];
let workDraft = null;
let drag = null;
let toastTimer = null;
let lastTimelineDate = null;

// ---------- 初始化 ----------

init();

async function init() {
  STATE = await loadState();
  viewDate = todayStr();
  bindEvents();
  applyTheme();
  render();
  refreshStaleSubscriptions();
  setInterval(() => {
    checkReminders();
    if (viewDate < todayStr()) viewDate = todayStr();
    if (!document.querySelector("dialog[open]") && !drag) render();
  }, 60000);
  if ("Notification" in window && Notification.permission === "default" && STATE.settings.notify) requestNotify();
}

function persist() {
  saveState(STATE);
}

function invalidate() {
  planCache = null;
  dayPlanCache.clear();
}

function commit() {
  invalidate();
  persist();
  render();
}

// ---------- 计划 ----------

function busyFor(date) {
  const out = [];
  for (const f of STATE.fixed) {
    if (fixedAppliesOn(f, date)) out.push({ start: f.start, end: f.end, name: f.name, kind: "fixed" });
  }
  for (const e of STATE.imported) {
    if (e.date === date) out.push({ start: e.start, end: e.end, name: e.name, kind: "cal" });
  }
  for (const s of STATE.subscriptions) {
    for (const e of s.events) {
      if (e.date === date) out.push({ start: e.start, end: e.end, name: e.name, kind: "cal" });
    }
  }
  return out;
}

function getPlan() {
  if (planCache) return planCache;
  const start = todayStr();
  const days = STATE.settings.horizon || 1;
  const res = scheduleRange({
    startDate: start,
    days,
    tasks: STATE.tasks,
    busyByDate: busyFor,
    settings: STATE.settings,
    now: { date: start, minutes: nowMinutes() },
    overrides: STATE.overrides,
    previous: STATE.settings.reschedule === "stable" ? STATE.previous : {},
  });
  const prev = {};
  for (const [d, day] of Object.entries(res.byDate)) {
    for (const p of day.placed) prev[p.occKey] = { date: d, start: p.start };
  }
  STATE.previous = prev;
  planCache = res;
  return res;
}

function dayPlan(date) {
  if (dayPlanCache.has(date)) return dayPlanCache.get(date);
  const start = todayStr();
  const days = STATE.settings.horizon || 1;
  const end = addDays(start, days - 1);
  let result;
  if (date >= start && date <= end) {
    result = getPlan().byDate[date] || { placed: [], capacity: 0, planned: 0, busy: 0 };
  } else {
    const tasks = STATE.tasks.filter(
      (t) => !taskDoneOn(t, date) && (t.repeat ? repeatMatches(t, date) : t.date === date)
    );
    const res = scheduleRange({
      startDate: date,
      days: 1,
      tasks,
      busyByDate: busyFor,
      settings: { ...STATE.settings, autoInbox: false },
      now: { date, minutes: date === start ? nowMinutes() : 0 },
      overrides: STATE.overrides,
      previous: {},
    });
    result = res.byDate[date] || { placed: [], capacity: 0, planned: 0, busy: 0 };
  }
  dayPlanCache.set(date, result);
  return result;
}

function taskDoneOn(task, date) {
  if (!task) return false;
  if (task.repeat) return !!(task.doneOn && task.doneOn[date]) || !!(task.skippedOn && task.skippedOn[date]);
  return task.status === "done" || task.status === "skipped";
}

function tasksForDate(date) {
  return STATE.tasks
    .filter((t) => (t.repeat ? repeatMatches(t, date) : t.date === date))
    .slice()
    .sort(
      (a, b) =>
        Number(taskDoneOn(a, date)) - Number(taskDoneOn(b, date)) ||
        (b.priority || 2) - (a.priority || 2) ||
        (a.order || 0) - (b.order || 0) ||
        a.createdAt - b.createdAt
    );
}

function inboxTasks() {
  return STATE.tasks.filter((t) => !t.repeat && !t.date && !taskDoneOn(t, ""));
}

function overdueTasks() {
  const today = todayStr();
  return STATE.tasks.filter((t) => !t.repeat && t.date && t.date < today && !taskDoneOn(t, t.date));
}

// ---------- 渲染 ----------

function render() {
  const title = $("viewTitle");
  const label = $("dateLabel");
  document.querySelectorAll("[data-nav]").forEach((b) => b.classList.toggle("on", b.dataset.nav === viewMode));
  document.querySelectorAll("[data-view]").forEach((b) => b.classList.toggle("on", b.dataset.view === viewMode));
  $("dayView").hidden = viewMode !== "day";
  $("weekView").hidden = viewMode !== "week";
  $("monthView").hidden = viewMode !== "month";
  $("inboxView").hidden = viewMode !== "inbox";

  if (viewMode === "day") {
    const d = parseYmd(viewDate);
    label.textContent = d.toLocaleDateString("zh-CN", { month: "long", day: "numeric", weekday: "long" });
    title.textContent = viewDate === todayStr() ? "今天" : d.toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" });
    renderStatsCards();
    renderDay();
  } else if (viewMode === "week") {
    label.textContent = "本周";
    title.textContent = "周视图";
    renderStatsCards();
    renderWeek();
  } else if (viewMode === "month") {
    const d = parseYmd(viewDate);
    label.textContent = `${d.getFullYear()} 年`;
    title.textContent = `${d.getMonth() + 1} 月`;
    renderStatsCards();
    renderMonth();
  } else {
    label.textContent = "未安排的任务";
    title.textContent = "收件箱";
    renderInbox();
  }
  renderSideStats();
}

function rangeStats(start, end) {
  let cap = 0;
  let planned = 0;
  let total = 0;
  let done = 0;
  for (let d = start; d <= end; d = addDays(d, 1)) {
    const day = dayPlan(d);
    cap += day.capacity || 0;
    planned += day.planned || 0;
    const list = tasksForDate(d);
    total += list.length;
    done += list.filter((t) => taskDoneOn(t, d)).length;
  }
  return { cap: Math.round(cap), planned: Math.round(planned), total, done };
}

function renderStatsCards() {
  let start = viewDate;
  let end = viewDate;
  let label = "今日";
  if (viewMode === "week") {
    start = weekStartDate(viewDate);
    end = addDays(start, 6);
    label = "本周";
  } else if (viewMode === "month") {
    const d = parseYmd(viewDate);
    start = ymdOf(new Date(d.getFullYear(), d.getMonth(), 1));
    end = ymdOf(new Date(d.getFullYear(), d.getMonth() + 1, 0));
    label = "本月";
  } else if (viewMode === "inbox") {
    start = end = todayStr();
  }
  const st = rangeStats(start, end);
  const pct = st.cap ? Math.min(100, Math.round((st.planned / st.cap) * 100)) : 0;
  const unplaced = getPlan().unplaced.length;
  $("stats").innerHTML = `
    <div class="stat"><small>${label}可用</small><b>${fmtDur(st.cap)}</b><div class="sub">工作时段扣除占用</div></div>
    <div class="stat"><small>已安排</small><b>${fmtDur(st.planned)}</b><div class="meter"><i style="width:${pct}%"></i></div></div>
    <div class="stat"><small>完成进度</small><b>${st.done} / ${st.total}</b><div class="sub">${st.total ? Math.round((st.done / st.total) * 100) : 0}% 已完成</div></div>
    <div class="stat"><small>未排下</small><b>${unplaced}</b><div class="sub">${unplaced ? "在右侧「未排下」查看" : "全部任务都有位置"}</div></div>`;
}

function renderSideStats() {
  const day = dayPlan(todayStr());
  const inbox = inboxTasks().length + overdueTasks().length;
  $("inboxCount").textContent = inbox || "";
  $("sideStats").innerHTML = `
    <div class="side-stat"><span>今日已排</span><b>${fmtDur(Math.round(day.planned || 0))}</b></div>
    <div class="side-stat"><span>可用容量</span><b>${fmtDur(Math.round(day.capacity || 0))}</b></div>
    <div class="side-stat"><span>收件箱/逾期</span><b>${inbox}</b></div>`;
}

function renderDay() {
  renderDayStrip();
  const day = dayPlan(viewDate);
  renderTimeline(viewDate);
  renderTaskList();
  renderTray();
  renderUnplaced();
  renderFixed();
  $("taskCount").textContent = `${tasksForDate(viewDate).length} 项`;
}

function renderDayStrip() {
  const today = todayStr();
  let html = "";
  for (let i = 0; i < 7; i++) {
    const d = addDays(today, i);
    const dt = parseYmd(d);
    const count = tasksForDate(d).length;
    html += `<button class="daybtn${d === viewDate ? " on" : ""}${d === today ? " today" : ""}" data-day="${d}">
      <small>${i === 0 ? "今天" : "周" + WEEK_SHORT[dt.getDay()]}</small>
      <b>${dt.getDate()}</b>
      ${count ? `<span class="dot"></span>` : `<span style="height:5px"></span>`}
    </button>`;
  }
  $("dayStrip").innerHTML = html;
}

function renderTimeline(date) {
  const day = dayPlan(date);
  const busy = busyFor(date);
  const blocks = [
    ...busy.map((b) => ({ ...b, cls: b.kind === "cal" ? "cal" : "fixed" })),
    ...day.placed.map((p) => ({ ...p, cls: "task" })),
  ];
  let lo = 8 * 60;
  let hi = 22 * 60;
  for (const b of blocks) {
    lo = Math.min(lo, Math.floor(b.start / 60) * 60);
    hi = Math.max(hi, Math.ceil(b.end / 60) * 60);
  }
  lo = Math.max(0, lo);
  hi = Math.min(1440, hi);
  const y = (m) => ((m - lo) / 60) * HOUR_PX;
  let html = "";
  for (let t = lo; t <= hi; t += 60) {
    html += `<div class="hline${t % 120 ? " minor" : ""}" style="top:${y(t)}px"><span>${fmt(t)}</span></div>`;
  }
  if (date === todayStr()) {
    const n = nowMinutes();
    if (n >= lo && n <= hi) html += `<div class="nowline" style="top:${y(n)}px"></div>`;
  }
  html += blocks
    .map((b) => {
      const top = y(b.start);
      const h = Math.max(26, y(b.end) - top - 2);
      if (b.cls === "task") {
        const color = PRI[b.priority]?.color || "var(--accent)";
        const done = taskDoneOn(b, date);
        const part = b.parts > 1 ? `<span class="tag">${b.part}/${b.parts}</span>` : "";
        const lock = STATE.overrides[b.occKey] || STATE.overrides[b.id] ? `<span class="tag">手动</span>` : "";
        return `<div class="block task${done ? " done" : ""}" data-task-id="${esc(b.id)}" data-occ="${esc(b.occKey)}"
          data-start="${b.start}" data-end="${b.end}" data-date="${date}"
          style="top:${top}px;height:${h}px;--c:${color}">
          <b>${esc(b.name)}${part}${lock}</b><small>${fmt(b.start)}–${fmt(b.end)}</small>
          <span class="resize" title="拖动调整结束时间"></span></div>`;
      }
      return `<div class="block ${b.cls}" style="top:${top}px;height:${h}px" title="${esc(b.name)}">
        <b>${esc(b.name)}</b><small>${fmt(b.start)}–${fmt(b.end)}</small></div>`;
    })
    .join("");
  if (!blocks.length) html += `<p class="empty">这一天还没有安排，点右上角「新任务」或快速添加</p>`;
  const tl = $("timeline");
  tl.innerHTML = html;
  tl.style.height = `${Math.max(320, y(hi))}px`;
  tl.dataset.lo = lo;
  tl.dataset.hi = hi;
  tl.dataset.date = date;

  // 切换日期时把时间线滚到“现在”或顶部，避免打开只看到清晨
  if (lastTimelineDate !== date) {
    lastTimelineDate = date;
    const scroller = tl.closest(".timeline-scroll");
    if (scroller) scroller.scrollTop = date === todayStr() ? Math.max(0, y(nowMinutes()) - 90) : 0;
  }
}

function taskMeta(task, date) {
  const chips = [];
  chips.push(`<span class="chip">${fmtDur(task.minutes)}</span>`);
  if (task.project) chips.push(`<span class="chip">@${esc(task.project)}</span>`);
  if (task.repeat) {
    const label = task.repeat.freq === "daily" ? "每天" : task.repeat.freq === "weekdays" ? "工作日" : "每周";
    chips.push(`<span class="chip ok">↻ ${label}</span>`);
  }
  if (task.pref) chips.push(`<span class="chip">${PREF_LABEL[task.pref]}</span>`);
  if (task.energy) chips.push(`<span class="chip">${ENERGY_LABEL[task.energy]}</span>`);
  if (task.due) {
    const due = new Date(task.due);
    const late = !isNaN(due) && due < new Date();
    chips.push(`<span class="chip ${late ? "warn" : ""}">截止 ${isNaN(due) ? task.due : due.toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}${task.dueHard ? " · 硬" : ""}</span>`);
  }
  if (task.deps && task.deps.after && task.deps.after.length) chips.push(`<span class="chip">前置 ${task.deps.after.length}</span>`);
  return chips.join("");
}

function renderTaskList() {
  const date = viewDate;
  const list = tasksForDate(date);
  const placed = dayPlan(date).placed;
  $("taskList").innerHTML = list.length
    ? list
        .map((t) => {
          const done = taskDoneOn(t, date);
          const mine = placed.filter((p) => p.id === t.id);
          let when = mine.length ? mine.map((p) => `${fmt(p.start)}`).join(" / ") : "";
          let whenLabel = "已排";
          if (!when && !t.repeat) {
            for (const [d, day] of Object.entries(getPlan().byDate)) {
              const p = day.placed.find((x) => x.id === t.id);
              if (p) {
                when = `${d.slice(5)} ${fmt(p.start)}`;
                whenLabel = "排入";
                break;
              }
            }
          }
          const subDone = t.subtasks.filter((s) => s.done).length;
          const subPct = t.subtasks.length ? Math.round((subDone / t.subtasks.length) * 100) : 0;
          return `<li class="task-row${done ? " done" : ""}" data-task-id="${esc(t.id)}" draggable="true">
            <button class="checkbox${done ? " on" : ""}" data-act="done" title="完成">✓</button>
            <span class="dot" style="background:${PRI[t.priority]?.color || "var(--low)"}"></span>
            <span class="item-main">
              <b>${esc(t.name)}</b>
              <span class="chips">${taskMeta(t, date)}${when ? `<span class="chip ok">${whenLabel} ${when}</span>` : ""}${t.postponed ? `<span class="chip">顺延 ${t.postponed} 次</span>` : ""}</span>
              ${t.subtasks.length ? `<div class="progress"><i style="width:${subPct}%"></i></div>` : ""}
            </span>
            <span class="item-actions">
              <button data-act="edit" title="编辑">✎</button>
              <button data-act="postpone" title="${t.repeat ? "跳过这次" : "顺延一天"}">→</button>
            </span>
          </li>`;
        })
        .join("")
    : `<li class="empty">这一天还没有待办</li>`;
}

function renderTray() {
  const inbox = inboxTasks();
  const overdue = overdueTasks();
  const unplaced = getPlan().unplaced.filter((u) => u.date === viewDate || u.date == null);
  const assigned = getPlan().assigned || {};
  const rows = [];
  const seen = new Set();
  const push = (row) => {
    if (!row.task || seen.has(row.task.id)) return;
    seen.add(row.task.id);
    rows.push(row);
  };

  for (const t of overdue) {
    const late = diffDays(todayStr(), t.date);
    push({ task: t, kind: "逾期", extra: `逾期 ${late} 天`, date: t.date });
  }
  for (const t of inbox) {
    const when = assigned[t.id];
    push({ task: t, kind: "收件箱", extra: when ? `将排入 ${when.slice(5)}` : "自动排入窗口", date: null });
  }
  for (const u of unplaced) {
    push({ task: u.task, kind: "未排", extra: u.reason || "", date: u.date });
  }

  $("trayList").innerHTML = rows.length
    ? rows
        .map(
          (r) => `<li class="tray-row" data-task-id="${esc(r.task.id)}" draggable="true">
          <span class="dot" style="background:${PRI[r.task.priority]?.color || "var(--low)"}"></span>
          <span class="item-main"><b>${esc(r.task.name)}</b>
            <span class="chips"><span class="chip">${fmtDur(r.task.minutes)}</span><span class="chip ${r.kind === "逾期" ? "warn" : ""}">${r.kind}${r.extra ? " · " + esc(r.extra) : ""}</span></span>
          </span>
          <span class="item-actions">
            <button data-act="today" title="放到今天">今天</button>
            <button data-act="tomorrow" title="放到明天">明天</button>
            <button data-act="edit" title="编辑">✎</button>
          </span>
        </li>`
        )
        .join("")
    : `<li class="empty">收件箱是空的</li>`;
}

function renderUnplaced() {
  const list = getPlan().unplaced.filter((u) => u.date === viewDate || u.date == null);
  $("unplacedCard").hidden = list.length === 0;
  $("unplacedList").innerHTML = list
    .map(
      (u) => `<li class="tray-row" data-task-id="${esc(u.task.id)}">
      <span class="item-main"><b>${esc(u.task.name)}</b>
        <span class="chips"><span class="chip warn">${esc(u.reason)}</span></span></span>
      <span class="item-actions"><button data-act="tomorrow">明天</button><button data-act="edit">✎</button></span>
    </li>`
    )
    .join("");
}

function renderFixed() {
  const today = todayStr();
  const list = STATE.fixed.filter((f) => !f.date || f.date >= today);
  $("fixedList").innerHTML = list.length
    ? list
        .map(
          (f) => `<li>
        <span class="dot" style="background:var(--muted)"></span>
        <span class="item-main"><b>${esc(f.name)}</b><small>${fixedLabel(f)}</small></span>
        <span class="chip">${fmt(f.start)}–${fmt(f.end)}</span>
        <span class="item-actions"><button data-act="del-fixed" data-id="${esc(f.id)}">✕</button></span>
      </li>`
        )
        .join("")
    : `<li class="empty">没有固定时段</li>`;
  $("fixDays").innerHTML =
    fixMode === "week"
      ? WEEK.map((w) => `<button class="${fixDays.has(w.dow) ? "on" : ""}" data-fixdow="${w.dow}">${w.label}</button>`).join("")
      : "";
  $("fixDays").style.display = fixMode === "week" ? "flex" : "none";
  document.querySelectorAll("#fixSeg button").forEach((b) => b.classList.toggle("on", b.dataset.mode === fixMode));
}

function fixedLabel(f) {
  if (f.date) {
    const d = parseYmd(f.date);
    return `${d.getMonth() + 1}/${d.getDate()} 仅当天`;
  }
  if (!f.days || f.days.length === 0 || f.days.length === 7) return "每天";
  return "周" + WEEK.filter((w) => f.days.includes(w.dow)).map((w) => w.label).join("");
}

function renderWeek() {
  const start = weekStartDate(viewDate);
  let html = `<div class="week-grid">`;
  for (let i = 0; i < 7; i++) {
    const d = addDays(start, i);
    const day = dayPlan(d);
    const dt = parseYmd(d);
    const items = [
      ...busyFor(d).map((b) => ({ ...b, cls: b.kind })),
      ...day.placed.map((p) => ({ ...p, cls: "task" })),
    ].sort((a, b) => a.start - b.start);
    html += `<div class="week-col${d === todayStr() ? " today" : ""}" data-drop-date="${d}">
      <header data-open-day="${d}"><small>周${WEEK_SHORT[dt.getDay()]}</small><b>${dt.getDate()}</b></header>
      ${items.length ? items.slice(0, 12).map((it) => {
        if (it.cls === "task") {
          return `<button class="week-item" draggable="true" data-task-id="${esc(it.id)}" style="--c:${PRI[it.priority]?.color || "var(--accent)"}">
            <small>${fmt(it.start)}</small><b>${esc(it.name)}</b></button>`;
        }
        return `<div class="week-item" style="--c:var(--muted)"><small>${fmt(it.start)}–${fmt(it.end)}</small><b>${esc(it.name)}</b></div>`;
      }).join("") : `<p class="week-empty">空</p>`}
    </div>`;
  }
  html += `</div>`;
  $("weekView").innerHTML = html;
}

function weekStartDate(date) {
  const d = parseYmd(date);
  const ws = STATE.settings.weekStart;
  const diff = (d.getDay() - ws + 7) % 7;
  d.setDate(d.getDate() - diff);
  return ymdOf(d);
}

function renderMonth() {
  const base = parseYmd(viewDate);
  const first = new Date(base.getFullYear(), base.getMonth(), 1);
  const start = new Date(first);
  const ws = STATE.settings.weekStart;
  start.setDate(start.getDate() - ((start.getDay() - ws + 7) % 7));
  const headers = [];
  for (let i = 0; i < 7; i++) headers.push(`<span>${WEEK_SHORT[(ws + i) % 7]}</span>`);
  let cells = "";
  for (let i = 0; i < 42; i++) {
    const d = new Date(start);
    d.setDate(d.getDate() + i);
    const ds = ymdOf(d);
    const other = d.getMonth() !== base.getMonth();
    const day = dayPlan(ds);
    let markers = "";
    if (STATE.settings.monthStyle === "bar") {
      markers = [...day.placed.slice(0, 3)].map((p) => `<span class="m-bar" style="--c:${PRI[p.priority]?.color || "var(--accent)"}">${esc(p.name)}</span>`).join("");
      if (day.placed.length > 3) markers += `<span class="m-more">+${day.placed.length - 3}</span>`;
    } else if (STATE.settings.monthStyle === "count") {
      const n = day.placed.length + busyFor(ds).length;
      if (n) markers = `<span class="m-count">${n} 项</span>`;
    } else {
      markers = `<div class="m-dots">${day.placed.slice(0, 6).map((p) => `<i style="background:${PRI[p.priority]?.color || "var(--accent)"}"></i>`).join("")}
        ${busyFor(ds).slice(0, 3).map(() => `<i style="background:var(--muted);opacity:.5"></i>`).join("")}</div>`;
    }
    cells += `<div class="month-cell${other ? " other" : ""}${ds === todayStr() ? " today" : ""}" data-drop-date="${ds}" data-open-day="${ds}">
      <div class="num"><b>${d.getDate()}</b>${day.placed.length ? `<span>${fmtDur(day.planned)}</span>` : ""}</div>${markers}</div>`;
  }
  $("monthView").innerHTML = `<div class="month-head"><button class="btn ghost small" data-month="-1">‹</button>
    <div class="month-week">${headers.join("")}</div>
    <button class="btn ghost small" data-month="1">›</button></div>
    <div class="month-grid">${cells}</div>`;
}

function renderInbox() {
  const inbox = inboxTasks();
  const overdue = overdueTasks();
  const unplaced = getPlan().unplaced;
  $("inboxView").innerHTML = `<div class="inbox-grid">
    <section class="card"><div class="card-head"><h2>收件箱</h2><span class="hint">${inbox.length} 项</span></div>
      <ul class="list">${inbox.length ? inbox.map((t) => inboxRow(t, "日期留空，自动排入")).join("") : `<li class="empty">没有未安排的任务</li>`}</ul></section>
    <section class="card"><div class="card-head"><h2>逾期</h2><span class="hint">${overdue.length} 项</span></div>
      <ul class="list">${overdue.length ? overdue.map((t) => inboxRow(t, `原定 ${t.date}`)).join("") : `<li class="empty">没有逾期任务</li>`}</ul></section>
    <section class="card" style="grid-column:1/-1"><div class="card-head"><h2>未排下</h2><span class="hint">${unplaced.length} 项</span></div>
      <ul class="list">${unplaced.length ? unplaced.map((u) => inboxRow(u.task, u.reason)).join("") : `<li class="empty">全部都有位置</li>`}</ul></section>
  </div>`;
}

function inboxRow(t, extra) {
  return `<li class="tray-row" data-task-id="${esc(t.id)}" draggable="true">
    <span class="dot" style="background:${PRI[t.priority]?.color || "var(--low)"}"></span>
    <span class="item-main"><b>${esc(t.name)}</b><span class="chips"><span class="chip">${fmtDur(t.minutes)}</span><span class="chip">${esc(extra)}</span></span></span>
    <span class="item-actions"><button data-act="today">今天</button><button data-act="tomorrow">明天</button><button data-act="edit">✎</button></span>
  </li>`;
}

// ---------- 任务编辑 ----------

function openTask(id, presetDate) {
  const existing = id ? STATE.tasks.find((t) => t.id === id) : null;
  editTask = existing ? JSON.parse(JSON.stringify(existing)) : normalizeTask({ name: "", minutes: 30, priority: 2, date: presetDate || viewDate });
  editSubtasks = editTask.subtasks.map((s) => ({ ...s }));
  $("taskDialogTitle").textContent = existing ? "编辑任务" : "新任务";
  $("tName").value = editTask.name === "未命名任务" ? "" : editTask.name;
  $("tNotes").value = editTask.notes || "";
  $("tMinutes").value = editTask.minutes;
  $("tPriority").value = String(editTask.priority);
  $("tDate").value = editTask.date || "";
  $("tDue").value = editTask.due || "";
  $("tDueHard").checked = !!editTask.dueHard;
  $("tProject").value = editTask.project || "";
  $("tTags").value = (editTask.tags || []).join(", ");
  $("tPref").value = editTask.pref || "";
  $("tEnergy").value = editTask.energy || "";
  $("tRepeat").value = editTask.repeat?.freq || "";
  $("tInterval").value = editTask.repeat?.interval || 1;
  $("tUntil").value = editTask.repeat?.until || "";
  $("tRemind").value = editTask.remind ?? STATE.settings.remindBefore;
  $("tLocked").checked = !!editTask.locked;
  $("tStart").value = overrideStart(editTask, editTask.date);
  renderRepeatDays();
  renderSubtaskEditor();
  renderDepsSelect();
  $("taskDialog").showModal();
}

function overrideStart(task, date) {
  if (!date) return "";
  const key = task.repeat ? `${task.id}@${date}` : task.id;
  const ov = STATE.overrides[key];
  return ov && ov.date === date ? fromMin(ov.start) : "";
}

function renderRepeatDays() {
  const freq = $("tRepeat").value;
  const box = $("tWeekDays");
  box.style.display = freq === "weekly" ? "block" : "none";
  if (freq !== "weekly") return;
  const days = editTask.repeat?.days || [];
  box.innerHTML = `<div class="weekchips">${WEEK.map(
    (w) => `<button type="button" class="${days.includes(w.dow) ? "on" : ""}" data-repdow="${w.dow}">${w.label}</button>`
  ).join("")}</div>`;
}

function renderSubtaskEditor() {
  $("tSubtasks").innerHTML = editSubtasks.length
    ? editSubtasks
        .map(
          (s, i) => `<li><button type="button" class="checkbox${s.done ? " on" : ""}" data-subtoggle="${i}">✓</button>
      <span class="item-main"><b>${esc(s.title)}</b></span>
      <span class="item-actions"><button type="button" data-subdel="${i}">✕</button></span></li>`
        )
        .join("")
    : `<li class="empty">没有子任务</li>`;
}

function renderDepsSelect() {
  const others = STATE.tasks
    .filter((t) => t.id !== editTask.id && !t.repeat)
    .sort((a, b) => (a.date || "9999").localeCompare(b.date || "9999") || a.createdAt - b.createdAt);
  const selected = new Set(editTask.deps?.after || []);
  $("tDeps").innerHTML = others
    .map((t) => `<option value="${esc(t.id)}" ${selected.has(t.id) ? "selected" : ""}>${esc(t.name)}${t.date ? ` · ${t.date.slice(5)}` : " · 收件箱"}</option>`)
    .join("");
}

function saveTaskFromDialog() {
  const name = $("tName").value.trim();
  if (!name) return toast("请填写任务名称", true);
  const repeatFreq = $("tRepeat").value;
  let repeat = null;
  if (repeatFreq) {
    const days = [...$("tWeekDays").querySelectorAll("button.on")].map((b) => Number(b.dataset.repdow));
    repeat = {
      freq: repeatFreq,
      interval: Math.max(1, Number($("tInterval").value) || 1),
      days: repeatFreq === "weekly" ? days : [],
      until: $("tUntil").value || null,
    };
  }
  const date = $("tDate").value || null;
  const prevId = editTask.id;
  const task = normalizeTask(
    {
      ...editTask,
      name,
      notes: $("tNotes").value,
      minutes: Number($("tMinutes").value) || 30,
      priority: Number($("tPriority").value),
      date,
      due: $("tDue").value || null,
      dueHard: $("tDueHard").checked,
      project: $("tProject").value.trim(),
      tags: $("tTags").value.split(/[,，]/).map((s) => s.trim()).filter(Boolean),
      pref: $("tPref").value || null,
      energy: $("tEnergy").value || null,
      repeat,
      until: $("tUntil").value || null,
      remind: $("tRemind").value === "" ? null : Number($("tRemind").value),
      locked: $("tLocked").checked,
      subtasks: editSubtasks,
      updatedAt: Date.now(),
    },
    null
  );
  if (repeatFreq === "weekly" && !repeat.days.length) repeat.days = [parseYmd(date || todayStr()).getDay()];

  // 依赖：只被编辑的任务自己保存“前置任务”列表；其它任务的边保持不动
  const selected = [...$("tDeps").selectedOptions].map((o) => o.value);
  task.deps = { before: [], after: selected };

  // 手动开始时间 → override
  for (const key of Object.keys(STATE.overrides)) {
    if (key === task.id || key.startsWith(`${task.id}@`)) delete STATE.overrides[key];
  }
  const startStr = $("tStart").value;
  if (startStr && date) {
    const start = toMin(startStr);
    const key = task.repeat ? `${task.id}@${date}` : task.id;
    STATE.overrides[key] = { date, start, end: start + task.minutes };
    task.locked = true;
  }

  const idx = STATE.tasks.findIndex((t) => t.id === prevId);
  if (idx >= 0) STATE.tasks[idx] = task;
  else STATE.tasks.push(task);
  $("taskDialog").close();
  commit();
  toast("已保存");
}

function deleteCurrentTask() {
  if (!editTask || !STATE.tasks.some((t) => t.id === editTask.id)) {
    $("taskDialog").close();
    return;
  }
  if (!confirm(`删除任务「${editTask.name}」？`)) return;
  STATE.tasks = STATE.tasks.filter((t) => t.id !== editTask.id);
  for (const t of STATE.tasks) {
    t.deps.before = (t.deps.before || []).filter((id) => id !== editTask.id);
    t.deps.after = (t.deps.after || []).filter((id) => id !== editTask.id);
  }
  for (const key of Object.keys(STATE.overrides)) {
    if (key === editTask.id || key.startsWith(`${editTask.id}@`)) delete STATE.overrides[key];
  }
  $("taskDialog").close();
  commit();
}

// ---------- 设置 ----------

function openSettings() {
  const s = STATE.settings;
  $("sBufBefore").value = s.eventBufferBefore;
  $("sBufAfter").value = s.eventBufferAfter;
  $("sGap").value = s.gap;
  $("sStep").value = s.step;
  $("sSplitAllow").checked = s.split.allow;
  $("sSplitAcross").checked = s.split.acrossDays;
  $("sSplitMin").value = s.split.min;
  $("sSplitMax").value = s.split.maxChunk;
  $("sSplitParts").value = s.split.maxParts;
  $("sHorizon").value = s.horizon;
  $("sDayCap").value = s.dayCap;
  $("sAutoInbox").checked = s.autoInbox;
  $("sReschedule").value = s.reschedule;
  $("sEnergyHigh").value = rangeToText(s.energy.high);
  $("sEnergyMedium").value = rangeToText(s.energy.medium);
  $("sEnergyLow").value = rangeToText(s.energy.low);
  $("sTheme").value = s.theme;
  $("sTimeFormat").value = s.timeFormat;
  $("sWeekStart").value = s.weekStart;
  $("sMonthStyle").value = s.monthStyle;
  $("sNotify").checked = s.notify;
  $("sRemindBefore").value = s.remindBefore;
  workDraft = JSON.parse(JSON.stringify(s.work));
  renderWorkEditor();
  renderSubList();
  $("settingsDialog").showModal();
}

function rangeToText(r) {
  return r ? `${fromMin(r[0])}-${fromMin(r[1])}` : "";
}

function textToRange(text, fallback) {
  const m = String(text || "").match(/(\d{1,2}):(\d{2})\s*[-–~至]\s*(\d{1,2}):(\d{2})/);
  if (!m) return fallback.slice();
  const a = Number(m[1]) * 60 + Number(m[2]);
  const b = Number(m[3]) * 60 + Number(m[4]);
  return b > a ? [a, b] : fallback.slice();
}

function renderWorkEditor() {
  $("workEditor").innerHTML = WEEK.map((w) => {
    const segs = workDraft[w.dow] || [];
    return `<div class="work-row" data-day="${w.dow}">
      <b>周${w.label}</b>
      <div class="work-segs">
        ${segs.map((seg, i) => `<span class="work-seg">
          <input type="time" data-i="${i}" data-k="0" value="${fromMinInput(seg[0])}">
          <span>–</span>
          <input type="time" data-i="${i}" data-k="1" value="${fromMinInput(seg[1])}">
          <button type="button" data-del="${i}" title="删除">✕</button>
        </span>`).join("")}
        <button type="button" class="add-seg" data-add="1">＋ 时段</button>
      </div>
    </div>`;
  }).join("");
}

function readWorkDraftFromDom() {
  document.querySelectorAll("#workEditor .work-row").forEach((row) => {
    const day = Number(row.dataset.day);
    const segs = [];
    row.querySelectorAll(".work-seg").forEach((seg) => {
      const a = seg.querySelector('input[data-k="0"]').value;
      const b = seg.querySelector('input[data-k="1"]').value;
      const s = toMin(a);
      const e = toMin(b);
      if (e > s) segs.push([s, e]);
    });
    workDraft[day] = segs.sort((x, y) => x[0] - y[0]);
  });
}

function saveSettingsFromDialog() {
  readWorkDraftFromDom();
  const s = {
    ...STATE.settings,
    work: workDraft,
    eventBufferBefore: Number($("sBufBefore").value) || 0,
    eventBufferAfter: Number($("sBufAfter").value) || 0,
    gap: Number($("sGap").value) || 0,
    step: Number($("sStep").value) || 15,
    split: {
      allow: $("sSplitAllow").checked,
      acrossDays: $("sSplitAcross").checked,
      min: Number($("sSplitMin").value) || 25,
      maxChunk: Number($("sSplitMax").value) || 0,
      maxParts: Number($("sSplitParts").value) || 3,
    },
    horizon: Number($("sHorizon").value) || 1,
    dayCap: Number($("sDayCap").value) || 480,
    autoInbox: $("sAutoInbox").checked,
    reschedule: $("sReschedule").value,
    energy: {
      high: textToRange($("sEnergyHigh").value, STATE.settings.energy.high),
      medium: textToRange($("sEnergyMedium").value, STATE.settings.energy.medium),
      low: textToRange($("sEnergyLow").value, STATE.settings.energy.low),
    },
    theme: $("sTheme").value,
    timeFormat: $("sTimeFormat").value,
    weekStart: Number($("sWeekStart").value),
    monthStyle: $("sMonthStyle").value,
    notify: $("sNotify").checked,
    remindBefore: Number($("sRemindBefore").value) || 0,
  };
  STATE.settings = normalizeSettings(s);
  if (STATE.settings.notify) requestNotify();
  $("settingsDialog").close();
  applyTheme();
  commit();
  toast("设置已保存");
}

// ---------- 日历订阅 ----------

function renderSubList() {
  $("subList").innerHTML = STATE.subscriptions.length
    ? STATE.subscriptions
        .map(
          (s) => `<li data-sub-id="${esc(s.id)}">
        <span class="item-main"><b>${esc(s.name)}</b><small>${esc(s.url)} · ${s.lastSync ? new Date(s.lastSync).toLocaleString("zh-CN") : "未同步"} · ${s.events.length} 个事件</small></span>
        <span class="item-actions"><button data-sub-refresh="${esc(s.id)}">刷新</button><button data-sub-del="${esc(s.id)}">✕</button></span>
      </li>`
        )
        .join("")
    : `<li class="empty">还没有订阅</li>`;
}

async function refreshSubscription(id) {
  const sub = STATE.subscriptions.find((s) => s.id === id);
  if (!sub) return;
  try {
    toast("正在同步日历…");
    const events = await fetchICS(sub.url);
    sub.events = events.map(normalizeImported).filter(Boolean);
    sub.lastSync = Date.now();
    persist();
    invalidate();
    render();
    toast(`已同步 ${events.length} 个事件`);
  } catch (e) {
    toast(`同步失败：${e.message || e}`, true);
  }
}

async function refreshStaleSubscriptions() {
  const now = Date.now();
  const stale = STATE.subscriptions.filter((s) => s.url && now - (s.lastSync || 0) > 6 * 3600 * 1000);
  for (const s of stale) {
    try {
      const events = await fetchICS(s.url);
      s.events = events.map(normalizeImported).filter(Boolean);
      s.lastSync = Date.now();
    } catch {}
  }
  if (stale.length) {
    persist();
    invalidate();
    render();
  }
}

// ---------- 提醒 ----------

function requestNotify() {
  if (!("Notification" in window)) return;
  Notification.requestPermission().catch(() => {});
}

function checkReminders() {
  const date = todayStr();
  const now = nowMinutes();
  const day = dayPlan(date);
  for (const p of day.placed) {
    const before = p.remind == null ? STATE.settings.remindBefore : p.remind;
    if (now < p.start - before || now > p.start + 1) continue;
    const key = `${p.occKey}@${p.start}`;
    if (STATE.notified[key]) continue;
    STATE.notified[key] = true;
    const msg = `${p.name} · ${fmt(p.start)} 开始`;
    toast(msg);
    if (STATE.settings.notify && "Notification" in window && Notification.permission === "granted") {
      try {
        new Notification("日程提醒", { body: msg, tag: key });
      } catch {}
    }
    persist();
  }
  // 清理 2 天前的提醒记录
  const cutoff = addDays(date, -2);
  for (const key of Object.keys(STATE.notified)) {
    const kd = key.split("@")[1];
    if (kd && kd < cutoff) delete STATE.notified[key];
  }
}

// ---------- 快速添加 ----------

function parseQuickAdd(input, baseDate) {
  let text = ` ${input} `;
  const out = { name: "", minutes: 30, priority: 2, project: "", tags: [], date: baseDate, pref: null, due: null, dueHard: false };
  let m;
  if ((m = text.match(/(\d+(?:\.\d+)?)\s*(?:小时|h|hr|hrs)(?:\s*(\d+)\s*(?:分钟|分|m|min))?/i))) {
    out.minutes = Math.round(parseFloat(m[1]) * 60 + (m[2] ? parseInt(m[2], 10) : 0));
    text = text.replace(m[0], " ");
  } else if ((m = text.match(/(\d+)\s*(?:分钟|分|min|m)(?![a-z])/i))) {
    out.minutes = parseInt(m[1], 10);
    text = text.replace(m[0], " ");
  }
  if ((m = text.match(/!\s*(高|中|低|high|mid|low|[123])/i))) {
    const v = m[1].toLowerCase();
    out.priority = /高|high|1/.test(v) ? 3 : /中|mid|2/.test(v) ? 2 : 1;
    text = text.replace(m[0], " ");
  }
  text = text.replace(/@([^\s，,]+)/g, (_, p) => {
    out.project = p;
    return " ";
  });
  text = text.replace(/#([^\s，,]+)/g, (_, t) => {
    out.tags.push(t);
    return " ";
  });
  let dueTime = null;
  if ((m = text.match(/(?:截止\s*)?(\d{1,2})[:：](\d{2})\s*(?:前|之前)/))) {
    dueTime = `${String(m[1]).padStart(2, "0")}:${m[2]}`;
    out.dueHard = true;
    text = text.replace(m[0], " ");
  } else if ((m = text.match(/截止\s*(\d{1,2})[:：](\d{2})/))) {
    dueTime = `${String(m[1]).padStart(2, "0")}:${m[2]}`;
    text = text.replace(m[0], " ");
  }
  const offsets = { 今天: 0, 明天: 1, 后天: 2, 大后天: 3 };
  for (const [word, off] of Object.entries(offsets)) {
    if (text.includes(word)) {
      out.date = addDays(baseDate, off);
      text = text.replace(word, " ");
      break;
    }
  }
  if ((m = text.match(/(下?)\s*周([一二三四五六日天])/))) {
    const target = "日一二三四五六".indexOf(m[2] === "天" ? "日" : m[2]);
    let diff = (target - parseYmd(baseDate).getDay() + 7) % 7;
    if (m[1]) diff = diff === 0 ? 7 : diff + 7;
    out.date = addDays(baseDate, diff);
    text = text.replace(m[0], " ");
  }
  if ((m = text.match(/(\d{4})-(\d{2})-(\d{2})/))) {
    out.date = m[0];
    text = text.replace(m[0], " ");
  } else if ((m = text.match(/(\d{1,2})月(\d{1,2})日?/))) {
    const y = parseYmd(baseDate).getFullYear();
    out.date = `${y}-${String(m[1]).padStart(2, "0")}-${String(m[2]).padStart(2, "0")}`;
    text = text.replace(m[0], " ");
  }
  if (dueTime) out.due = `${out.date}T${dueTime}`;
  if (/上午|早上|早晨/.test(text)) {
    out.pref = "morning";
    text = text.replace(/上午|早上|早晨/g, " ");
  } else if (/下午/.test(text)) {
    out.pref = "afternoon";
    text = text.replace(/下午/g, " ");
  } else if (/晚上|傍晚/.test(text)) {
    out.pref = "evening";
    text = text.replace(/晚上|傍晚/g, " ");
  }
  out.minutes = clamp(out.minutes, 5, 1440);
  out.name = text.replace(/\s+/g, " ").trim() || "新任务";
  return out;
}

function quickAdd() {
  const input = $("quickInput").value.trim();
  if (!input) return;
  const p = parseQuickAdd(input, viewDate);
  const task = normalizeTask({
    name: p.name,
    minutes: p.minutes,
    priority: p.priority,
    project: p.project,
    tags: p.tags,
    date: p.date,
    pref: p.pref,
    due: p.due,
    dueHard: p.dueHard,
  });
  STATE.tasks.push(task);
  $("quickInput").value = "";
  commit();
  toast(`已添加：${task.name} · ${fmtDur(task.minutes)}`);
}

// ---------- 拖拽与手动调整 ----------

function overrideKeyOf(entry) {
  return entry.repeat ? entry.occKey : entry.id;
}

function setOverride(entry, date, start, end) {
  const key = overrideKeyOf(entry);
  STATE.overrides[key] = { date, start: Math.max(0, Math.round(start)), end: Math.max(start + 5, Math.round(end)) };
  const task = STATE.tasks.find((t) => t.id === entry.id);
  if (task && !task.repeat) task.date = date;
  if (task) task.locked = true;
}

function onPointerDown(e) {
  const block = e.target.closest(".block.task");
  if (!block) return;
  const tl = $("timeline");
  const lo = Number(tl.dataset.lo || 0);
  const hi = Number(tl.dataset.hi || 1440);
  const rect = tl.getBoundingClientRect();
  drag = {
    mode: e.target.closest(".resize") ? "resize" : "move",
    el: block,
    id: block.dataset.taskId,
    occ: block.dataset.occ,
    date: block.dataset.date,
    start: Number(block.dataset.start),
    end: Number(block.dataset.end),
    y0: e.clientY,
    lo,
    hi,
    rect,
    moved: false,
    pointerId: e.pointerId,
  };
  block.setPointerCapture?.(e.pointerId);
  e.preventDefault();
}

function onPointerMove(e) {
  if (!drag || e.pointerId !== drag.pointerId) return;
  const pxPerMin = (drag.rect.height || 1) / Math.max(1, drag.hi - drag.lo);
  const dy = e.clientY - drag.y0;
  if (Math.abs(dy) > 3) drag.moved = true;
  const step = STATE.settings.step || 15;
  const delta = Math.round(dy / pxPerMin / step) * step;
  if (drag.mode === "move") {
    const maxStart = Math.max(0, drag.hi - (drag.end - drag.start));
    const s = Math.min(maxStart, Math.max(drag.lo, drag.start + delta));
    drag.newStart = s;
    drag.newEnd = s + (drag.end - drag.start);
    drag.el.style.top = `${((s - drag.lo) / 60) * HOUR_PX}px`;
  } else {
    const e2 = Math.min(drag.hi, Math.max(drag.start + 5, drag.end + delta));
    drag.newStart = drag.start;
    drag.newEnd = e2;
    drag.el.style.height = `${Math.max(26, ((e2 - drag.start) / 60) * HOUR_PX - 2)}px`;
  }
}

function onPointerUp(e) {
  if (!drag || e.pointerId !== drag.pointerId) return;
  const d = drag;
  drag = null;
  if (!d.moved) {
    openTask(d.id, d.date);
    return;
  }
  const entry = { id: d.id, occKey: d.occ, repeat: false };
  const task = STATE.tasks.find((t) => t.id === d.id);
  if (task?.repeat) entry.repeat = true;
  setOverride(entry, d.date, d.newStart ?? d.start, d.newEnd ?? d.end);
  commit();
}

function bindDragDrop() {
  document.addEventListener("dragstart", (e) => {
    const row = e.target.closest("[data-task-id][draggable]");
    if (!row) return;
    e.dataTransfer.setData("text/plain", row.dataset.taskId);
    e.dataTransfer.effectAllowed = "move";
  });
  document.addEventListener("dragover", (e) => {
    const zone = e.target.closest("[data-drop-date],[data-drop-timeline]");
    if (!zone) return;
    e.preventDefault();
    zone.classList.add("over");
  });
  document.addEventListener("dragleave", (e) => {
    const zone = e.target.closest("[data-drop-date],[data-drop-timeline]");
    zone?.classList.remove("over");
  });
  document.addEventListener("drop", (e) => {
    const zone = e.target.closest("[data-drop-date],[data-drop-timeline]");
    if (!zone) return;
    e.preventDefault();
    zone.classList.remove("over");
    const id = e.dataTransfer.getData("text/plain");
    const task = STATE.tasks.find((t) => t.id === id);
    if (!task) return;
    const date = zone.dataset.dropDate || zone.dataset.date || viewDate;
    if (zone.dataset.dropTimeline !== undefined) {
      const tl = $("timeline");
      const lo = Number(tl.dataset.lo || 0);
      const hi = Number(tl.dataset.hi || 1440);
      const rect = tl.getBoundingClientRect();
      const pxPerMin = (rect.height || 1) / Math.max(1, hi - lo);
      const raw = lo + (e.clientY - rect.top) / pxPerMin;
      const step = STATE.settings.step || 15;
      const start = Math.min(hi - 5, Math.max(lo, Math.round(raw / step) * step));
      task.date = date;
      const key = task.repeat ? `${task.id}@${date}` : task.id;
      STATE.overrides[key] = { date, start, end: start + task.minutes };
      task.locked = true;
    } else {
      task.date = date;
      for (const key of Object.keys(STATE.overrides)) {
        if (key === task.id || key.startsWith(`${task.id}@`)) delete STATE.overrides[key];
      }
    }
    commit();
    toast(`已移动到 ${date}`);
  });
}

// ---------- 导入导出 ----------

function download(name, text, type = "text/plain;charset=utf-8") {
  const blob = new Blob([text], { type });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

function dayIcsItems(date) {
  const items = [];
  for (const b of busyFor(date)) items.push({ id: `${date}-${b.start}`, name: b.name, start: b.start, end: b.end });
  for (const p of dayPlan(date).placed) {
    items.push({
      id: p.id,
      name: p.name,
      start: p.start,
      end: p.end,
      date,
      parts: p.parts,
      part: p.part,
      notes: p.notes,
    });
  }
  return items;
}

function exportDayIcs() {
  const items = dayIcsItems(viewDate);
  if (!items.length) return toast("这一天没有安排可导出", true);
  download(`schedule-${viewDate}.ics`, buildICS(items, viewDate, { calName: "日程" }), "text/calendar;charset=utf-8");
  toast("已导出 ICS，可用日历打开");
}

function exportRangeIcs() {
  const items = [];
  for (let i = 0; i < 7; i++) {
    const d = addDays(todayStr(), i);
    items.push(...dayIcsItems(d).map((it) => ({ ...it, date: d })));
  }
  download(`schedule-7days.ics`, buildICS(items, null, { calName: "未来 7 天" }), "text/calendar;charset=utf-8");
  toast("已导出未来 7 天 ICS");
}

function exportJson() {
  download(`time-manager-${todayStr()}.json`, JSON.stringify(STATE, null, 2), "application/json");
}

function exportCsv() {
  const rows = [
    ["名称", "时长(分钟)", "优先级", "日期", "截止", "项目", "标签", "重复", "状态", "备注"],
    ...STATE.tasks.map((t) => [
      t.name,
      t.minutes,
      t.priority,
      t.date || "",
      t.due || "",
      t.project || "",
      (t.tags || []).join(" "),
      t.repeat ? t.repeat.freq : "",
      t.status,
      (t.notes || "").replace(/\n/g, " "),
    ]),
  ];
  const csv = "﻿" + rows.map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(",")).join("\r\n");
  download(`time-manager-${todayStr()}.csv`, csv, "text/csv;charset=utf-8");
}

function exportMarkdown() {
  const lines = [`# 日程 · ${todayStr()}`, ""];
  for (let i = 0; i < Math.max(1, STATE.settings.horizon); i++) {
    const d = addDays(todayStr(), i);
    const day = dayPlan(d);
    lines.push(`## ${d}`, "");
    if (!day.placed.length) lines.push("_无安排_", "");
    for (const p of day.placed.sort((a, b) => a.start - b.start)) {
      lines.push(`- ${fmt(p.start)}–${fmt(p.end)} ${p.name}${p.parts > 1 ? `（${p.part}/${p.parts}）` : ""}`);
    }
    const busy = busyFor(d);
    for (const b of busy) lines.push(`- ${fmt(b.start)}–${fmt(b.end)} ${b.name}（固定）`);
    lines.push("");
  }
  download(`schedule-${todayStr()}.md`, lines.join("\n"), "text/markdown;charset=utf-8");
}

async function importJsonFile(file) {
  try {
    const raw = JSON.parse(await file.text());
    if (!confirm("导入会覆盖当前全部数据，继续？")) return;
    STATE = normalizeState(raw);
    persist();
    invalidate();
    render();
    toast("已导入数据");
  } catch (e) {
    toast("JSON 无法解析", true);
  }
}

async function importIcsFile(file) {
  try {
    const events = parseICS(await file.text());
    const today = todayStr();
    STATE.imported = events.filter((e) => e.date >= today).map(normalizeImported).filter(Boolean);
    persist();
    invalidate();
    render();
    toast(`已导入 ${events.length} 个事件`);
  } catch (e) {
    toast("ICS 无法解析", true);
  }
}

// ---------- 主题 ----------

function applyTheme() {
  const t = STATE.settings.theme;
  const dark = t === "dark" || (t === "auto" && !matchMedia("(prefers-color-scheme: light)").matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", dark ? "#0d0f14" : "#f4f5f9");
}

// ---------- 提示 ----------

function toast(msg, error = false) {
  const el = $("toast");
  el.textContent = msg;
  el.className = `toast${error ? " error" : ""}`;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 2800);
}

// ---------- 事件绑定 ----------

function bindEvents() {
  document.querySelectorAll("[data-nav]").forEach((b) => {
    b.addEventListener("click", () => {
      viewMode = b.dataset.nav;
      if (viewMode === "inbox") {
        // 保持当前日期
      }
      render();
    });
  });
  document.querySelectorAll("[data-view]").forEach((b) => {
    b.addEventListener("click", () => {
      viewMode = b.dataset.view;
      render();
    });
  });
  $("newTaskBtn").addEventListener("click", () => openTask(null, viewDate));
  $("quickAddBtn").addEventListener("click", quickAdd);
  $("quickInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter") quickAdd();
  });
  $("themeToggle").addEventListener("click", () => {
    const dark = document.documentElement.dataset.theme === "dark";
    STATE.settings.theme = dark ? "light" : "dark";
    applyTheme();
    persist();
    toast(`主题：${dark ? "浅色" : "深色"}`);
  });
  $("openSettings").addEventListener("click", openSettings);
  document.querySelector("[data-settings]")?.addEventListener("click", openSettings);
  $("settingsClose").addEventListener("click", () => $("settingsDialog").close());
  $("settingsCancel").addEventListener("click", () => $("settingsDialog").close());
  $("settingsForm").addEventListener("submit", (e) => {
    e.preventDefault();
    saveSettingsFromDialog();
  });
  $("taskClose").addEventListener("click", () => $("taskDialog").close());
  $("taskCancel").addEventListener("click", () => $("taskDialog").close());
  $("taskForm").addEventListener("submit", (e) => {
    e.preventDefault();
    saveTaskFromDialog();
  });
  $("tDelete").addEventListener("click", deleteCurrentTask);
  $("tRepeat").addEventListener("change", renderRepeatDays);
  $("tSubAdd").addEventListener("click", () => {
    const v = $("tSubInput").value.trim();
    if (!v) return;
    editSubtasks.push({ id: uid(), title: v, done: false });
    $("tSubInput").value = "";
    renderSubtaskEditor();
  });
  $("tSubInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      $("tSubAdd").click();
    }
  });
  $("tSubtasks").addEventListener("click", (e) => {
    const tg = e.target.closest("[data-subtoggle]");
    if (tg) {
      const i = Number(tg.dataset.subtoggle);
      editSubtasks[i].done = !editSubtasks[i].done;
      renderSubtaskEditor();
      return;
    }
    const del = e.target.closest("[data-subdel]");
    if (del) {
      editSubtasks.splice(Number(del.dataset.subdel), 1);
      renderSubtaskEditor();
    }
  });
  $("tWeekDays").addEventListener("click", (e) => {
    const b = e.target.closest("[data-repdow]");
    if (!b) return;
    b.classList.toggle("on");
  });

  // 日期条 / 周视图 / 月视图
  $("dayStrip").addEventListener("click", (e) => {
    const b = e.target.closest("[data-day]");
    if (!b) return;
    viewDate = b.dataset.day;
    render();
  });
  $("weekView").addEventListener("click", (e) => {
    const head = e.target.closest("[data-open-day]");
    if (head) {
      viewDate = head.dataset.openDay;
      viewMode = "day";
      render();
      return;
    }
    const item = e.target.closest("[data-task-id]");
    if (item) openTask(item.dataset.taskId, viewDate);
  });
  $("monthView").addEventListener("click", (e) => {
    const nav = e.target.closest("[data-month]");
    if (nav) {
      const d = parseYmd(viewDate);
      d.setMonth(d.getMonth() + Number(nav.dataset.month));
      viewDate = ymdOf(d);
      render();
      return;
    }
    const cell = e.target.closest("[data-open-day]");
    if (cell) {
      viewDate = cell.dataset.openDay;
      viewMode = "day";
      render();
    }
  });
  $("inboxView").addEventListener("click", (e) => {
    const row = e.target.closest("[data-task-id]");
    if (!row) return;
    const act = e.target.closest("[data-act]")?.dataset.act;
    handleTaskAction(row.dataset.taskId, act);
  });

  // 任务列表与托盘
  $("taskList").addEventListener("click", (e) => {
    const row = e.target.closest("[data-task-id]");
    if (!row) return;
    const act = e.target.closest("[data-act]")?.dataset.act || "edit";
    handleTaskAction(row.dataset.taskId, act, viewDate);
  });
  $("taskList").addEventListener("dblclick", (e) => {
    const row = e.target.closest("[data-task-id]");
    if (row) openTask(row.dataset.taskId, viewDate);
  });
  for (const id of ["trayList", "unplacedList"]) {
    $(id).addEventListener("click", (e) => {
      const row = e.target.closest("[data-task-id]");
      if (!row) return;
      const act = e.target.closest("[data-act]")?.dataset.act || "edit";
      handleTaskAction(row.dataset.taskId, act, viewDate);
    });
  }
  $("autoFill").addEventListener("click", () => {
    const list = inboxTasks();
    if (!list.length) return toast("收件箱是空的");
    for (const t of list) t.date = todayStr();
    commit();
    toast(`已把 ${list.length} 个任务放入今天`);
  });
  $("exportDay").addEventListener("click", exportDayIcs);

  // 固定时段
  $("fixSeg").addEventListener("click", (e) => {
    const b = e.target.closest("[data-mode]");
    if (!b) return;
    fixMode = b.dataset.mode;
    renderFixed();
  });
  $("fixDays").addEventListener("click", (e) => {
    const b = e.target.closest("[data-fixdow]");
    if (!b) return;
    const d = Number(b.dataset.fixdow);
    fixDays.has(d) ? fixDays.delete(d) : fixDays.add(d);
    renderFixed();
  });
  $("addFixed").addEventListener("click", () => {
    const name = $("fixName").value.trim() || "固定时段";
    const start = toMin($("fixStart").value);
    const end = toMin($("fixEnd").value);
    if (!(end > start)) return toast("结束时间需晚于开始时间", true);
    if (fixMode === "week" && !fixDays.size) return toast("请至少选择一个星期几", true);
    STATE.fixed.push(
      normalizeFixed({
        id: uid(),
        name,
        start,
        end,
        days: fixMode === "week" ? [...fixDays] : null,
        date: fixMode === "date" ? viewDate : null,
      })
    );
    $("fixName").value = "";
    commit();
    toast("已添加固定时段");
  });
  $("fixedList").addEventListener("click", (e) => {
    const del = e.target.closest("[data-act='del-fixed']");
    if (!del) return;
    STATE.fixed = STATE.fixed.filter((f) => f.id !== del.dataset.id);
    commit();
  });

  // 设置内的事件
  $("workEditor").addEventListener("click", (e) => {
    const row = e.target.closest(".work-row");
    if (!row) return;
    const day = Number(row.dataset.day);
    const add = e.target.closest("[data-add]");
    const del = e.target.closest("[data-del]");
    if (add) {
      readWorkDraftFromDom();
      const segs = workDraft[day] || [];
      const last = segs[segs.length - 1];
      const start = last ? Math.min(1380, last[1] + 60) : 9 * 60;
      segs.push([start, Math.min(1440, start + 120)]);
      workDraft[day] = segs;
      renderWorkEditor();
    } else if (del) {
      readWorkDraftFromDom();
      workDraft[day].splice(Number(del.dataset.del), 1);
      renderWorkEditor();
    }
  });
  $("workEditor").addEventListener("change", () => readWorkDraftFromDom());
  $("subAdd").addEventListener("click", () => {
    const url = $("subUrl").value.trim();
    if (!url) return toast("请输入订阅地址", true);
    let name = "日历订阅";
    try {
      name = new URL(url.replace(/^webcal:/, "https:")).hostname;
    } catch {}
    const sub = normalizeSubscription({ id: uid(), name, url, events: [] });
    STATE.subscriptions.push(sub);
    $("subUrl").value = "";
    persist();
    renderSubList();
    refreshSubscription(sub.id);
  });
  $("subList").addEventListener("click", (e) => {
    const refresh = e.target.closest("[data-sub-refresh]");
    if (refresh) return refreshSubscription(refresh.dataset.subRefresh);
    const del = e.target.closest("[data-sub-del]");
    if (del) {
      STATE.subscriptions = STATE.subscriptions.filter((s) => s.id !== del.dataset.subDel);
      persist();
      invalidate();
      renderSubList();
      render();
    }
  });
  $("icsFile").addEventListener("change", (e) => {
    const f = e.target.files[0];
    e.target.value = "";
    if (f) importIcsFile(f);
  });
  $("clearCal").addEventListener("click", () => {
    if (!confirm("清除所有导入的日历事件？")) return;
    STATE.imported = [];
    commit();
  });
  $("exportJson").addEventListener("click", exportJson);
  $("importJsonBtn").addEventListener("click", () => $("importJson").click());
  $("importJson").addEventListener("change", (e) => {
    const f = e.target.files[0];
    e.target.value = "";
    if (f) importJsonFile(f);
  });
  $("exportCsv").addEventListener("click", exportCsv);
  $("exportMd").addEventListener("click", exportMarkdown);
  $("exportRangeIcs").addEventListener("click", exportRangeIcs);
  $("clearOverrides").addEventListener("click", () => {
    if (!confirm("清除所有手动拖拽/锁定位置？")) return;
    STATE.overrides = {};
    STATE.previous = {};
    for (const t of STATE.tasks) t.locked = false;
    commit();
    toast("已清除手动调整");
  });
  $("clearAll").addEventListener("click", async () => {
    if (!confirm("清空所有任务、固定时段、订阅和设置？")) return;
    await clearState();
    STATE = normalizeState({});
    persist();
    invalidate();
    applyTheme();
    render();
    toast("已清空");
  });

  // 时间线拖拽
  $("timeline").addEventListener("pointerdown", onPointerDown);
  document.addEventListener("pointermove", onPointerMove);
  document.addEventListener("pointerup", onPointerUp);
  document.addEventListener("pointercancel", () => (drag = null));
  bindDragDrop();

  matchMedia("(prefers-color-scheme: light)").addEventListener?.("change", () => {
    if (STATE.settings.theme === "auto") applyTheme();
  });
}

function handleTaskAction(id, act, date) {
  const task = STATE.tasks.find((t) => t.id === id);
  if (!task) return;
  if (act === "done") {
    const d = date || viewDate;
    if (task.repeat) {
      task.doneOn = task.doneOn || {};
      task.doneOn[d] = !task.doneOn[d];
      if (!task.doneOn[d]) delete task.doneOn[d];
    } else {
      task.status = task.status === "done" ? "todo" : "done";
    }
    commit();
    return;
  }
  if (act === "postpone") {
    if (task.repeat) {
      task.skippedOn = task.skippedOn || {};
      task.skippedOn[date || viewDate] = true;
    } else {
      task.date = addDays(task.date || todayStr(), 1);
      task.postponed = (task.postponed || 0) + 1;
    }
    for (const key of Object.keys(STATE.overrides)) {
      if (key === task.id || key.startsWith(`${task.id}@`)) delete STATE.overrides[key];
    }
    commit();
    return;
  }
  if (act === "today" || act === "tomorrow") {
    task.date = act === "today" ? todayStr() : addDays(todayStr(), 1);
    for (const key of Object.keys(STATE.overrides)) {
      if (key === task.id || key.startsWith(`${task.id}@`)) delete STATE.overrides[key];
    }
    commit();
    return;
  }
  if (act === "edit") {
    openTask(id, date || viewDate);
    return;
  }
  openTask(id, date || viewDate);
}
