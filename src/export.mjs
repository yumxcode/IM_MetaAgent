/**
 * Read-only export of the two stores — the user's todos and the work tasks
 * (live and archived) — plus the unfinished-work items, as JSON (every field,
 * for backup or scripts) and readable text. It reads the state files without
 * taking the store lock, so it is safe while the bot runs.
 *
 *   npm run agent -- --export [目录]
 */
import fs from 'node:fs';
import path from 'node:path';
import { todoListText, localDate } from './todos.mjs';
import { taskState } from './task-store.mjs';
import { taskName } from './wechat-format.mjs';

const pad = n => String(n).padStart(2, '0');
function stamp(ms, timeZone) {
  if (!ms) return '';
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', minute: 'numeric', hourCycle: 'h23' }).formatToParts(ms).map(x => [x.type, x.value]));
  return `${localDate(ms, timeZone)} ${pad(p.hour)}:${pad(p.minute)}`;
}
const byId = (a, b) => Number(String(a.id).slice(1)) - Number(String(b.id).slice(1));

/** What the export contains, from a loaded state and the archive (id → record). */
export function collectStores(state, archive = new Map()) {
  const records = Object.values(state.todos || {});
  // State written before the stores were separated keeps unfinished work in `todos`.
  const todos = records.filter(t => t.kind === 'todo').sort(byId);
  const followups = [...Object.values(state.followups || {}), ...records.filter(t => t.kind === 'followup')].sort(byId);
  const live = Object.values(state.tasks || {}).map(t => ({ ...t, archived: false }));
  const liveIds = new Set(live.map(t => t.id));
  const archived = [...archive.values()].filter(t => !liveIds.has(t.id)).map(t => ({ ...t, archived: true }));
  return { todos, followups, tasks: [...live, ...archived].sort(byId) };
}

export function todosText({ todos, followups }, now, timeZone) {
  const owners = [...new Set(todos.map(t => t.owner))];
  const out = ['# 我的待办', `导出时间：${stamp(now, timeZone)}`, ''];
  if (!owners.length) out.push('（没有待办）');
  for (const owner of owners) {
    const mine = todos.filter(t => t.owner === owner);
    if (owners.length > 1) out.push(`## ${owner}`, '');
    out.push(todoListText(mine.filter(t => ['inbox', 'open', 'waiting'].includes(t.status)), now, timeZone, { header: '## 进行中' }).text.replace(/\n\n完成回复[^\n]*$/, ''), '');
    const closed = mine.filter(t => ['done', 'dropped'].includes(t.status));
    if (closed.length) out.push('## 最近关闭（保留 1 天）', ...closed.map(t => `• ${t.id} ${t.target ? `【${t.target}】` : ''}${t.title}（${t.status === 'done' ? '完成' : '删除'}于 ${stamp(t.closedAt, timeZone)}）`), '');
  }
  const open = followups.filter(f => f.status === 'interrupted');
  if (open.length) out.push('## 没做完的事', ...open.map(f => `• ${f.id} ${String(f.request || '').split('\n')[0].slice(0, 80)}（${stamp(f.updatedAt || f.createdAt, timeZone)}）`), '');
  return out.join('\n').replace(/\n{3,}/g, '\n\n');
}

export function tasksText({ tasks }, now, timeZone) {
  const line = t => {
    const s = taskState(t);
    return `• ${t.id} · ${s.label} · ${taskName(t, 40)}\n  目录：${t.workspace}${t.workspaceRemoved ? '（已清理）' : ''}；创建：${stamp(t.createdAt, timeZone)}${t.completedAt ? `；结束：${stamp(t.completedAt, timeZone)}` : ''}${t.archived ? `；归档：${stamp(t.archivedAt, timeZone)}` : ''}`;
  };
  const active = tasks.filter(t => !t.archived && !taskState(t).terminal), ended = tasks.filter(t => !t.archived && taskState(t).terminal), archived = tasks.filter(t => t.archived);
  const out = ['# 工作任务', `导出时间：${stamp(now, timeZone)}`, ''];
  for (const [title, list] of [['## 进行中', active], ['## 已结束', ended], ['## 已归档', archived]]) if (list.length) out.push(title, ...list.map(line), '');
  if (!tasks.length) out.push('（没有工作任务）');
  return out.join('\n');
}

/** Write the export into a new (or empty) directory. Returns the files written. */
export function writeExport(dir, stores, { now, timeZone }) {
  if (fs.existsSync(dir) && fs.readdirSync(dir).length) throw new Error(`导出目录已存在且不为空：${dir}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const files = {
    'todos.json': JSON.stringify(stores.todos, null, 1),
    'followups.json': JSON.stringify(stores.followups, null, 1),
    'tasks.json': JSON.stringify(stores.tasks, null, 1),
    '待办.md': todosText(stores, now, timeZone),
    '工作任务.md': tasksText(stores, now, timeZone),
  };
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), `${text}\n`, { mode: 0o600 });
  return Object.keys(files).map(name => path.join(dir, name));
}
