/**
 * Applications on the two stores: the daily reminder (每日提醒) and overdue
 * todos. Pure helpers; PersonalAgent runs them in its single writer.
 *
 * Daily reminder: once per local day at the brief time (default 08:30, weekends
 * too), built by IM from its records — no model call. Sent at most once a day;
 * a day missed until noon (bot offline) is skipped, not sent late. Nothing to
 * say, nothing sent.
 *
 * Overdue: a todo past its due is reminded once — a timed due (18:00) at that
 * moment, a date-only due in the next morning's reminder — and the user decides:
 * 延期 / 完成 / 删. No answer within 24 hours of the reminder being *sent*
 * deletes it (an unsent reminder never starts the clock); the next daily
 * reminder says what was deleted.
 */
import { localDate, localClock, formatDue, sortTodos, todoLine, dueBucket } from './todos.mjs';
import { parseAt } from './schedules.mjs';
import { taskState } from './task-store.mjs';
import { taskName } from './wechat-format.mjs';
import { ticketLine, ticketHint } from './human-tasks.mjs';

const DAY = 24 * 60 * 60 * 1000;
export const OVERDUE_GRACE_MS = DAY;
export const BRIEF_LATEST_MINUTE = 12 * 60;
const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];
const pad = n => String(n).padStart(2, '0');

/** "08:30" → minutes after midnight; "off" / "" → null. */
export function parseBriefTime(text) {
  const raw = String(text ?? '').trim();
  if (!raw || /^(off|false|0)$/i.test(raw)) return null;
  const m = /^(\d{1,2}):(\d{2})$/.exec(raw);
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw new Error(`IM_BRIEF_TIME 应为 HH:mm 或 off：${raw}`);
  return Number(m[1]) * 60 + Number(m[2]);
}
export { localClock };
const addDays = (date, days) => { const [y, mo, d] = date.split('-').map(Number); const t = new Date(Date.UTC(y, mo - 1, d + days)); return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`; };
const dayLabel = (date, now, timeZone) => formatDue({ date }, now, timeZone);

/**
 * Is this todo newly overdue (not yet reminded)? A timed due once its moment
 * passes; a date-only due from the brief time of a later day on, so the
 * reminder never comes in the middle of the night.
 */
export function newlyOverdue(todo, now, timeZone, briefMinute, ownerClock) {
  if (!['open', 'waiting'].includes(todo.status) || todo.overdue || !todo.due) return false;
  if (todo.due.at) return todo.due.at <= now;
  const clock = ownerClock ?? localClock(now, timeZone);
  return todo.due.date < clock.date && clock.minute >= (briefMinute ?? 8 * 60 + 30);
}

/** The one-time overdue reminder. */
export function overdueNotice(todo, now, timeZone) {
  return [`⏰ ${todo.id} 已过期 · ${todo.target ? `【${todo.target}】` : ''}${todo.title}`,
    `截止：${formatDue(todo.due, now, timeZone)}`,
    `延期回复“延期 ${todo.id} 3天”或“延期 ${todo.id} 到 ${dayLabel(addDays(localDate(now, timeZone), 3), now, timeZone).slice(0, 5)}”，做完了回复“完成 ${todo.id}”，不要了回复“删 ${todo.id}”。`,
    '24 小时内不回复将自动删除。'].join('\n');
}

/**
 * The daily reminder, or null when there is nothing to say. `overdueNew` are
 * the todos this message reminds as overdue (the caller marks them).
 */
export function briefText({ todos, overdueNew, followups = [], tasks = [], tickets = [], schedules = [], deleted = [], now, timeZone }) {
  const clock = localClock(now, timeZone), [, mo, d] = clock.date.split('-');
  const weekday = WEEKDAYS[new Date(`${clock.date}T00:00:00Z`).getUTCDay()];
  const open = sortTodos(todos.filter(t => ['open', 'waiting'].includes(t.status) && !t.overdue && !overdueNew.includes(t)), now, timeZone);
  const pendingOverdue = todos.filter(t => t.overdue && ['open', 'waiting'].includes(t.status));
  const weekEnd = addDays(clock.date, 7);
  const sections = [];
  const add = (title, lines) => { if (lines.length) sections.push([title, lines]); };
  add('已过期，请决定（24 小时内不回复将自动删除）', overdueNew.map(t => `• ${todoLine(t, now, timeZone)}`));
  add('过期待你决定', pendingOverdue.map(t => `• ${todoLine(t, now, timeZone)}`));
  add('人工工单（等你回填）', tickets.length ? [...tickets.slice(0, 8).map(t => ticketLine(t, now)), ...(tickets.length > 8 ? [`• ……另有 ${tickets.length - 8} 张`] : []), ticketHint(tickets)] : []);
  add('今天', open.filter(t => t.status === 'open' && dueBucket(t, now, timeZone) === 'today').map(t => `• ${todoLine(t, now, timeZone)}`));
  add('接下来 7 天', open.filter(t => t.status === 'open' && dueBucket(t, now, timeZone) === 'upcoming' && (t.due.date || localDate(t.due.at, timeZone)) <= weekEnd)
    .map(t => `• ${todoLine(t, now, timeZone)}`));
  add('等别人', open.filter(t => t.status === 'waiting').map(t => `• ${todoLine(t, now, timeZone)}`));
  const inbox = todos.filter(t => t.status === 'inbox'), drafts = inbox.filter(t => t.acceptPending).length;
  if (inbox.length) add('待整理', [`• ${inbox.length - drafts ? `${inbox.length - drafts} 条待确认` : ''}${inbox.length - drafts && drafts ? '，' : ''}${drafts ? `${drafts} 条等你补充日期` : ''}，回复“待办”查看`]);
  const todayEnd = parseAt(`${addDays(clock.date, 1)} 00:00`, now, { timeZone });
  add('今天的提醒', schedules.filter(s => s.nextAt >= now && s.nextAt < todayEnd).sort((a, b) => a.nextAt - b.nextAt)
    .map(s => `• ${(c => `${pad(Math.floor(c.minute / 60))}:${pad(c.minute % 60)}`)(localClock(s.nextAt, timeZone))} ${String(s.text).replace(/\s+/g, ' ').slice(0, 60)}（${s.id}）`));
  add('工作任务', tasks.filter(t => !taskState(t).terminal).slice(0, 8).map(t => `• ${t.id} · ${taskState(t).label} · ${taskName(t)}`));
  add('没做完的事', followups.slice(0, 5).map(f => `• ${f.id} ${String(f.request || '').split('\n')[0].slice(0, 40)}（回复“继续 ${f.id}”接着做）`));
  add('已自动删除（过期 24 小时未处理）', deleted.slice(0, 10).map(x => `• ${x.id} ${x.title}`));
  if (!sections.length) return null;
  const first = overdueNew[0] || pendingOverdue[0], example = (first || open[0])?.id || 'T1';
  // Only tickets, tasks or reminders to report: no todo hint.
  const hint = !todos.length && !overdueNew.length ? null : first
    ? `回复“完成 ${example}”“删 ${example}”；延期回复“延期 ${example} 3天”或“延期 ${example} 到 ${dayLabel(addDays(clock.date, 3), now, timeZone).slice(0, 5)}”。`
    : `回复“完成 ${example}”“删 ${example}”，“待办”查看全部。`;
  return [`📋 每日提醒 · ${mo}-${d} 周${weekday}`, ...sections.map(([title, lines]) => `\n${title}\n${lines.join('\n')}`), ...(hint ? ['', hint] : [])].join('\n');
}

/**
 * "延期" arguments: N天 · 明天 · 后天 · 下周 · M-D · YYYY-MM-DD. Anything else is
 * left to the assistant (null).
 */
export function parsePostpone(text) {
  const raw = String(text ?? '').trim();
  let m = /^(\d{1,3})\s*天$/.exec(raw);
  if (m && Number(m[1]) >= 1) return { days: Number(m[1]) };
  const words = { 明天: 1, 后天: 2, 下周: 7 };
  if (words[raw]) return { days: words[raw] };
  m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(raw);
  if (m) return { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
  m = /^(\d{1,2})(?:[-/.]|月)(\d{1,2})日?$/.exec(raw);
  if (m) return { month: Number(m[1]), day: Number(m[2]) };
  return null;
}
/** "延期 T5 3天" / "推迟 到 11-20" (no number: the overdue todo the user means). Null when not this command. */
export function postponeCommand(text) {
  const m = /^(?:延期|推迟|延后)\s*(T\d+)?\s*(?:到\s*)?(.+)$/i.exec(String(text || '').trim());
  const spec = m && parsePostpone(m[2]);
  return spec ? { op: 'postpone', ...(m[1] ? { id: m[1].toUpperCase() } : {}), spec } : null;
}
/** The new due for a postponed todo: days count from today; a timed due keeps its clock time. */
export function postponeDue(todo, spec, now, timeZone) {
  const today = localDate(now, timeZone);
  let date;
  if (spec.days) date = addDays(today, spec.days);
  else {
    const valid = (y, mo, d) => mo >= 1 && mo <= 12 && d >= 1 && d <= new Date(Date.UTC(y, mo, 0)).getUTCDate();
    let year = spec.year || Number(today.slice(0, 4));
    if (!valid(year, spec.month, spec.day)) throw new Error('日期无效');
    date = `${year}-${pad(spec.month)}-${pad(spec.day)}`;
    if (!spec.year && date < today) { year++; date = `${year}-${pad(spec.month)}-${pad(spec.day)}`; }
  }
  if (date < today) throw new Error(`${date} 已经过去`);
  if (!todo.due?.at) return { date };
  const clock = localClock(todo.due.at, timeZone);
  const at = parseAt(`${date} ${pad(Math.floor(clock.minute / 60))}:${pad(clock.minute % 60)}`, now, { timeZone });
  if (!(at > now)) throw new Error('延期后的时间已经过去，请换一天');
  return { at };
}
