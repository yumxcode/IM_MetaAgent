/**
 * The todo store: the user's own todos, `state.todos` (T#), and nothing else.
 *
 * Record (schema TODO_SCHEMA):
 *   id          'T5' — monotonic (state.nextTodo), never reused
 *   owner       identity of the WeChat user who owns it
 *   origin      { accountId, fromUserId } — where messages about it go
 *   kind        'todo'
 *   title       内容 — what to do (≤200)
 *   target      对象 — the person, organisation or project it concerns (≤50); 自己 when none is named
 *   due         日期 — { date: 'YYYY-MM-DD' } (a day) or { at: ms } (a moment), owner's time zone
 *   status      inbox (待整理 / draft) · open · waiting — open; done · dropped — closed
 *   acceptPending  the user wants it recorded; it waits only for missing parts
 *   waitingOn, waitingSince   who it waits on, since when (status waiting)
 *   notes       ≤1000
 *   source      { kind: explicit | inferred, executionId?, inboxId?, quote? }
 *   overdue     { at, key } once the one-time overdue reminder was queued (daily.mjs); cleared by a new due
 *   createdAt, updatedAt, closedAt, closeReason
 *
 * Invariant: an open or waiting todo has title, target and due. An entry
 * missing a part stays in inbox until it is complete. Every function here runs
 * inside the caller's DurableStore update and validates before it writes, so a
 * throw leaves the state untouched.
 */
import { isTodo, isOpenTodo, isComplete, normTitle, cleanText, parseDue,
  MAX_OPEN_TODOS, MAX_INBOX_TODOS, MAX_TODOS_PER_TURN, INBOX_TTL_MS } from './todos.mjs';

export const TODO_SCHEMA = 1;
const DAY = 24 * 60 * 60 * 1000;
/** Closed todos are kept this long (so "完成 T5" twice gets a clear answer), then deleted. */
export const CLOSED_TODO_KEEP_MS = DAY;

export const openTodos = (state, owner) => Object.values(state.todos || {}).filter(t => t.owner === owner && isOpenTodo(t));
export function getTodo(state, owner, id) {
  const t = state.todos?.[String(id || '').trim().toUpperCase()];
  if (!isTodo(t) || t.owner !== owner) throw new Error(`没有找到待办 ${id}`);
  return t;
}
const note = text => { const out = text === undefined ? '' : String(text).trim(); if (out.length > 1000) throw new Error('备注最多 1000 字'); return out; };

/** A complete entry leaves 待整理 and becomes a todo. */
export function promoteTodo(t, now) { delete t.acceptPending; Object.assign(t, { status: t.waitingOn ? 'waiting' : 'open', updatedAt: now }); }
export function closeTodo(t, status, reason, now) { Object.assign(t, { status, closedAt: now, updatedAt: now, closeReason: reason }); }

/**
 * Record a todo. Returns { todo, created | existed | draft | promoted }:
 * a complete explicit entry is open; an incomplete one is a draft (inbox,
 * acceptPending); an inferred one waits in 待整理; the same title for the same
 * 对象 returns the existing entry, and an explicit request completes a 待整理 one.
 */
export function addTodo(state, { owner, origin, now, timeZone }, { title, target, due, notes, waitingOn, inferred = false }, source) {
  const text = cleanText(title, 200, '待办内容');
  if (!text) throw new Error('待办内容不能为空');
  // Nobody else named: the user's own matter (decided 11-07: default 自己, do not ask).
  const named = cleanText(target, 50, '对象'), who = named || '自己';
  const parsedDue = parseDue(due, now, timeZone);
  const extra = note(notes);
  const waiting = waitingOn === undefined ? '' : cleanText(waitingOn, 100, '等待对象');
  const mine = openTodos(state, owner);
  // The default 自己 is not a named 对象: it matches any, and a named one replaces it.
  const loose = t => !t.target || t.target === '自己';
  const same = mine.find(t => normTitle(t.title) === normTitle(text) && (!named || loose(t) || normTitle(t.target) === normTitle(named)));
  if (same) {
    if (same.status !== 'inbox' || inferred) return { todo: same, existed: true };
    if (named && loose(same)) same.target = named;
    if (parsedDue && !same.due) same.due = parsedDue;
    if (waiting && !same.waitingOn) Object.assign(same, { waitingOn: waiting, waitingSince: now });
    Object.assign(same, { acceptPending: true, updatedAt: now });
    if (!isComplete(same)) return { todo: same, draft: true };
    promoteTodo(same, now);
    return { todo: same, promoted: true };
  }
  const complete = Boolean(who && parsedDue), toInbox = inferred || !complete;
  if (toInbox && mine.filter(t => t.status === 'inbox').length >= MAX_INBOX_TODOS) throw new Error(`待整理已有 ${MAX_INBOX_TODOS} 条，请用户先整理`);
  if (!toInbox && mine.filter(t => t.status !== 'inbox').length >= MAX_OPEN_TODOS) throw new Error(`待办已有 ${MAX_OPEN_TODOS} 条，请先完成或删除一些`);
  if (source.executionId && Object.values(state.todos || {}).filter(t => isTodo(t) && t.source?.executionId === source.executionId).length >= MAX_TODOS_PER_TURN) throw new Error(`一轮最多记 ${MAX_TODOS_PER_TURN} 条`);
  state.todos ??= {}; state.nextTodo ??= 1;
  const id = `T${state.nextTodo++}`;
  const todo = state.todos[id] = { id, owner, origin, kind: 'todo', title: text, status: toInbox ? 'inbox' : waiting ? 'waiting' : 'open',
    ...(who ? { target: who } : {}), ...(parsedDue ? { due: parsedDue } : {}), ...(extra ? { notes: extra } : {}), ...(waiting ? { waitingOn: waiting, waitingSince: now } : {}),
    ...(!inferred && !complete ? { acceptPending: true } : {}),
    source: { ...source, kind: inferred ? 'inferred' : source.kind }, createdAt: now, updatedAt: now };
  return { todo, created: true, draft: !inferred && !complete };
}

/**
 * Change only the given fields. A recorded todo keeps its 对象 and 日期 (they
 * can change, not be cleared); a draft the user wants is recorded the moment it
 * is complete. Returns { todo, recorded }.
 */
export function updateTodo(state, { owner, now, timeZone }, id, input) {
  const t = getTodo(state, owner, id);
  if (!isOpenTodo(t)) throw new Error(`${t.id} 已经${t.status === 'done' ? '完成' : '删除'}`);
  const draft = t.status === 'inbox', next = {}, clear = [];
  if (input.title !== undefined) { const text = cleanText(input.title, 200, '待办内容'); if (!text) throw new Error('待办内容不能为空'); next.title = text; }
  if (input.target !== undefined) {
    const who = cleanText(input.target, 50, '对象');
    if (!who && !draft) throw new Error('对象是待办的必填项，不能清空，可以改成别的');
    if (who) next.target = who; else clear.push('target');
  }
  if (input.due !== undefined) {
    const due = parseDue(input.due, now, timeZone);
    if (!due && !draft) throw new Error('日期是待办的必填项，不能清空，可以改成别的日期');
    if (due) next.due = due; else clear.push('due');
  }
  if (input.notes !== undefined) { const text = note(input.notes); if (text) next.notes = text; else clear.push('notes'); }
  let waiting;
  if (input.waiting_on !== undefined) waiting = cleanText(input.waiting_on, 100, '等待对象');
  if (!Object.keys(next).length && !clear.length && waiting === undefined) throw new Error('没有要修改的内容');
  // Validated: write.
  Object.assign(t, next);
  for (const key of clear) delete t[key];
  if (next.due) delete t.overdue; // a new date: the overdue reminder and its 24-hour clock no longer apply
  if (waiting) Object.assign(t, { waitingOn: waiting, waitingSince: now, ...(draft ? {} : { status: 'waiting' }) });
  else if (waiting === '') { if (t.status === 'waiting') t.status = 'open'; delete t.waitingOn; delete t.waitingSince; }
  t.updatedAt = now;
  const recorded = draft && Boolean(t.acceptPending) && isComplete(t);
  if (recorded) promoteTodo(t, now);
  return { todo: t, recorded };
}

/** 待整理 → todos (complete ones) or dropped. Incomplete ones are marked acceptPending. */
export function triageTodos(state, { owner, now }, ids, verb, reason) {
  const done = [], incomplete = [], skipped = [];
  for (const id of ids) {
    const t = state.todos?.[id];
    if (!isTodo(t) || t.owner !== owner || t.status !== 'inbox') { skipped.push(id); continue; }
    if (verb === 'drop') { closeTodo(t, 'dropped', reason, now); done.push(t); }
    else if (isComplete(t)) { promoteTodo(t, now); done.push(t); }
    else { Object.assign(t, { acceptPending: true, updatedAt: now }); incomplete.push(t); }
  }
  return { done, incomplete, skipped };
}

/** Ids due for cleanup (read-only): unconfirmed 待整理 after INBOX_TTL_MS, closed ones after CLOSED_TODO_KEEP_MS. */
export function staleTodos(state, now) {
  return Object.values(state.todos || {}).filter(t => isTodo(t) && (isOpenTodo(t)
    ? t.status === 'inbox' && t.createdAt < now - INBOX_TTL_MS
    : (t.closedAt || 0) < now - CLOSED_TODO_KEEP_MS)).map(t => t.id);
}
/** Apply staleTodos inside an update: expired 待整理 is dropped, closed records are deleted. Returns what happened. */
export function expireTodos(state, ids, now) {
  const dropped = [], deleted = [];
  for (const id of ids) {
    const t = state.todos?.[id];
    if (!isTodo(t)) continue;
    if (isOpenTodo(t)) { closeTodo(t, 'dropped', 'inbox-expired', now); dropped.push(id); }
    else { delete state.todos[id]; deleted.push(id); }
  }
  return { dropped, deleted };
}
