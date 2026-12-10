export function parseArgs(argv) {
  const [command, ...tokens] = argv;
  const options = {};
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token.startsWith("--"))
      throw new Error(`Unexpected argument: ${token}`);
    const key = token.slice(2);
    const next = tokens[index + 1];
    if (!next || next.startsWith("--")) options[key] = true;
    else {
      options[key] = next;
      index += 1;
    }
  }
  return { command, options };
}

export function parseManifest(markdown) {
  const timezone = markdown.match(/- Timezone:\s*`([^`]+)`/)?.[1];
  if (timezone !== "Asia/Singapore")
    throw new Error("pull_data.md must declare timezone Asia/Singapore");
  const sources = [];
  for (const line of markdown.split(/\r?\n/)) {
    if (
      !line.startsWith("|") ||
      line.includes("---") ||
      line.includes("| Source |")
    )
      continue;
    const cells = line
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim().replaceAll("`", ""));
    const mode = cells[1]?.toLowerCase();
    if (cells.length >= 5 && ["yes", "pilot", "required"].includes(mode))
      sources.push({
        name: cells[0],
        adapterId: cells[2],
        version: "1.0",
        operatingMode: mode === "pilot" ? "pilot" : "required",
      });
  }
  if (!sources.length)
    throw new Error("pull_data.md contains no enabled sources");
  return { timezone, sources };
}

const singaporeDate = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Singapore",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

function parseSingaporeDate(current) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(current))
    throw new Error("--date must use YYYY-MM-DD");
  const start = new Date(`${current}T00:00:00+08:00`);
  if (Number.isNaN(start.valueOf()) || singaporeDate.format(start) !== current)
    throw new Error(`Invalid date: ${current}`);
  return start;
}

export function singaporeWindowForDays(
  dateText,
  daysAfterStart,
  { now = new Date() } = {},
) {
  const current = dateText ?? singaporeDate.format(now);
  const start = parseSingaporeDate(current);
  const end = new Date(start.valueOf() + daysAfterStart * 86_400_000);
  return {
    start: `${current}T00:00:00+08:00`,
    end: `${singaporeDate.format(end)}T23:59:59+08:00`,
    inclusive: true,
  };
}

export function singaporeWindowToMonthEnd(dateText, { now = new Date() } = {}) {
  const current = dateText ?? singaporeDate.format(now);
  parseSingaporeDate(current);
  const month = current.slice(0, 7);
  const lastDay = new Date(`${month}-01T00:00:00Z`);
  lastDay.setUTCMonth(lastDay.getUTCMonth() + 1, 0);
  return {
    start: `${current}T00:00:00+08:00`,
    end: `${singaporeDate.format(lastDay)}T23:59:59+08:00`,
    inclusive: true,
  };
}

export function singaporeCalendarMonth(month, { now = new Date() } = {}) {
  const selected = month ?? singaporeDate.format(now).slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(selected))
    throw new Error("--month must use YYYY-MM");
  return singaporeWindowToMonthEnd(`${selected}-01`);
}
