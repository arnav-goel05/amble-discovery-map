const MONTHS = new Map([
  ["jan", 1],
  ["january", 1],
  ["feb", 2],
  ["february", 2],
  ["mar", 3],
  ["march", 3],
  ["apr", 4],
  ["april", 4],
  ["may", 5],
  ["jun", 6],
  ["june", 6],
  ["jul", 7],
  ["july", 7],
  ["aug", 8],
  ["august", 8],
  ["sep", 9],
  ["sept", 9],
  ["september", 9],
  ["oct", 10],
  ["october", 10],
  ["nov", 11],
  ["november", 11],
  ["dec", 12],
  ["december", 12],
]);

const MONTH_PATTERN =
  "Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?";
const STRICT_ISO_OFFSET =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;

const pad = (value) => String(value).padStart(2, "0");

export function strictIsoOffsetTimestamp(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!STRICT_ISO_OFFSET.test(text) || !Number.isFinite(Date.parse(text)))
    return null;
  return text;
}

export function normalizeSingaporeTimestamp(
  value,
  { endOfDay = false, fallbackTime = null } = {},
) {
  if (typeof value !== "string" || !value.trim()) return null;
  const text = value.trim();
  const strict = strictIsoOffsetTimestamp(text);
  if (strict) return strict;
  const isoDate = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (isoDate) {
    const clock = parseClock(fallbackTime);
    return `${isoDate[1]}-${isoDate[2]}-${isoDate[3]}T${
      clock ? `${clock}:00` : endOfDay ? "23:59:59" : "00:00:00"
    }+08:00`;
  }
  const human = text.match(
    new RegExp(
      `^(?:[A-Za-z]+,?\\s+)?(\\d{1,2})\\s+(${MONTH_PATTERN})[,]?\\s+(\\d{4})(?:[,]?\\s+(\\d{1,2})(?:(?::|\\.)(\\d{2}))?\\s*(am|pm)?)?$`,
      "i",
    ),
  );
  const monthFirst = text.match(
    new RegExp(
      `^(?:[A-Za-z]+,?\\s+)?(${MONTH_PATTERN})\\s+(\\d{1,2})[,]?\\s+(\\d{4})(?:[,]?\\s+(\\d{1,2})(?:(?::|\\.)(\\d{2}))?\\s*(am|pm)?)?(?:\\s+\\+08(?::00)?)?$`,
      "i",
    ),
  );
  const compact = text.match(
    new RegExp(`^(\\d{1,2})\\s+(${MONTH_PATTERN})\\s+[’']?(\\d{2})$`, "i"),
  );
  if (!human && !monthFirst && !compact) return null;
  const day = Number(human?.[1] ?? monthFirst?.[2] ?? compact[1]);
  const month = MONTHS.get(
    (human?.[2] ?? monthFirst?.[1] ?? compact[2]).toLowerCase(),
  );
  const rawYear = Number(human?.[3] ?? monthFirst?.[3] ?? compact[3]);
  const year = rawYear < 100 ? 2000 + rawYear : rawYear;
  if (!month || !validCalendarDate(year, month, day)) return null;
  const fallbackClock = parseClock(fallbackTime);
  let clock = fallbackClock
    ? `${fallbackClock}:00`
    : endOfDay
      ? "23:59:59"
      : "00:00:00";
  const time = human ?? monthFirst ?? compact;
  if (time[4]) {
    let hour = Number(time[4]);
    const minute = Number(time[5] ?? 0);
    const meridiem = time[6]?.toLowerCase();
    if (meridiem) {
      if (hour < 1 || hour > 12) return null;
      if (hour === 12) hour = 0;
      if (meridiem === "pm") hour += 12;
    }
    if (hour > 23 || minute > 59) return null;
    clock = `${pad(hour)}:${pad(minute)}:00`;
  }
  return `${year}-${pad(month)}-${pad(day)}T${clock}+08:00`;
}

function validCalendarDate(year, month, day) {
  const value = new Date(Date.UTC(year, month - 1, day));
  return (
    value.getUTCFullYear() === year &&
    value.getUTCMonth() === month - 1 &&
    value.getUTCDate() === day
  );
}

export function parseClock(value) {
  if (typeof value !== "string") return null;
  // A clock before a shared meridiem is ambiguous (7–8 pm may span AM/PM).
  if (
    /\b\d{1,2}(?:(?::|\.)\d{2})?\s*[-–—]\s*\d{1,2}(?:(?::|\.)\d{2})?\s*(?:am|pm)\b/i.test(
      value,
    )
  )
    return null;
  const match = value.match(
    /(?<![\d:.])(\d{1,2})(?:(?::|\.)(\d{2}))?\s*(am|pm)\b|(?<![\d:.])(\d{1,2}):(\d{2})(?![\d:.])/i,
  );
  if (!match) return null;
  let hour = Number(match[1] ?? match[4]);
  const minute = Number(match[2] ?? match[5] ?? 0);
  if (minute > 59) return null;
  if (match[3]) {
    if (hour < 1 || hour > 12) return null;
    if (hour === 12) hour = 0;
    if (match[3].toLowerCase() === "pm") hour += 12;
  } else if (hour > 23) return null;
  return `${pad(hour)}:${pad(minute)}`;
}

function dateMatches(text) {
  const full = new RegExp(
    `\\b(\\d{1,2})\\s+(${MONTH_PATTERN})\\s*(\\d{4})?\\b`,
    "gi",
  );
  const matches = [...text.matchAll(full)].map((match) => ({
    day: Number(match[1]),
    month: MONTHS.get(match[2].toLowerCase()),
    year: match[3] ? Number(match[3]) : null,
    index: match.index,
    endIndex: match.index + match[0].length,
    raw: match[0],
  }));

  // A trailing month and year can qualify any number of explicitly listed days.
  const sharedPattern = new RegExp(
    `(?<![\\d:.])\\b((?:\\d{1,2}\\s*(?:,|&|and)\\s*)+\\d{1,2})\\s+(${MONTH_PATTERN})\\s+(\\d{4})\\b`,
    "gi",
  );
  for (const shared of text.matchAll(sharedPattern)) {
    const month = MONTHS.get(shared[2].toLowerCase());
    for (const day of shared[1].matchAll(/\d{1,2}/g)) {
      const index = shared.index + day.index;
      const last = day.index + day[0].length === shared[1].length;
      matches.push({
        day: Number(day[0]),
        month,
        year: Number(shared[3]),
        index,
        endIndex: last
          ? shared.index + shared[0].length
          : index + day[0].length,
        raw: last ? `${day[0]} ${shared[2]} ${shared[3]}` : day[0],
      });
    }
  }

  return [
    ...new Map(
      matches
        .sort((a, b) => a.index - b.index)
        .map((item) => [`${item.index}:${item.day}:${item.month}`, item]),
    ).values(),
  ];
}

export function parseEnumeratedSchedule(displayText) {
  const text =
    typeof displayText === "string"
      ? displayText.replace(/\s+/g, " ").trim()
      : "";
  // Shorthand ranges are bounds, not evidence of individual performances.
  if (
    new RegExp(
      `\\b\\d{1,2}\\s*(?:[-–—]|to|until|through)\\s*\\d{1,2}\\s+(?:${MONTH_PATTERN})\\s+\\d{4}\\b`,
      "i",
    ).test(text)
  )
    return { performances: [], reasonCode: "date_range" };
  const years = text.match(/\b20\d{2}\b/g) ?? [];
  const enumerationEvidence =
    text.includes("&") ||
    /\band\b/i.test(text) ||
    years.length >= 2 ||
    new RegExp(
      `\\b\\d{1,2}\\s*,\\s*\\d{1,2}(?:\\s*,\\s*\\d{1,2})*\\s+(?:${MONTH_PATTERN})\\s+\\d{4}\\b`,
      "i",
    ).test(text);
  if (!text || !enumerationEvidence)
    return { performances: [], reasonCode: "not_enumerated" };

  const matches = dateMatches(text);
  if (matches.length < 2)
    return { performances: [], reasonCode: "enumeration_not_parsed" };
  // Date ranges are not enumerated sessions; clock ranges within a date are.
  if (
    matches
      .slice(0, -1)
      .some((item, index) =>
        /^\s*(?:,?\s*\d{1,2}(?:(?::|\.)\d{2})?\s*(?:am|pm|:\d{2}))?\s*(?:[-–—]|to|until|through)\s*$/i.test(
          text.slice(item.endIndex, matches[index + 1].index),
        ),
      )
  )
    return { performances: [], reasonCode: "date_range" };
  const globalYear = matches.findLast((item) => item.year)?.year;
  if (!globalYear)
    return { performances: [], reasonCode: "enumeration_missing_year" };
  for (let index = matches.length - 1; index >= 0; index -= 1) {
    if (matches[index].year == null) {
      const next = matches[index + 1];
      matches[index].year = next
        ? next.year - (matches[index].month > next.month ? 1 : 0)
        : globalYear;
    }
  }

  // Bind each explicit clock or fully specified range to its preceding date.
  // Do not infer a meridiem for either side of a partially specified range.
  const clockToken =
    "(?:\\d{1,2}(?:(?::|\\.)\\d{2})?\\s*(?:am|pm)|\\d{1,2}:\\d{2})";
  const tokenPattern = new RegExp(
    `\\b${clockToken}\\b(?:\\s*(?:[-–—]|to)\\s*\\b${clockToken}\\b)?`,
    "gi",
  );
  const ambiguousRange =
    /\b(?:\d{1,2}(?:(?::|\.)\d{2})?\s*(?:[-–—]|to)\s*\d{1,2}(?:(?::|\.)\d{2})?\s*(?:am|pm)|\d{1,2}(?:(?::|\.)\d{2})?\s*(?:am|pm)\s*(?:[-–—]|to)\s*\d{1,2}(?![\d:.]|\s*(?:am|pm)\b))\b/gi;
  const clauses = matches.map((item, index) =>
    text.slice(item.endIndex, matches[index + 1]?.index ?? text.length),
  );
  // A clock-shaped token that cannot be interpreted must not silently turn
  // into a date-only session (or leave another clock in its range intact).
  const clockCandidates = /\b\d+(?:(?::|\.)\d+)?\s*(?:am|pm)\b|\b\d+:\d+\b/gi;
  if (
    clauses.some((clause) =>
      [...clause.matchAll(clockCandidates)].some(
        ([token]) =>
          !/^(?:\d{1,2}(?:(?::|\.)\d{2})?\s*(?:am|pm)|\d{1,2}:\d{2})$/i.test(
            token,
          ) || !parseClock(token),
      ),
    )
  )
    return { performances: [], reasonCode: "enumeration_invalid_time" };
  const readTimes = (clause) => {
    const safe = clause.replace(ambiguousRange, (value) =>
      " ".repeat(value.length),
    );
    return [...safe.matchAll(tokenPattern)]
      .map(([raw]) => {
        const parts = raw.split(/\s*(?:[-–—]|\bto\b)\s*/i);
        const start = parseClock(parts[0]);
        const end = parts.length === 2 ? parseClock(parts[1]) : null;
        return start && (parts.length === 1 || end) ? { start, end } : null;
      })
      .filter(Boolean);
  };
  const times = clauses.map(readTimes);
  // A trailing clock after a shorthand date list does not say which dates it
  // belongs to. Keep the dates, but send the association for review.
  const hasAmbiguousRange = clauses.map((clause) => {
    ambiguousRange.lastIndex = 0;
    return ambiguousRange.test(clause);
  });
  const ambiguousSharedTimes =
    times.slice(0, -1).every((entries) => entries.length === 0) &&
    hasAmbiguousRange.slice(0, -1).every((value) => !value) &&
    (times.at(-1).length > 0 || hasAmbiguousRange.at(-1));
  const performances = matches.flatMap((item, index) => {
    if (!item.month || !validCalendarDate(item.year, item.month, item.day))
      return [null];
    const date = `${item.year}-${pad(item.month)}-${pad(item.day)}`;
    const needsReview = ambiguousSharedTimes || hasAmbiguousRange[index];
    const entries = needsReview
      ? [{ start: null, end: null }]
      : times[index].length
        ? times[index]
        : [{ start: null, end: null }];
    return entries.map(({ start, end }) => {
      let endDate = date;
      if (end && end < start) {
        const next = new Date(
          Date.UTC(item.year, item.month - 1, item.day + 1),
        );
        endDate = `${next.getUTCFullYear()}-${pad(next.getUTCMonth() + 1)}-${pad(next.getUTCDate())}`;
      }
      return {
        startDateTime: start ? `${date}T${start}:00+08:00` : date,
        endDateTime: end ? `${endDate}T${end}:00+08:00` : null,
        dateText: date,
        timeText: start ? (end ? `${start} - ${end}` : start) : null,
        schedule: {
          kind: "exact",
          startPrecision: start ? "time" : "date",
          displayText: needsReview ? text : item.raw,
          evidenceReasonCode: needsReview
            ? "ambiguous_date_time_association"
            : "enumerated_dates_parsed",
        },
      };
    });
  });
  if (performances.some((item) => item == null))
    return { performances: [], reasonCode: "enumeration_invalid_date" };
  const unique = [
    ...new Map(
      performances.map((item) => [
        JSON.stringify([item.startDateTime, item.endDateTime]),
        item,
      ]),
    ).values(),
  ];
  return unique.length >= 2
    ? {
        performances: unique,
        reasonCode: unique.some(
          (item) =>
            item.schedule.evidenceReasonCode ===
            "ambiguous_date_time_association",
        )
          ? "ambiguous_date_time_association"
          : "enumerated_dates_parsed",
      }
    : { performances: [], reasonCode: "enumeration_not_distinct" };
}

export function explicitContinuousSchedule(displayText) {
  return /\b(?:daily|every day|open throughout|available throughout|continuous(?:ly)?|valid from)\b/i.test(
    String(displayText ?? ""),
  );
}

export function officialProductAuthorityRefs({
  source,
  sourceId,
  bookingUrl,
  detailUrl,
} = {}) {
  const refs = new Set();
  if (source === "SISTIC" && sourceId)
    refs.add(`sistic:${String(sourceId).trim().toLowerCase()}`);
  for (const value of [bookingUrl, detailUrl]) {
    try {
      const url = new URL(value);
      const host = url.hostname.replace(/^www\./, "").toLowerCase();
      if (!["sistic.com.sg", "ticketing.sistic.com.sg"].includes(host))
        continue;
      const parts = url.pathname.split("/").filter(Boolean);
      const alias =
        parts.at(-1) === "booking" ? null : parts.at(-1)?.toLowerCase();
      if (alias && !["event-details", "events"].includes(alias))
        refs.add(`sistic:${alias}`);
    } catch {
      // Only valid official product URLs create authority references.
    }
  }
  return [...refs].sort();
}
