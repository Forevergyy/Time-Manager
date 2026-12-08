// 日历互通：导出稳定 UID 的 .ics、解析 .ics（含全天/跨天/基础 RRULE）、拉取订阅 URL。
// 限制：TZID 按本机时区处理；不支持 BYSETPOS 等复杂重复规则；订阅受浏览器 CORS 限制。

const icsPad = (n) => String(n).padStart(2, "0");
const icsYmd = (d) => `${d.getFullYear()}-${icsPad(d.getMonth() + 1)}-${icsPad(d.getDate())}`;
const icsEscape = (s) =>
  String(s)
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r?\n/g, "\\n");
const icsUnescape = (s) => s.replace(/\\n/gi, "\n").replace(/\\([,;\\])/g, "$1");

// items: [{ id?, name, start, end, date?, notes?, part?, parts? }]
// date 可统一传入，也可每个 item 自带。使用浮动时间（无 Z），日历按设备本地时区显示。
function buildICS(items, date, opts = {}) {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const hm = (m) => icsPad(Math.floor(m / 60)) + icsPad(m % 60) + "00";
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//TimeManager//CN",
    "CALSCALE:GREGORIAN",
    opts.calName ? `X-WR-CALNAME:${icsEscape(opts.calName)}` : "X-WR-CALNAME:日程",
  ];
  items.forEach((it, i) => {
    const day = it.date || date;
    if (!day) return;
    const ymd = day.replace(/-/g, "");
    const start = Math.max(0, Math.min(1440, it.start));
    const end = Math.max(start + 1, Math.min(1440, it.end));
    const uidBase = String(it.id || `${day}-${i}`).replace(/[^a-zA-Z0-9_-]/g, "");
    const summary =
      it.parts > 1 ? `${it.name}（${it.part}/${it.parts}）` : it.name;
    lines.push(
      "BEGIN:VEVENT",
      `UID:${uidBase}-${ymd}@time-manager`,
      `DTSTAMP:${stamp}`,
      `DTSTART:${ymd}T${hm(start)}`,
      `DTEND:${ymd}T${hm(end)}`,
      `SUMMARY:${icsEscape(summary)}`
    );
    if (it.notes) lines.push(`DESCRIPTION:${icsEscape(it.notes)}`);
    lines.push("END:VEVENT");
  });
  lines.push("END:VCALENDAR");
  return lines.join("\r\n");
}

// 解析单个日期值
function icsToDate(val, dateOnly) {
  if (dateOnly) {
    const m = String(val).match(/^(\d{4})(\d{2})(\d{2})$/);
    if (!m) return null;
    return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  }
  const m = String(val).match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number);
  return m[7] === "Z" ? new Date(Date.UTC(y, mo - 1, d, h, mi, s)) : new Date(y, mo - 1, d, h, mi, s);
}

function icsParseRule(val) {
  const out = {};
  String(val).split(";").forEach((part) => {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).toUpperCase()] = part.slice(i + 1);
  });
  return out;
}

const DOW_CODES = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };

function icsRruleDates(rule, start, windowEnd) {
  if (!rule || !rule.FREQ) return [start];
  const freq = rule.FREQ.toUpperCase();
  if (!["DAILY", "WEEKLY"].includes(freq)) return [start];
  const interval = Math.max(1, Number(rule.INTERVAL) || 1);
  const until = rule.UNTIL ? icsToDate(rule.UNTIL, /^\d{8}$/.test(rule.UNTIL)) : null;
  const count = rule.COUNT ? Math.max(1, Number(rule.COUNT)) : Infinity;
  const byday = rule.BYDAY
    ? rule.BYDAY.split(",").map((d) => DOW_CODES[d.trim().slice(-2)]).filter((d) => d >= 0)
    : [];

  const out = [];
  const cursor = new Date(start);
  const limit = new Date(Math.min(windowEnd.getTime(), start.getTime() + 1000 * 60 * 60 * 24 * 400));
  let guard = 0;

  if (freq === "DAILY") {
    while (cursor <= limit && out.length < count && guard++ < 800) {
      if (until && cursor > until) break;
      out.push(new Date(cursor));
      cursor.setDate(cursor.getDate() + interval);
    }
    return out;
  }

  // WEEKLY：按周推进，再在一周内展开 BYDAY
  const weekStart = new Date(start);
  weekStart.setDate(weekStart.getDate() - ((weekStart.getDay() + 6) % 7)); // 周一为基准
  const days = byday.length ? byday : [start.getDay()];
  for (let week = 0; guard++ < 800; week++) {
    const base = new Date(weekStart);
    base.setDate(base.getDate() + week * 7 * interval);
    if (base > limit) break;
    for (const dow of days) {
      const d = new Date(base);
      d.setDate(d.getDate() + ((dow + 6) % 7));
      d.setHours(start.getHours(), start.getMinutes(), start.getSeconds(), 0);
      if (d < start) continue;
      if (until && d > until) continue;
      if (d > limit) continue;
      if (out.length >= count) break;
      out.push(d);
    }
    if (out.length >= count) break;
  }
  return out.sort((a, b) => a - b);
}

function icsMinutesOf(d) {
  return d.getHours() * 60 + d.getMinutes();
}

// 把跨天事件切成每天一段
function icsPushSegments(out, name, startDate, endDate, source, opts = {}) {
  let cursor = new Date(startDate);
  let guard = 0;
  while (cursor < endDate && out.length < 5000 && guard++ < 60) {
    const dayStart = new Date(cursor);
    dayStart.setHours(0, 0, 0, 0);
    const nextDay = new Date(dayStart);
    nextDay.setDate(nextDay.getDate() + 1);
    const day = icsYmd(dayStart);
    const start = Math.max(0, icsMinutesOf(cursor));
    const isLast = endDate <= nextDay;
    const end = isLast ? Math.min(1440, icsMinutesOf(endDate) || 1440) : 1440;
    out.push({
      id: `${source || "ics"}-${day}-${start}`,
      date: day,
      name,
      start,
      end: end > start ? end : Math.min(1440, start + 1),
      source: source || "",
      allDay: !!opts.allDay,
    });
    cursor = nextDay;
  }
}

// 返回 [{ id, date, name, start, end, source, allDay }]
function parseICS(text, opts = {}) {
  const src = String(text).replace(/\r?\n[ \t]/g, "");
  const events = [];
  let cur = null;
  for (const line of src.split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx < 0) continue;
    const head = line.slice(0, idx);
    const key = head.split(";")[0].toUpperCase();
    const val = line.slice(idx + 1);
    if (key === "BEGIN" && val.toUpperCase() === "VEVENT") cur = {};
    else if (key === "END" && val.toUpperCase() === "VEVENT") {
      if (cur) events.push(cur);
      cur = null;
    } else if (cur) {
      if (key === "SUMMARY" || key === "DTSTART" || key === "DTEND" || key === "RRULE") {
        cur[key] = { head, val };
      }
    }
  }

  const now = new Date();
  const windowEnd = opts.windowEnd || new Date(now.getTime() + 1000 * 60 * 60 * 24 * 180);
  const out = [];

  for (const e of events) {
    if (!e.DTSTART) continue;
    const dateOnly = /VALUE=DATE/i.test(e.DTSTART.head) || /^\d{8}$/.test(e.DTSTART.val);
    const start = icsToDate(e.DTSTART.val, dateOnly);
    if (!start) continue;
    if (dateOnly) {
      start.setHours(0, 0, 0, 0);
      let end = new Date(start);
      end.setDate(end.getDate() + 1);
      if (e.DTEND && /^\d{8}$/.test(e.DTEND.val)) {
        const de = icsToDate(e.DTEND.val, true);
        if (de && de > start) end = de;
      }
      const rule = e.RRULE ? icsParseRule(e.RRULE.val) : null;
      for (const occ of icsRruleDates(rule, start, windowEnd)) {
        icsPushSegments(out, e.SUMMARY ? icsUnescape(e.SUMMARY.val) : "全天事件", occ, new Date(occ.getTime() + (end - start)), "", { allDay: true });
      }
      continue;
    }
    let end = e.DTEND ? icsToDate(e.DTEND.val, /VALUE=DATE/i.test(e.DTEND.head)) : null;
    if (!end || end <= start) end = new Date(start.getTime() + 30 * 60000);
    const duration = end - start;
    const rule = e.RRULE ? icsParseRule(e.RRULE.val) : null;
    const name = e.SUMMARY ? icsUnescape(e.SUMMARY.val) : "日历事件";
    for (const occ of icsRruleDates(rule, start, windowEnd)) {
      icsPushSegments(out, name, occ, new Date(occ.getTime() + duration), "");
    }
  }
  return out;
}

// 拉取订阅日历（webcal:// 自动转 https）。CORS 由日历服务器决定。
async function fetchICS(url) {
  const clean = String(url || "").trim().replace(/^webcal:\/\//i, "https://");
  if (!/^https?:\/\//i.test(clean)) throw new Error("请输入 http(s) 开头的日历地址");
  const res = await fetch(clean, { cache: "no-store" });
  if (!res.ok) throw new Error(`日历返回 ${res.status}`);
  return parseICS(await res.text());
}

if (typeof module !== "undefined") {
  module.exports = { buildICS, parseICS, fetchICS, icsYmd };
}
