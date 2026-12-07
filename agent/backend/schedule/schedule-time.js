import { CronExpressionParser } from 'cron-parser';
import { DateTime, IANAZone } from 'luxon';

const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const days = ['日', '一', '二', '三', '四', '五', '六'];

function recurrenceError(message, missingFields = []) {
  return Object.assign(new Error(message), { missingFields });
}

export function validateRecurrence(input, { defaultTimeZone } = {}) {
  const { cron, timeZone: rawTimeZone, startsOn, endsOn } = input ?? {};
  const timeZone = (typeof rawTimeZone === 'string' && rawTimeZone.trim())
    ? rawTimeZone.trim()
    : (typeof defaultTimeZone === 'string' && defaultTimeZone.trim() ? defaultTimeZone.trim() : '');
  const match = typeof cron === 'string' && /^([0-5]?\d) ([01]?\d|2[0-3]) \* \* (\*|[0-6](?:-[0-6])?(?:,[0-6](?:-[0-6])?)*)$/.exec(cron.trim());
  if (!match) throw recurrenceError('请提供每天或指定星期的具体时间，每条规则每天最多执行一次。', ['cron']);
  if (typeof timeZone !== 'string' || !IANAZone.isValidZone(timeZone)) throw recurrenceError('请选择有效的站点时区。', ['timeZone']);
  const [, minute, hour, weekdays] = match;
  const expression = `${Number(minute)} ${Number(hour)} * * ${weekdays}`;
  const parsed = CronExpressionParser.parse(expression, { tz: timeZone });
  const selected = [...new Set(parsed.fields.dayOfWeek.values.map(day => day % 7))].sort((a, b) => a - b);
  const isEveryDay = selected.length === 7;
  const validDate = value => typeof value === 'string' && datePattern.test(value) && DateTime.fromISO(value, { zone: timeZone }).isValid;
  const hasValidStartsOn = validDate(startsOn);
  // Category 1 daily task ("每天 HH:MM" with no date bound) defaults to endsOn=null (until manually cancelled).
  const normalizedEndsOn = (isEveryDay && endsOn === undefined) ? null : endsOn;
  const hasValidEndsOn = normalizedEndsOn === null || validDate(normalizedEndsOn);

  if (!hasValidStartsOn && !hasValidEndsOn) {
    throw recurrenceError('请指定规则生效日期和有效期（具体截止日期，或明确选择直到手动取消）。', ['startsOn', 'endsOn']);
  }
  if (!hasValidStartsOn) {
    throw recurrenceError(isEveryDay ? '请指定规则生效日期（如从今天或明天开始）。' : '请指定规则生效日期。', ['startsOn']);
  }
  if (!hasValidEndsOn || (normalizedEndsOn !== null && normalizedEndsOn < startsOn)) {
    const msg = (normalizedEndsOn !== null && validDate(normalizedEndsOn) && normalizedEndsOn < startsOn)
      ? '规则结束日期不能早于生效日期，请重新指定有效期。'
      : '请指定有效期，或明确选择直到手动取消。';
    throw recurrenceError(msg, ['endsOn']);
  }
  const label = isEveryDay ? '每天'
    : selected.join(',') === '1,2,3,4,5' ? '每周一至周五'
      : selected.map(day => '周' + days[day % 7]).join('、');
  const executeTime = `${hour.padStart(2, '0')}:${minute.padStart(2, '0')}`;
  // Category 1: every day with no end date, which the dog runs natively from one create.
  const isDaily = isEveryDay && normalizedEndsOn === null;
  return { cron: expression, timeZone, startsOn, endsOn: normalizedEndsOn, hour: Number(hour), minute: Number(minute), executeTime, isDaily,
    label: `${label} ${hour.padStart(2, '0')}:${minute.padStart(2, '0')} · ${timeZone}` };
}

export function isDailyRecurrence(timing) {
  if (typeof timing?.isDaily === 'boolean') return timing.isDaily;
  try { return validateRecurrence(timing).isDaily; } catch { return false; }
}

export function nextOccurrence(rule, after) {
  const lower = DateTime.fromISO(rule.startsOn, { zone: rule.timeZone }).toMillis() - 1;
  const cursor = new Date(Math.max(lower, +after));
  const schedule = CronExpressionParser.parse(rule.cron, { currentDate: cursor, tz: rule.timeZone });
  for (let attempts = 0; attempts < 8; attempts++) {
    const local = DateTime.fromJSDate(schedule.next().toDate(), { zone: rule.timeZone });
    if (rule.endsOn && local.toISODate() > rule.endsOn) return null;
    if (local.hour !== rule.hour || local.minute !== rule.minute) continue;
    const first = local.getPossibleOffsets().sort((a, b) => a.toMillis() - b.toMillis())[0];
    if (first.toMillis() > +cursor) return first.toJSDate();
  }
  return null;
}

export function localDay(rule, time) {
  return DateTime.fromJSDate(new Date(time), { zone: rule.timeZone }).toISODate();
}

export function sendTime(rule, planned) {
  return DateTime.fromJSDate(new Date(planned), { zone: rule.timeZone }).minus({ days: 1 }).toJSDate();
}

export function occurrenceOn(rule, day) {
  if (typeof day !== 'string' || !datePattern.test(day)) return null;
  const start = DateTime.fromISO(day, { zone: rule.timeZone });
  if (!start.isValid) return null;
  const occurrence = nextOccurrence(rule, new Date(start.toMillis() - 1));
  return occurrence && localDay(rule, occurrence) === day ? occurrence : null;
}

// When the single create(is_daily=true) is sent: now if the rule already started, otherwise the day before the first run.
export function dailyActivationTime(timing, now = new Date()) {
  if (timing.startsOn <= localDay(timing, now)) return new Date(now);
  const first = occurrenceOn(timing, timing.startsOn);
  return first ? sendTime(timing, first) : new Date(now);
}
