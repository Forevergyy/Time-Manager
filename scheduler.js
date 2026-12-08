// 排程核心（纯函数，无 DOM 依赖）。时间单位：当天 0 点起的分钟数。
//
// 思路（参考 Flow Calendar 的“每次变更全局重排”和 FluidCalendar 的空位填充）：
//  1. 扣除固定/日历占用，得到当天空闲段。
//  2. 全部任务统一排序后整体重排，而不是把新任务追加到队尾：
//     优先级高的先排；同优先级时长的先排（大块先占位，小块回填缝隙）。
//  3. 单个空闲段放得下就整块放入；放不下且允许拆分时，拆成若干不小于 minChunk 的块。
//  4. 全部放不下的任务进入 unplaced，不静默丢弃。
//
// tasks: [{ id, name, minutes, priority(3高/2中/1低), splittable? }]
// busy : [{ start, end }]
// opts : { dayStart, dayEnd, gap, minChunk, nowMin }
// 返回 { placed: [{...task, start, end, part, parts}], unplaced: [task] }

function subtractBusy(free, busy) {
  for (const b of busy) {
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
  return free.sort((a, b) => a.start - b.start);
}

function schedule(tasks, busy = [], opts = {}) {
  const dayStart = opts.dayStart ?? 9 * 60;
  const dayEnd = opts.dayEnd ?? 22 * 60;
  const gap = opts.gap ?? 10;
  const minChunk = opts.minChunk ?? 25;
  const from = Math.max(dayStart, opts.nowMin ?? 0);

  let free = from < dayEnd ? subtractBusy([{ start: from, end: dayEnd }], busy) : [];

  const order = [...tasks].sort(
    (a, b) => b.priority - a.priority || b.minutes - a.minutes || String(a.id).localeCompare(String(b.id))
  );

  const placed = [];
  const unplaced = [];

  // 占用 free[i] 的开头 c 分钟，返回该块的起止，并留出 gap 缓冲
  const take = (i, c) => {
    const f = free[i];
    const start = f.start;
    f.start = Math.min(start + c + gap, f.end);
    return { start, end: start + c };
  };

  for (const t of order) {
    // 先找一个能整块放下的空闲段
    const whole = free.findIndex((f) => f.end - f.start >= t.minutes);
    if (whole !== -1) {
      const r = take(whole, t.minutes);
      placed.push({ ...t, ...r, part: 1, parts: 1 });
    } else if (t.splittable === false) {
      unplaced.push(t);
    } else {
      // 模拟拆分：每块不小于 minChunk，且不留下小于 minChunk 的尾巴
      let remaining = t.minutes;
      const plan = [];
      for (let k = 0; k < free.length && remaining > 0; k++) {
        const len = free[k].end - free[k].start;
        if (len < minChunk) continue;
        let c = Math.min(len, remaining);
        const left = remaining - c;
        if (left > 0 && left < minChunk) c = remaining - minChunk;
        if (c < minChunk) continue;
        plan.push({ k, c });
        remaining -= c;
      }
      if (remaining > 0 || plan.length < 2) {
        unplaced.push(t);
      } else {
        plan.forEach((p, n) => {
          const r = take(p.k, p.c);
          placed.push({ ...t, ...r, minutes: p.c, part: n + 1, parts: plan.length });
        });
      }
    }
    free = free.filter((f) => f.end > f.start);
  }

  placed.sort((a, b) => a.start - b.start);
  return { placed, unplaced };
}

// 固定时段是否落在某一天。item: { days:[0-6]|null, date:"YYYY-MM-DD"|null }；dateStr: "YYYY-MM-DD"
function fixedAppliesOn(item, dateStr) {
  if (item.date) return item.date === dateStr;
  const [y, m, d] = dateStr.split("-").map(Number);
  const dow = new Date(y, m - 1, d).getDay();
  return !item.days || item.days.length === 0 || item.days.includes(dow);
}

if (typeof module !== "undefined") {
  module.exports = { schedule, fixedAppliesOn };
}
