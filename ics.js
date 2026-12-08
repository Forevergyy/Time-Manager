// 日历互通：导出 .ics（iPhone 打开即可加入“日历”）；解析 .ics 导入当天事件。
// 限制：不展开重复规则（RRULE），跳过全天事件；TZID 指定的时间按本机本地时间处理。

const pad2 = (n) => String(n).padStart(2, "0");
const ymdOf = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;

function icsEscape(s) {
  return String(s)
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r?\n/g, "\\n");
}

function icsUnescape(s) {
  return s.replace(/\\n/gi, "\n").replace(/\\([,;\\])/g, "$1");
}

// items: [{ name, start, end }]，start/end 为当天分钟数；date 为 "YYYY-MM-DD"
// 使用“浮动时间”（无 Z 后缀），日历会按设备本地时区显示。
function buildICS(items, date) {
  const ymd = date.replace(/-/g, "");
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const hm = (m) => pad2(Math.floor(m / 60)) + pad2(m % 60) + "00";
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//TimeManager//CN", "CALSCALE:GREGORIAN"];
  items.forEach((it, i) => {
    lines.push(
      "BEGIN:VEVENT",
      `UID:${stamp}-${i}@time-manager`,
      `DTSTAMP:${stamp}`,
      `DTSTART:${ymd}T${hm(it.start)}`,
      `DTEND:${ymd}T${hm(it.end)}`,
      `SUMMARY:${icsEscape(it.name)}`,
      "END:VEVENT"
    );
  });
  lines.push("END:VCALENDAR");
  return lines.join("\r\n");
}

function toDate(v) {
  const m = v.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number);
  return m[7] === "Z" ? new Date(Date.UTC(y, mo - 1, d, h, mi, s)) : new Date(y, mo - 1, d, h, mi, s);
}

// 返回 [{ date, name, start, end }]；start/end 为所在日期的分钟数，跨天截断到 0 或 1440
function parseICS(text) {
  const src = text.replace(/\r?\n[ \t]/g, "");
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
    } else if (cur && (key === "SUMMARY" || key === "DTSTART" || key === "DTEND")) {
      cur[key] = { head, val };
    }
  }
  const out = [];
  for (const e of events) {
    if (!e.DTSTART || !e.DTEND) continue;
    if (/VALUE=DATE/i.test(e.DTSTART.head) || /^\d{8}$/.test(e.DTSTART.val)) continue;
    const s = toDate(e.DTSTART.val);
    const en = toDate(e.DTEND.val);
    if (!s || !en || en <= s) continue;
    const date = ymdOf(s);
    const start = s.getHours() * 60 + s.getMinutes();
    const end = ymdOf(en) === date ? en.getHours() * 60 + en.getMinutes() : 1440;
    out.push({
      date,
      name: e.SUMMARY ? icsUnescape(e.SUMMARY.val) : "日历事件",
      start,
      end,
    });
  }
  return out;
}

if (typeof module !== "undefined") {
  module.exports = { buildICS, parseICS, ymdOf };
}
