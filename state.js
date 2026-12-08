// 数据层：默认设置、任务模型、旧数据迁移、IndexedDB 存储（localStorage 兜底）。
// 所有字段都有默认值，normalizeState 可以反复执行，等价于一条幂等的迁移链。

const APP_SCHEMA = 5;
const STORAGE_KEY = "timeManager.v5";
const DB_NAME = "time-manager";
const DB_STORE = "kv";

const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

const WEEK = [
  { label: "一", dow: 1 },
  { label: "二", dow: 2 },
  { label: "三", dow: 3 },
  { label: "四", dow: 4 },
  { label: "五", dow: 5 },
  { label: "六", dow: 6 },
  { label: "日", dow: 0 },
];

const DEFAULT_WORK = {
  0: [[600, 720], [840, 1290]],
  1: [[540, 720], [840, 1320]],
  2: [[540, 720], [840, 1320]],
  3: [[540, 720], [840, 1320]],
  4: [[540, 720], [840, 1320]],
  5: [[540, 720], [840, 1320]],
  6: [[600, 720], [840, 1290]],
};

const DEFAULT_SETTINGS = {
  work: DEFAULT_WORK,
  eventBufferBefore: 5,
  eventBufferAfter: 5,
  gap: 10,
  step: 15,
  split: { allow: true, min: 25, maxChunk: 120, maxParts: 3, acrossDays: true },
  horizon: 1,
  dayCap: 480,
  autoInbox: true,
  reschedule: "full",
  energy: { high: [540, 720], medium: [840, 1080], low: [1140, 1320] },
  theme: "auto",
  timeFormat: "24h",
  weekStart: 1,
  monthStyle: "dot",
  notify: false,
  remindBefore: 10,
  weights: null,
};

const ymdLocal = (d = new Date()) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

const clamp = (n, a, b) => Math.min(b, Math.max(a, n));
const num = (v, fallback) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};
const str = (v, fallback = "") => (typeof v === "string" ? v : fallback);

function normalizeSettings(raw = {}) {
  const s = { ...DEFAULT_SETTINGS, ...raw };
  const work = {};
  for (let d = 0; d <= 6; d++) {
    const list = Array.isArray(s.work?.[d]) ? s.work[d] : DEFAULT_WORK[d];
    work[d] = list
      .map((seg) =>
        Array.isArray(seg)
          ? [clamp(num(seg[0], 540), 0, 1440), clamp(num(seg[1], 720), 0, 1440)]
          : null
      )
      .filter((seg) => seg && seg[1] > seg[0])
      .sort((a, b) => a[0] - b[0]);
  }
  s.work = work;
  s.eventBufferBefore = clamp(num(s.eventBufferBefore, 5), 0, 120);
  s.eventBufferAfter = clamp(num(s.eventBufferAfter, 5), 0, 120);
  s.gap = clamp(num(s.gap, 10), 0, 60);
  s.step = [5, 10, 15, 30].includes(num(s.step, 15)) ? num(s.step, 15) : 15;
  s.split = {
    allow: s.split?.allow !== false,
    min: clamp(num(s.split?.min, 25), 5, 240),
    maxChunk: clamp(num(s.split?.maxChunk, 120), 0, 720),
    maxParts: clamp(num(s.split?.maxParts, 3), 1, 12),
    acrossDays: s.split?.acrossDays !== false,
  };
  s.horizon = [1, 3, 7].includes(num(s.horizon, 1)) ? num(s.horizon, 1) : 1;
  s.dayCap = clamp(num(s.dayCap, 480), 30, 1440);
  s.autoInbox = s.autoInbox !== false;
  s.reschedule = s.reschedule === "stable" ? "stable" : "full";
  const e = s.energy || {};
  const range = (r, fallback) =>
    Array.isArray(r) && r.length === 2 && r[1] > r[0]
      ? [clamp(num(r[0], fallback[0]), 0, 1440), clamp(num(r[1], fallback[1]), 0, 1440)]
      : fallback.slice();
  s.energy = {
    high: range(e.high, DEFAULT_SETTINGS.energy.high),
    medium: range(e.medium, DEFAULT_SETTINGS.energy.medium),
    low: range(e.low, DEFAULT_SETTINGS.energy.low),
  };
  s.theme = ["auto", "light", "dark"].includes(s.theme) ? s.theme : "auto";
  s.timeFormat = s.timeFormat === "12h" ? "12h" : "24h";
  s.weekStart = [0, 1].includes(num(s.weekStart, 1)) ? num(s.weekStart, 1) : 1;
  s.monthStyle = ["dot", "bar", "count"].includes(s.monthStyle) ? s.monthStyle : "dot";
  s.notify = !!s.notify;
  s.remindBefore = clamp(num(s.remindBefore, 10), 0, 120);
  return s;
}

function normalizeRepeat(raw) {
  if (!raw || typeof raw !== "object") return null;
  const freq = ["daily", "weekdays", "weekly"].includes(raw.freq) ? raw.freq : null;
  if (!freq) return null;
  return {
    freq,
    interval: clamp(num(raw.interval, 1), 1, 30),
    days: Array.isArray(raw.days) ? raw.days.map(Number).filter((d) => d >= 0 && d <= 6) : [],
    until: typeof raw.until === "string" && /^\d{4}-\d{2}-\d{2}$/.test(raw.until) ? raw.until : null,
  };
}

function normalizeTask(raw = {}, fallbackDate = null) {
  const now = Date.now();
  const deps = raw.deps || {};
  return {
    id: str(raw.id) || uid(),
    name: str(raw.name).trim() || "未命名任务",
    notes: str(raw.notes),
    minutes: clamp(num(raw.minutes, 30), 5, 1440),
    priority: [1, 2, 3].includes(num(raw.priority, 2)) ? num(raw.priority, 2) : 2,
    date: /^\d{4}-\d{2}-\d{2}$/.test(raw.date) ? raw.date : fallbackDate,
    due: typeof raw.due === "string" && raw.due ? raw.due : null,
    dueHard: !!raw.dueHard,
    pref: ["morning", "afternoon", "evening"].includes(raw.pref) ? raw.pref : null,
    energy: ["high", "medium", "low"].includes(raw.energy) ? raw.energy : null,
    project: str(raw.project),
    tags: Array.isArray(raw.tags) ? raw.tags.map((t) => str(t)).filter(Boolean) : [],
    status: ["todo", "doing", "done", "skipped"].includes(raw.status) ? raw.status : "todo",
    repeat: normalizeRepeat(raw.repeat),
    subtasks: Array.isArray(raw.subtasks)
      ? raw.subtasks.map((s) => ({ id: str(s.id) || uid(), title: str(s.title, "子任务"), done: !!s.done }))
      : [],
    deps: {
      before: Array.isArray(deps.before) ? deps.before.map(String) : [],
      after: Array.isArray(deps.after) ? deps.after.map(String) : [],
    },
    locked: !!raw.locked,
    postponed: clamp(num(raw.postponed, 0), 0, 999),
    order: num(raw.order, 0),
    remind: raw.remind == null ? null : clamp(num(raw.remind, 10), 0, 1440),
    createdAt: num(raw.createdAt, now),
    updatedAt: num(raw.updatedAt, now),
    doneOn: raw.doneOn && typeof raw.doneOn === "object" ? { ...raw.doneOn } : {},
    skippedOn: raw.skippedOn && typeof raw.skippedOn === "object" ? { ...raw.skippedOn } : {},
  };
}

function normalizeFixed(raw = {}) {
  return {
    id: str(raw.id) || uid(),
    name: str(raw.name).trim() || "固定时段",
    start: clamp(num(raw.start, 720), 0, 1440),
    end: clamp(num(raw.end, 780), 0, 1440),
    days: Array.isArray(raw.days) ? raw.days.map(Number).filter((d) => d >= 0 && d <= 6) : null,
    date: /^\d{4}-\d{2}-\d{2}$/.test(raw.date) ? raw.date : null,
    color: str(raw.color),
  };
}

function normalizeImported(raw = {}) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw.date)) return null;
  return {
    id: str(raw.id) || uid(),
    date: raw.date,
    name: str(raw.name, "日历事件"),
    start: clamp(num(raw.start, 0), 0, 1440),
    end: clamp(num(raw.end, 60), 0, 1440),
    source: str(raw.source),
  };
}

function normalizeSubscription(raw = {}) {
  return {
    id: str(raw.id) || uid(),
    name: str(raw.name, "日历订阅"),
    url: str(raw.url),
    lastSync: num(raw.lastSync, 0),
    events: Array.isArray(raw.events) ? raw.events.map(normalizeImported).filter(Boolean) : [],
  };
}

function normalizeState(raw = {}, opts = {}) {
  const legacy = !!opts.legacy;
  const today = opts.today || ymdLocal();
  const tasks = Array.isArray(raw.tasks)
    ? raw.tasks.map((t) => normalizeTask(t, legacy ? today : null))
    : [];
  const fixed = Array.isArray(raw.fixed) ? raw.fixed.map(normalizeFixed) : [];
  const imported = Array.isArray(raw.imported) ? raw.imported.map(normalizeImported).filter(Boolean) : [];
  const subscriptions = Array.isArray(raw.subscriptions)
    ? raw.subscriptions.map(normalizeSubscription)
    : [];
  const overrides = {};
  if (raw.overrides && typeof raw.overrides === "object") {
    for (const [k, v] of Object.entries(raw.overrides)) {
      if (v && /^\d{4}-\d{2}-\d{2}$/.test(v.date) && Number.isFinite(Number(v.start))) {
        overrides[k] = {
          date: v.date,
          start: clamp(num(v.start, 0), 0, 1440),
          end: v.end == null ? null : clamp(num(v.end, 0), 0, 1440),
        };
      }
    }
  }
  const previous = {};
  if (raw.previous && typeof raw.previous === "object") {
    for (const [k, v] of Object.entries(raw.previous)) {
      if (v && /^\d{4}-\d{2}-\d{2}$/.test(v.date)) {
        previous[k] = { date: v.date, start: clamp(num(v.start, 0), 0, 1440) };
      }
    }
  }
  return {
    version: APP_SCHEMA,
    settings: normalizeSettings(raw.settings || {}),
    tasks,
    fixed,
    imported,
    subscriptions,
    overrides,
    previous,
    notified: raw.notified && typeof raw.notified === "object" ? { ...raw.notified } : {},
    createdAt: num(raw.createdAt, Date.now()),
    updatedAt: num(raw.updatedAt, Date.now()),
  };
}

// ---------- 存储 ----------

function idbOpen() {
  return new Promise((resolve, reject) => {
    if (!("indexedDB" in window)) return reject(new Error("no indexedDB"));
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(DB_STORE)) req.result.createObjectStore(DB_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbGet(key) {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, "readonly");
    const req = tx.objectStore(DB_STORE).get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbPut(key, value) {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, "readwrite");
    tx.objectStore(DB_STORE).put(value, key);
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
  });
}

function loadLegacy() {
  const keys = ["timeManager.v3", "timeManager.v2"];
  for (const key of keys) {
    try {
      const raw = JSON.parse(localStorage.getItem(key) || "null");
      if (raw && Array.isArray(raw.tasks)) {
        return normalizeState(raw, { legacy: raw.version == null });
      }
    } catch {}
  }
  return null;
}

async function loadState() {
  try {
    const stored = await idbGet("state");
    if (stored) return normalizeState(stored);
  } catch {}
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
    if (raw) return normalizeState(raw);
  } catch {}
  return loadLegacy() || normalizeState({});
}

async function saveState(state) {
  state.updatedAt = Date.now();
  try {
    await idbPut("state", state);
  } catch {}
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {}
}

async function clearState() {
  try {
    await idbPut("state", null);
  } catch {}
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {}
}
