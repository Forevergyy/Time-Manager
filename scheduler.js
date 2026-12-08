// 排期核心（纯函数，无 DOM 依赖）。时间单位：当天 0 点起的分钟数。
//
// 设计参考：
//   FluidCalendar  src/services/scheduling  —— 候选时段 + 加权打分 + 按可得分数排序
//   Cascade        —— 依赖图、优先级/截止传播、可替换求解
//   Super Productivity —— 工作日/午休/托盘/拆分任务的领域模型
//   org-auto-scheduler —— Kahn 拓扑排序处理依赖
//
// 对外只暴露一个入口：
//   scheduleRange({ startDate, days, tasks, busyByDate, settings, now, overrides, previous })
// 返回 { byDate, unplaced, assigned }：多日排期结果、放不下的任务、收件箱任务被安排的日期。
//
// 任务字段见 state.js 的 normalizeTask；settings 见 state.js 的 DEFAULT_SETTINGS。

const DAY_MIN = 1440;

const pad2 = (n) => String(n).padStart(2, "0");
const ymdOf = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const parseYmd = (s) => {
  const [y, m, d] = s.split("-").map(Number);
  return new Date(y, m - 1, d);
};
const addDays = (s, n) => {
  const d = parseYmd(s);
  d.setDate(d.getDate() + n);
  return ymdOf(d);
};
const dowOf = (s) => parseYmd(s).getDay();
const diffDays = (a, b) => Math.round((parseYmd(a) - parseYmd(b)) / 86400000);
const minuteOfDay = (d) => d.getHours() * 60 + d.getMinutes();
const tsOf = (dateStr, minute) => parseYmd(dateStr).getTime() + minute * 60000;

function rangeDates(start, days) {
  const out = [];
  for (let i = 0; i < days; i++) out.push(addDays(start, i));
  return out;
}

// ---------- 空闲段 ----------

function subtractBusy(segs, busy) {
  let free = segs.map((s) => ({ start: s.start, end: s.end }));
  for (const b of busy) {
    if (b.end <= b.start) continue;
    const next = [];
    for (const f of free) {
      if (b.end <= f.start || b.start >= f.end) {
        next.push(f);
        continue;
      }
      if (b.start > f.start) next.push({ start: f.start, end: b.start });
      if (b.end < f.end) next.push({ start: b.end, end: f.end });
    }
    free = next;
  }
  return free.filter((f) => f.end > f.start).sort((a, b) => a.start - b.start);
}

function workSegments(settings, date) {
  return (settings.work[dowOf(date)] || [])
    .map(([a, b]) => ({ start: Math.max(0, a), end: Math.min(DAY_MIN, b) }))
    .filter((s) => s.end > s.start);
}

function buildFree(date, settings, busy, now) {
  let segs = workSegments(settings, date);
  if (now && now.date === date) {
    segs = segs
      .map((s) => ({ start: Math.max(s.start, now.minutes), end: s.end }))
      .filter((s) => s.end > s.start);
  }
  const padded = (busy || []).map((b) => ({
    start: b.start - (settings.eventBufferBefore || 0),
    end: b.end + (settings.eventBufferAfter || 0),
  }));
  return subtractBusy(segs, padded);
}

// ---------- 重复规则 ----------

function repeatMatches(task, date) {
  const rep = task.repeat;
  if (!rep) return false;
  const start = task.date;
  if (!start || date < start) return false;
  if (rep.until && date > rep.until) return false;
  const dow = dowOf(date);
  switch (rep.freq) {
    case "daily":
      return diffDays(date, start) % Math.max(1, rep.interval || 1) === 0;
    case "weekdays":
      return dow >= 1 && dow <= 5;
    case "weekly":
      return (rep.days || []).includes(dow);
    default:
      return false;
  }
}

function occDone(task, date) {
  if (!task.repeat) return task.status === "done" || task.status === "skipped";
  return !!(task.doneOn && task.doneOn[date]) || !!(task.skippedOn && task.skippedOn[date]);
}

const occKeyOf = (task, date) => `${task.id}@${date}`;

// ---------- 依赖与优先级/截止传播 ----------

function buildGraph(tasks) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const succ = new Map(tasks.map((t) => [t.id, new Set()]));
  const pred = new Map(tasks.map((t) => [t.id, new Set()]));
  const link = (a, b) => {
    if (!byId.has(a) || !byId.has(b) || a === b) return;
    succ.get(a).add(b);
    pred.get(b).add(a);
  };
  for (const t of tasks) {
    const d = t.deps || {};
    for (const id of d.before || []) link(t.id, id); // 本任务在 id 之前
    for (const id of d.after || []) link(id, t.id); // id 在本任务之前
  }
  return { byId, succ, pred };
}

function dueTs(task) {
  if (!task.due) return null;
  const d = new Date(task.due);
  return isNaN(d.getTime()) ? null : d.getTime();
}

// 优先级沿依赖图向后传播，截止取后继中最早的
function effectiveMeta(tasks) {
  const { succ, pred } = buildGraph(tasks);
  const effPri = new Map();
  const effDue = new Map();

  // 迭代式反向传播（带环保护）
  for (let round = 0; round < tasks.length + 1; round++) {
    let changed = false;
    for (const t of tasks) {
      let p = effPri.get(t.id) ?? t.priority ?? 2;
      let d = effDue.has(t.id) ? effDue.get(t.id) : dueTs(t);
      for (const s of succ.get(t.id)) {
        const sp = effPri.get(s) ?? (tasks.find((x) => x.id === s)?.priority ?? 2);
        if (sp > p) {
          p = sp;
          changed = true;
        }
        const sd = effDue.has(s) ? effDue.get(s) : dueTs(tasks.find((x) => x.id === s) || {});
        if (sd != null && (d == null || sd < d)) {
          d = sd;
          changed = true;
        }
      }
      if (effPri.get(t.id) !== p) effPri.set(t.id, p);
      if (effDue.get(t.id) !== d) effDue.set(t.id, d);
    }
    if (!changed) break;
  }
  return { effPri, effDue, succ, pred };
}

// 依赖深度：前置越多越晚；环上的任务返回 0
function depDepth(tasks, pred) {
  const depth = new Map();
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const visit = (id, seen) => {
    if (depth.has(id)) return depth.get(id);
    if (seen.has(id)) return 0;
    seen.add(id);
    let d = 0;
    for (const p of pred.get(id) || []) {
      if (byId.has(p)) d = Math.max(d, visit(p, seen) + 1);
    }
    seen.delete(id);
    depth.set(id, d);
    return d;
  };
  for (const t of tasks) visit(t.id, new Set());
  return depth;
}

// ---------- 打分 ----------

const DEFAULT_WEIGHTS = {
  priority: 1.8,
  fit: 1.5,
  earliness: 1.2,
  deadline: 3.0,
  energy: 1.5,
  stability: 0.8,
};

const priorityScore = (p) => (p === 3 ? 1 : p === 2 ? 0.75 : p === 1 ? 0.5 : 0.25);

const PREF_RANGES = {
  morning: [5, 12],
  afternoon: [12, 17],
  evening: [17, 22],
};

function energyAt(settings, minute) {
  const e = settings.energy || {};
  const inRange = (r) => Array.isArray(r) && minute >= r[0] && minute < r[1];
  if (inRange(e.high)) return "high";
  if (inRange(e.medium)) return "medium";
  if (inRange(e.low)) return "low";
  return null;
}

function energyScore(taskEnergy, slotEnergy) {
  if (!taskEnergy || !slotEnergy) return null;
  const levels = ["high", "medium", "low"];
  const a = levels.indexOf(taskEnergy);
  const b = levels.indexOf(slotEnergy);
  if (a < 0 || b < 0) return null;
  const dist = Math.abs(a - b);
  return dist === 0 ? 1 : dist === 1 ? 0.5 : 0;
}

function scoreSlot(task, start, minutes, f, ctx) {
  const end = start + minutes;
  const w = ctx.weights;
  let sum = 0;
  let total = 0;
  const add = (v, weight) => {
    sum += v * weight;
    total += weight;
  };

  add(priorityScore(ctx.effPri.get(task.id) ?? task.priority), w.priority);

  const left = start - f.start;
  const right = f.end - end;
  let fit = 1;
  // 只惩罚“主动制造”的碎缝：段首余量或两侧同时留碎缝；
  // 段尾的少量余量是不可避免的，不算浪费
  if (left > ctx.gap && left < ctx.minChunk) fit -= 0.5;
  if (left > ctx.gap && right > 0 && right < ctx.minChunk) fit -= 0.25;
  add(Math.max(0, fit), w.fit);

  add(1 - (start - ctx.from) / Math.max(1, DAY_MIN - ctx.from), w.earliness);

  const due = ctx.effDue.get(task.id);
  if (due != null) {
    const slotEnd = tsOf(ctx.date, end);
    const fromTs = tsOf(ctx.date, ctx.from);
    // 硬截止：截止时间还没过去时，绝不能超时；已经过期则允许尽快补排
    if (ctx.dueHard && slotEnd > due && due >= fromTs) return -1;
    if (slotEnd > due) add(1, w.deadline);
    else {
      const daysLeft = (due - tsOf(ctx.date, start)) / 86400000;
      add(Math.min(1, Math.exp(-Math.max(0, daysLeft) / 3)), w.deadline);
    }
  }

  const es = energyScore(task.energy, energyAt(ctx.settings, start));
  if (es != null) add(es, w.energy);

  const prev = ctx.previous[ctx.occKey];
  if (prev) add(prev.date === ctx.date && prev.start === start ? 1 : 0.5, w.stability);

  return total ? sum / total : 0;
}

function bestPlacement(item, free, ctx) {
  const task = item.task;
  const minutes = item.chunk;
  const cands = [];

  for (let i = 0; i < free.length; i++) {
    const f = free[i];
    const lo = Math.max(f.start, item.minStart || 0);
    if (f.end - lo < minutes) continue;

    const starts = [];
    for (let s = Math.ceil(lo / ctx.step) * ctx.step; s + minutes <= f.end; s += ctx.step) {
      starts.push(s);
    }
    if (!starts.length && lo + minutes <= f.end) starts.push(lo);
    for (const start of starts) cands.push({ i, start, f });
  }

  if (task.pref && PREF_RANGES[task.pref]) {
    const [a, b] = PREF_RANGES[task.pref];
    const preferred = cands.filter((c) => c.start >= a * 60 && c.start < b * 60);
    if (preferred.length) cands.splice(0, cands.length, ...preferred);
  }

  let best = null;
  for (const c of cands) {
    const score = scoreSlot(task, c.start, minutes, c.f, ctx);
    if (score < 0) continue;
    if (!best || score > best.score + 1e-9) best = { i: c.i, start: c.start, score };
  }
  return best;
}

function takeAt(free, index, start, minutes, gap) {
  const f = free[index];
  const end = start + minutes;
  const rest = [];
  if (start > f.start) rest.push({ start: f.start, end: start });
  const after = end + gap;
  if (after < f.end) rest.push({ start: after, end: f.end });
  else if (end < f.end) rest.push({ start: end, end: f.end });
  free.splice(index, 1, ...rest);
  return { start, end };
}

// 当天多段填充：返回计划块（不直接修改 free）
function allocateChunks(remaining, free, minChunk, maxChunk, budget, minStart = 0, latestEnd = Infinity) {
  let left = remaining;
  let room = budget == null ? Infinity : budget;
  const plan = [];
  for (let i = 0; i < free.length && left > 0 && room >= minChunk; i++) {
    const f = free[i];
    const start = Math.max(f.start, minStart);
    const endLimit = Math.min(f.end, latestEnd);
    const len = endLimit - start;
    if (len < minChunk) continue;

    let c = Math.min(len, left, maxChunk || Infinity, room);
    const rest = left - c;
    if (rest > 0 && rest < minChunk) {
      const shrink = minChunk - rest;
      if (c - shrink >= minChunk) c -= shrink;
      else c = Math.min(len, left, room);
    }
    if (c < minChunk || c > len) continue;
    plan.push({ i, start, minutes: c });
    left -= c;
    room -= c;
  }
  return { plan, left };
}

// ---------- 主入口 ----------

function scheduleRange(input) {
  const settings = input.settings;
  const dates = rangeDates(input.startDate, input.days);
  const now = input.now || { date: input.startDate, minutes: 0 };
  const overrides = input.overrides || {};
  const previous = input.previous || {};
  const tasks = input.tasks || [];
  const busyByDate = input.busyByDate || (() => []);

  const { effPri, effDue, pred } = effectiveMeta(tasks);
  const depth = depDepth(tasks, pred);
  const byId = new Map(tasks.map((t) => [t.id, t]));

  const byDate = {};
  for (const d of dates) byDate[d] = { placed: [], capacity: 0, planned: 0, busy: 0 };

  const placedById = new Map();
  const unplaced = [];
  const assigned = {};
  const carried = []; // {task, occKey, remaining, partsDone, firstDate}
  // 非重复任务一旦有放置就记为 active，全部排完记为 finished，避免每天重复入池
  const activeTaskIds = new Set();
  const finishedTaskIds = new Set();
  const inboxPool = tasks.filter((t) => !t.repeat && !t.date && !occDone(t, ""));
  const useInbox = settings.autoInbox !== false;

  const occByDate = new Map(dates.map((d) => [d, []]));
  const overduePool = [];

  for (const t of tasks) {
    if (occDone(t, t.date || "")) continue;
    if (t.repeat) {
      for (const d of dates) {
        if (repeatMatches(t, d) && !occDone(t, d)) {
          occByDate.get(d).push({ task: t, occKey: occKeyOf(t, d), remaining: t.minutes, partsDone: 0, firstDate: d });
        }
      }
    } else if (!t.date) {
      if (useInbox) {
        // 收件箱任务从窗口第一天起可排
      }
    } else if (t.date < dates[0]) {
      overduePool.push(t);
    } else if (occByDate.has(t.date)) {
      occByDate.get(t.date).push({ task: t, occKey: occKeyOf(t, t.date), remaining: t.minutes, partsDone: 0, firstDate: t.date });
    }
  }

  for (const date of dates) {
    const hasNextDay = date !== dates[dates.length - 1];
    // 重复任务的单次实例只在当天完成，不顺延；否则会和次日的实例叠在一起
    const canDefer = (it) =>
      !it.task.repeat &&
      hasNextDay &&
      (it.partsDone === 0 || (settings.split.acrossDays && it.partsDone < settings.split.maxParts));
    const deferOrFail = (it, reason) => {
      if (canDefer(it)) carried.push(it);
      else
        unplaced.push({
          task: it.task,
          date,
          reason: it.partsDone > 0 ? `还剩 ${it.remaining} 分钟未排` : reason,
        });
    };
    const markProgress = (it) => {
      if (it.task.repeat) return;
      activeTaskIds.add(it.task.id);
      if (it.remaining <= 0) finishedTaskIds.add(it.task.id);
    };
    const day = byDate[date];
    const busy = busyByDate(date) || [];
    const workTotal = workSegments(settings, date).reduce((s, x) => s + (x.end - x.start), 0);
    let free = buildFree(date, settings, busy, now);
    day.capacity = free.reduce((s, f) => s + (f.end - f.start), 0);
    day.busy = Math.max(0, workTotal - day.capacity);

    const items = occByDate.get(date).slice();
    // 逾期与收件箱
    if (date === dates[0]) {
      for (const t of overduePool) {
        items.push({
          task: t,
          occKey: occKeyOf(t, date),
          remaining: t.minutes,
          partsDone: 0,
          firstDate: date,
          overdue: true,
        });
      }
    }
    if (useInbox) {
      for (const t of inboxPool) {
        if (activeTaskIds.has(t.id) || finishedTaskIds.has(t.id)) continue;
        items.push({ task: t, occKey: occKeyOf(t, date), remaining: t.minutes, partsDone: 0, firstDate: date, inbox: true });
      }
    }
    // 前一天没排完的（继续排剩余分钟）
    while (carried.length) {
      const c = carried.shift();
      if (c.remaining > 0 && !finishedTaskIds.has(c.task.id)) items.push(c);
    }

    // 去重（同一 occKey 只排一次）
    const seen = new Set();
    const pool = items.filter((it) => {
      if (seen.has(it.occKey)) return false;
      seen.add(it.occKey);
      return !occDone(it.task, date);
    });

    let used = 0;
    const capLeft = () => Math.max(0, (settings.dayCap || DAY_MIN) - used);

    // 先放手动调整（override）的块
    const pinned = [];
    for (const it of pool) {
      const ov = overrides[it.occKey] || overrides[it.task.id];
      if (!ov || ov.date !== date) continue;
      const start = Math.max(0, ov.start);
      const minutes = Math.max(1, Math.min(ov.end ? ov.end - ov.start : it.remaining, it.remaining));
      const end = start + minutes;
      const entry = {
        ...it.task,
        date,
        occKey: it.occKey,
        start,
        end,
        part: it.partsDone + 1,
        parts: it.partsDone + 1,
        locked: true,
        score: 1,
      };
      day.placed.push(entry);
      pinned.push(it);
      used += minutes;
      it.remaining -= minutes;
      it.partsDone += 1;
      free = subtractBusy(free, [{ start: Math.max(0, start - settings.gap), end: end + settings.gap }]);
      const recs = placedById.get(it.task.id) || [];
      recs.push({ date, start, end });
      placedById.set(it.task.id, recs);
      markProgress(it);
      if (it.remaining > 0) deferOrFail(it, "手动调整只覆盖了一部分");
    }
    const pinnedKeys = new Set(pinned.map((p) => p.occKey));
    const rest = pool.filter((it) => !pinnedKeys.has(it.occKey) && it.remaining > 0);

    // 排序：依赖深度优先，其次当前最佳可得分数
    const mkCtx = (it, chunk) => ({
      date,
      from: Math.max(now.date === date ? now.minutes : 0, 0),
      gap: settings.gap,
      minChunk: settings.split.min,
      step: settings.step || 15,
      weights: { ...DEFAULT_WEIGHTS, ...(settings.weights || {}) },
      settings,
      effPri,
      effDue,
      previous,
      occKey: it.occKey,
      dueHard: !!(it.task.dueHard && it.task.due),
    });

    const scored = rest.map((it) => {
      const chunk = Math.min(it.remaining, settings.split.maxChunk || it.remaining);
      const best = bestPlacement({ ...it, chunk, minStart: 0 }, free, mkCtx(it, chunk));
      return { it, score: best ? best.score : -1, depth: depth.get(it.task.id) || 0 };
    });
    scored.sort((a, b) => a.depth - b.depth || b.score - a.score || (b.it.task.priority || 2) - (a.it.task.priority || 2));

    for (const { it } of scored) {
      if (it.remaining <= 0) continue;
      if (capLeft() < settings.split.min) {
        deferOrFail(it, "超出每日负载上限");
        continue;
      }

      // 依赖：前置没排完则顺延
      let minStart = 0;
      let blocked = false;
      for (const pid of pred.get(it.task.id) || []) {
        if (!byId.has(pid)) continue;
        const recs = placedById.get(pid) || [];
        const todayRec = recs.filter((r) => r.date === date).slice(-1)[0];
        if (todayRec) {
          minStart = Math.max(minStart, todayRec.end + settings.gap);
        } else if (recs.some((r) => r.date < date)) {
          // 已完成
        } else {
          const pTask = byId.get(pid);
          if (pTask && pTask.date && pTask.date > date) blocked = true;
          else if (!pTask || !pTask.repeat) blocked = true;
        }
      }
      if (blocked) {
        deferOrFail(it, "前置任务尚未安排");
        continue;
      }

      const allowSplit = settings.split.allow !== false;
      const maxChunk = settings.split.maxChunk || Infinity;
      const ctx = mkCtx(it, it.remaining);
      const dueVal = effDue.get(it.task.id);
      let latestEnd = Infinity;
      if (it.task.dueHard && dueVal != null) {
        const dd = new Date(dueVal);
        if (ymdOf(dd) === date) latestEnd = minuteOfDay(dd);
      }
      let settled = false;
      let guard = 0;

      while (it.remaining > 0 && guard++ < 24) {
        const partsLeft = settings.split.maxParts - it.partsDone;
        if (partsLeft <= 0) {
          deferOrFail(it, "拆分块数已达上限");
          settled = true;
          break;
        }
        if (capLeft() < settings.split.min) {
          deferOrFail(it, "超出每日负载上限");
          settled = true;
          break;
        }

        let desired = allowSplit
          ? Math.min(it.remaining, maxChunk, capLeft())
          : it.remaining;

        if (allowSplit && it.remaining > maxChunk) {
          const restMin = it.remaining - desired;
          if (restMin > 0 && restMin < settings.split.min) desired = it.remaining - settings.split.min;
          if (desired < settings.split.min) {
            deferOrFail(it, "拆分后不足最小时长");
            settled = true;
            break;
          }
        }
        if (desired > capLeft()) {
          deferOrFail(it, "超出每日负载上限");
          settled = true;
          break;
        }

        const best = bestPlacement({ ...it, chunk: desired, minStart }, free, ctx);
        if (best) {
          const r = takeAt(free, best.i, best.start, desired, settings.gap);
          it.partsDone += 1;
          it.remaining -= desired;
          used += desired;
          day.placed.push({
            ...it.task,
            date,
            occKey: it.occKey,
            start: r.start,
            end: r.end,
            part: it.partsDone,
            parts: it.partsDone,
            score: best.score,
            overdue: it.overdue || false,
          });
          const recs = placedById.get(it.task.id) || [];
          recs.push({ date, start: r.start, end: r.end });
          placedById.set(it.task.id, recs);
          assigned[it.task.id] = assigned[it.task.id] || date;
          markProgress(it);
          if (!allowSplit) break;
          continue;
        }

        if (allowSplit && partsLeft > 1) {
          // 整块放不下：当天多段填充
          const { plan } = allocateChunks(
            it.remaining,
            free,
            settings.split.min,
            maxChunk,
            capLeft(),
            minStart,
            latestEnd
          );
          if (plan.length) {
            const chunks = [];
            const sorted = plan.slice().sort((a, b) => a.start - b.start);
            const budgetParts = Math.min(sorted.length, partsLeft);
            let placedMin = 0;
            for (let n = budgetParts - 1; n >= 0; n--) {
              const p = sorted[n];
              const r = takeAt(free, p.i, p.start, p.minutes, settings.gap);
              placedMin += p.minutes;
              chunks.unshift({
                ...it.task,
                date,
                occKey: it.occKey,
                start: r.start,
                end: r.end,
                part: it.partsDone + n + 1,
                parts: it.partsDone + budgetParts,
                score: 0,
                overdue: it.overdue || false,
              });
              const recs = placedById.get(it.task.id) || [];
              recs.push({ date, start: r.start, end: r.end });
              placedById.set(it.task.id, recs);
              assigned[it.task.id] = assigned[it.task.id] || date;
            }
            it.partsDone += budgetParts;
            it.remaining -= placedMin;
            used += placedMin;
            day.placed.push(...chunks);
            markProgress(it);
            continue;
          }
        }

        deferOrFail(it, "时间不够");
        settled = true;
        break;
      }

      if (!settled) markProgress(it);
      if (!settled && it.remaining > 0) deferOrFail(it, "剩余部分未排完");

      free = free.filter((f) => f.end > f.start).sort((a, b) => a.start - b.start);
    }

    day.placed.sort((a, b) => a.start - b.start);
    day.planned = day.placed.reduce((s, p) => s + (p.end - p.start), 0);
  }

  // 窗口结束时仍未排完的
  for (const c of carried) {
    if (!unplaced.some((u) => u.task.id === c.task.id)) {
      unplaced.push({ task: c.task, date: null, reason: `还剩 ${c.remaining} 分钟没排下` });
    }
  }
  for (const t of inboxPool) {
    if (
      !activeTaskIds.has(t.id) &&
      !finishedTaskIds.has(t.id) &&
      !unplaced.some((u) => u.task.id === t.id)
    ) {
      unplaced.push({ task: t, date: null, reason: "窗口内没有足够时间" });
    }
  }

  return { byDate, unplaced, assigned };
}

// 固定时段是否落在某一天。item: { days:[0-6]|null, date:"YYYY-MM-DD"|null }
function fixedAppliesOn(item, dateStr) {
  if (item.date) return item.date === dateStr;
  const dow = dowOf(dateStr);
  return !item.days || item.days.length === 0 || item.days.includes(dow);
}

if (typeof module !== "undefined") {
  module.exports = {
    scheduleRange,
    fixedAppliesOn,
    repeatMatches,
    buildFree,
    workSegments,
    rangeDates,
    ymdOf,
    addDays,
    dowOf,
  };
}
