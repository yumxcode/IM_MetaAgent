/**
 * The user's own todos (docs: 待办与工作展板方案). They share the ledger
 * `state.todos` and the T# numbering with the unfinished-work items
 * (followups.mjs) but are owned by the user: only the user's word changes or
 * closes one.
 *
 * A todo always has 对象 (the person, organisation or project it concerns),
 * 日期 (when it is due) and 内容 (what to do). An entry missing 对象 or 日期
 * is a draft: it waits in 待整理 while the assistant asks the user, and becomes
 * a todo only once complete (IM checks; the model cannot skip it).
 *
 * Sources: the user says so (the assistant calls todo_create) → a todo, or a
 * draft marked `acceptPending` until the missing parts are supplied; the
 * assistant hears a commitment the user did not ask to record → 待整理,
 * confirmed by the user with "收 1 3" / "删 2" / "全收" / "全删" (an
 * incomplete one is then marked `acceptPending` too and completed first).
 *
 * Statuses: inbox, open, waiting (on someone else) — open; done, dropped —
 * closed, deleted a day later. Pure helpers only: PersonalAgent applies every
 * change inside its single writer.
 */
import { parseAt } from './schedules.mjs';

const DAY = 24 * 60 * 60 * 1000;
export const MAX_OPEN_TODOS = 200;
export const MAX_INBOX_TODOS = 50;
export const MAX_TODOS_PER_TURN = 10;
/** Unconfirmed 待整理 items are dropped after this long. */
export const INBOX_TTL_MS = 7 * DAY;
const OPEN = new Set(['inbox', 'open', 'waiting']);
const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];
const pad = n => String(n).padStart(2, '0');

export const isTodo = item => item?.kind === 'todo';
/** The required parts an entry still lacks (内容 is always present). */
export const missingParts = todo => [...(todo?.target ? [] : ['对象']), ...(todo?.due ? [] : ['日期'])];
export const isComplete = todo => missingParts(todo).length === 0;
export const isOpenTodo = item => isTodo(item) && OPEN.has(item.status);
/** Titles compared for duplicates: no spaces or punctuation, case-insensitive. */
export const normTitle = text => String(text ?? '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
export const cleanText = (text, max, label) => {
  const out = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (out.length > max) throw new Error(`${label}最多 ${max} 字`);
  return out;
};

const dateFormats = new Map();
/** Wall-clock date parts of an instant in a time zone. */
function zonedParts(ms, timeZone) {
  let formatter = dateFormats.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', hourCycle: 'h23', weekday: 'short' });
    if (dateFormats.size >= 32) dateFormats.delete(dateFormats.keys().next().value);
    dateFormats.set(timeZone, formatter);
  }
  const parts = Object.fromEntries(formatter.formatToParts(ms).map(p => [p.type, p.value]));
  return { y: Number(parts.year), mo: Number(parts.month), d: Number(parts.day), h: Number(parts.hour), mi: Number(parts.minute),
    wd: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday) };
}
const dateOfParts = z => `${z.y}-${pad(z.mo)}-${pad(z.d)}`;
export function localDate(ms, timeZone) { return dateOfParts(zonedParts(ms, timeZone)); }
export function localClock(ms, timeZone) {
  const z = zonedParts(ms, timeZone);
  return { date: dateOfParts(z), minute: z.h * 60 + z.mi };
}
const weekdayOf = date => { const [y, mo, d] = date.split('-').map(Number); return new Date(Date.UTC(y, mo - 1, d)).getUTCDay(); };

/**
 * A due given as "YYYY-MM-DD" (a day) or "YYYY-MM-DD HH:mm" (a moment), read
 * in the owner's time zone. Empty → null. A due already past is refused: it is
 * almost always a date worked out wrongly.
 */
export function parseDue(text, now, timeZone) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  const day = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(raw);
  if (day) {
    const [y, mo, d] = day.slice(1).map(Number);
    if (mo < 1 || mo > 12 || d < 1 || d > new Date(Date.UTC(y, mo, 0)).getUTCDate()) throw new Error(`无效日期：${raw}`);
    const date = `${y}-${pad(mo)}-${pad(d)}`;
    if (date < localDate(now, timeZone)) throw new Error(`截止日期 ${date} 已经过去`);
    return { date };
  }
  if (!/^\d{4}-\d{1,2}-\d{1,2}[ T]\d{1,2}:\d{2}$/.test(raw)) throw new Error(`截止时间格式应为 YYYY-MM-DD 或 YYYY-MM-DD HH:mm：${raw}`);
  const at = parseAt(raw, now, { timeZone });
  if (!(at > now)) throw new Error(`截止时间 ${raw} 已经过去`);
  return { at };
}

const dueDate = (due, timeZone) => due?.date || (due?.at ? localDate(due.at, timeZone) : null);
/** overdue / today / upcoming / none, by the owner's calendar. */
export function dueBucket(todo, now, timeZone) {
  const date = dueDate(todo.due, timeZone);
  if (!date) return 'none';
  if (todo.due.at ? todo.due.at < now : date < localDate(now, timeZone)) return 'overdue';
  return date === localDate(now, timeZone) ? 'today' : 'upcoming';
}
/** "11-13 周五" or "11-13 周五 15:00" (with the year when it is not this year). */
export function formatDue(due, now, timeZone) {
  if (!due) return '';
  const date = dueDate(due, timeZone), [y, mo, d] = date.split('-');
  const year = y === localDate(now, timeZone).slice(0, 4) ? '' : `${y}-`;
  const time = due.at ? (z => ` ${pad(z.h)}:${pad(z.mi)}`)(zonedParts(due.at, timeZone)) : '';
  return `${year}${mo}-${d} 周${WEEKDAYS[weekdayOf(date)]}${time}`;
}
const dueKey = (todo, timeZone) => todo.due?.at ?? (todo.due?.date ? Date.parse(`${todo.due.date}T23:59:59Z`) : Infinity);
/** Overdue, today, upcoming by due, then undated by age. */
export function sortTodos(list, now, timeZone) {
  const rank = { overdue: 0, today: 1, upcoming: 2, none: 3 };
  return [...list].sort((a, b) => rank[dueBucket(a, now, timeZone)] - rank[dueBucket(b, now, timeZone)] ||
    dueKey(a, timeZone) - dueKey(b, timeZone) || a.createdAt - b.createdAt);
}
const days = (from, now) => Math.max(0, Math.floor((now - from) / DAY));
/** One entry on one line: "T5 【老王】发报价（逾期：11-06 周五）"; a draft says what it lacks. */
export function todoLine(todo, now, timeZone) {
  const name = `${todo.id} ${todo.target ? `【${todo.target}】` : ''}${todo.title}`;
  const bucket = dueBucket(todo, now, timeZone), due = formatDue(todo.due, now, timeZone);
  const when = !due ? '' : bucket === 'overdue' ? `逾期：${due}` : bucket === 'today' ? `今天${todo.due.at ? due.slice(-6) : ''}` : due;
  const missing = missingParts(todo);
  const parts = [todo.status === 'waiting' ? `等${todo.waitingOn || '别人'} ${days(todo.waitingSince || todo.updatedAt || todo.createdAt, now)} 天` : '', when,
    missing.length ? `缺：${missing.join('、')}` : ''].filter(Boolean);
  return `${name}${parts.length ? `（${parts.join('；')}）` : ''}`;
}

/**
 * The "待办" list. Returns the text and the order of the 待整理 items, which
 * "收 1 3" / "删 2" refer to (PersonalAgent stores it with the time shown).
 */
export function todoListText(todos, now, timeZone, { header } = {}) {
  const open = sortTodos(todos.filter(t => t.status === 'open'), now, timeZone);
  const waiting = todos.filter(t => t.status === 'waiting').sort((a, b) => (a.waitingSince || 0) - (b.waitingSince || 0));
  const inbox = todos.filter(t => t.status === 'inbox').sort((a, b) => a.createdAt - b.createdAt);
  const lines = [header || '📋 我的待办'];
  const group = (title, items) => { if (items.length) lines.push('', title, ...items.slice(0, 30).map(t => `• ${todoLine(t, now, timeZone)}`)); };
  group('逾期', open.filter(t => dueBucket(t, now, timeZone) === 'overdue'));
  group('今天', open.filter(t => dueBucket(t, now, timeZone) === 'today'));
  group('接下来', open.filter(t => ['upcoming', 'none'].includes(dueBucket(t, now, timeZone))));
  group('等别人', waiting);
  if (inbox.length) lines.push('', '待整理（还没记进待办；回复“收 1 3”“删 2”“全收”“全删”，缺对象或日期的补充后才能收）',
    ...inbox.slice(0, 30).map((t, i) => `${i + 1}. ${todoLine(t, now, timeZone)}`));
  if (lines.length === 1) lines.push('目前没有待办。跟我说“记一下…”就会记下。');
  else lines.push('', '完成回复“完成 T5”，删除回复“删 T5”，其他修改直接跟我说。');
  return { text: lines.join('\n'), triageIds: inbox.slice(0, 30).map(t => t.id) };
}

/** The assistant's view of the list, every turn (open and waiting first, then how many wait in 待整理). */
export function todoContext(todos, now, timeZone) {
  const open = sortTodos(todos.filter(t => t.status === 'open'), now, timeZone);
  const waiting = todos.filter(t => t.status === 'waiting');
  const inbox = todos.filter(t => t.status === 'inbox');
  const lines = [];
  let size = 0;
  for (const t of [...open, ...waiting]) {
    const line = `- ${todoLine(t, now, timeZone)}${t.overdue ? ' ⏰过期待用户决定（延期、完成或删除，24 小时不回复将删除）' : ''}`;
    if (lines.length >= 15 || size + line.length > 1500) { lines.push(`- ……另有 ${open.length + waiting.length - lines.length} 条`); break; }
    lines.push(line); size += line.length;
  }
  // Drafts the user already wants: the assistant should get the missing parts and complete them with todo_update.
  const pending = inbox.filter(t => t.acceptPending);
  if (pending.length) lines.push(`等用户补充的草稿（补全后 IM 自动记进待办）：${pending.slice(0, 5).map(t => todoLine(t, now, timeZone)).join('；')}`);
  const unconfirmed = inbox.filter(t => !t.acceptPending);
  if (unconfirmed.length) lines.push(`待整理 ${unconfirmed.length} 条：${unconfirmed.slice(0, 5).map(t => `${t.id} ${t.title}`).join('；')}${unconfirmed.length > 5 ? '……' : ''}（用户发“待办”可查看并确认）`);
  return lines;
}

/** Deterministic todo commands; anything else goes to the assistant. */
export function todoCommand(text) {
  const raw = String(text || '').trim();
  if (/^\/?(?:todo|待办)$/i.test(raw)) return { op: 'list' };
  let m = /^\/todo\s+([\s\S]+)$/i.exec(raw);
  if (m) return { op: 'add', title: m[1].trim() };
  if (/^全收[。.!！]?$/.test(raw)) return { op: 'triage-all', verb: 'accept' };
  if (/^全删[。.!！]?$/.test(raw)) return { op: 'triage-all', verb: 'drop' };
  m = /^(收|删)\s*(\d{1,2}(?:\s*[,，、\s]\s*\d{1,2})*)[。.!！]?$/.exec(raw);
  if (m) return { op: 'triage', verb: m[1] === '收' ? 'accept' : 'drop', numbers: [...new Set(m[2].split(/[\s,，、]+/).filter(Boolean).map(Number))] };
  m = /^(完成|做完了?|搞定|删除?|关闭|放弃|收)\s*(T\d+(?:\s*[,，、\s]\s*T\d+)*)[。.!！]?$/i.exec(raw);
  if (m) return { op: 'ids', verb: m[1] === '收' ? 'accept' : /^(?:完成|做完了?|搞定)$/.test(m[1]) ? 'done' : 'drop',
    ids: [...new Set(m[2].toUpperCase().split(/[\s,，、]+/).filter(Boolean))].slice(0, 20) };
  return null;
}
