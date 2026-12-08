// 排程核心：把任务按优先级依次放进一天的空闲时段。纯函数，无 DOM 依赖。
// 时间单位均为“从当天 0 点起的分钟数”。
//
// tasks: [{ id, name, minutes, priority }]  priority: 3 高 / 2 中 / 1 低
// busy:  [{ start, end }]                    固定占用段，如午饭、通勤
// opts:  { dayStart, dayEnd, gap, nowMin }  默认 9:00–22:00，任务间缓冲 10 分钟
//
// 返回 { placed: [{...task, start, end}], unplaced: [task] }

function schedule(tasks, busy = [], opts = {}) {
  const dayStart = opts.dayStart ?? 9 * 60;
  const dayEnd = opts.dayEnd ?? 22 * 60;
  const gap = opts.gap ?? 10;
  const from = Math.max(dayStart, opts.nowMin ?? 0);

  // 1. 计算初始空闲区间，再逐个扣除固定占用段
  let free = [{ start: from, end: dayEnd }];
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

  // 2. 高优先级先排；同优先级时长任务先排（大块先占位，小块填缝）
  const order = [...tasks].sort(
    (a, b) => b.priority - a.priority || b.minutes - a.minutes
  );

  // 3. 每个任务放进第一个够长的空闲段最前面，之后留 gap 分钟缓冲
  const placed = [];
  const unplaced = [];
  for (const t of order) {
    const idx = free.findIndex((f) => f.end - f.start >= t.minutes);
    if (idx === -1) {
      unplaced.push(t);
      continue;
    }
    const f = free[idx];
    const start = f.start;
    const end = start + t.minutes;
    placed.push({ ...t, start, end });

    const restStart = Math.min(end + gap, f.end);
    const rest = { start: restStart, end: f.end };
    free.splice(idx, 1, ...(rest.end > rest.start ? [rest] : []));
  }

  placed.sort((a, b) => a.start - b.start);
  return { placed, unplaced };
}

if (typeof module !== "undefined") {
  module.exports = { schedule };
}
