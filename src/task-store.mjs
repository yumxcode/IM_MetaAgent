/**
 * The work-task store: tasks started from WeChat, `state.tasks` (A#), plus an
 * append-only archive of tasks that ended more than `archiveDays` ago.
 *
 * Record (schema TASK_SCHEMA):
 *   id, owner, origin            'A5'; who owns it; where messages about it go
 *   goal, title, mode            the brief given to the agent; short name; auto | sapiens
 *   workspace, projectKey        the folder it works in; /tasks project key or null
 *   runtime                      the runtime settings it was started with (bin, profile, limits)
 *   createdAt, lastActivityAt    when created; when IM last ran or heard of it
 *   completedAt                  when it last reached an end (cleared when it runs again)
 *   status                       IM's side: queued · running (an IM execution) · succeeded · failed ·
 *                                cancelled · unknown (outcome lost; fenced) · handed_off (the
 *                                runtime took the turn) · needs-decision
 *   executionId, requestStatus   the latest IM execution and how it ended
 *   sessionId                    the runtime session (needed to continue it)
 *   runtimeState                 { status, changedAt } as the runtime last reported it (TaskStatus,
 *                                or 'untracked' after three misses)
 *   runtimeActiveAt              when the runtime last reported it as not ended
 *   decision                     { wakeId, question, options?, notifiedAt, answeredAt? }
 *   handoff                      what was last handed to the runtime and when
 *   result                       the latest result (text ≤4000), resultNotifiedAt
 *   workspaceRemoved(At)         the isolated folder was deleted by retention
 *
 * "What state is this task in" has one answer, `taskState()`; every view uses it.
 * Archived tasks are read-only: they can be inspected, not continued.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fsyncDirectory } from './durable-store.mjs';

export const TASK_SCHEMA = 2;
const DAY = 24 * 60 * 60 * 1000;
const ACTIVE = new Set(['queued', 'running']);

const STATES = {
  queued: ['排队中', false], running: ['运行中', false], background: ['后台运行', false],
  needs_decision: ['待决策', false], waiting_human: ['等人工处理', false], parked: ['已挂起，等待唤醒', false],
  blocked: ['受阻', false], overdue: ['到期未运行', false], stale: ['执行中断，待恢复', false],
  unknown: ['结果未知，需要核查', false],
  finished: ['已完成', true], failed: ['失败', true], cancelled: ['已取消', true],
  orphaned: ['不会再唤醒', true], untracked: ['runtime 已查不到', true],
};
const RUNTIME = { running: 'running', parked: 'parked', blocked: 'blocked', 'needs-decision': 'needs_decision', 'waiting-human': 'waiting_human',
  overdue: 'overdue', 'stale-claim': 'stale', orphaned: 'orphaned', failed: 'failed', finished: 'finished', untracked: 'untracked' };
const IM_END = { succeeded: 'finished', failed: 'failed', cancelled: 'cancelled', recovered: 'finished' };
const make = code => ({ code, label: STATES[code][0], terminal: STATES[code][1] });

/**
 * The task's current state, from IM's own execution and the runtime's report:
 * an IM execution in flight wins; then an open decision; then whichever of the
 * runtime report and IM's last run is newer.
 * Returns { code, label, terminal }.
 */
export function taskState(task) {
  if (ACTIVE.has(task.status)) return make(task.status);
  if (task.status === 'unknown') return make('unknown');
  if ((task.decision && !task.decision.answeredAt) || task.status === 'needs-decision') return make('needs_decision');
  const runtime = RUNTIME[task.runtimeState?.status];
  const imAt = task.lastActivityAt || task.createdAt || 0;
  if (runtime && (task.runtimeState.changedAt || 0) >= imAt) return make(runtime);
  if (task.status === 'handed_off') return make(runtime && !STATES[runtime][1] ? runtime : 'background');
  // A run that ended by parking itself is waiting for its wake, not finished.
  if (IM_END[task.status]) return make(task.result?.subtype === 'parked' ? 'parked' : IM_END[task.status]);
  return runtime ? make(runtime) : make('background');
}
export const isTerminal = task => taskState(task).terminal;

/** A new task record (status queued until its first execution is planned). */
export function newTaskRecord({ id, owner, origin, mode = 'auto', workspace, projectKey, goal, title, runtime, now }) {
  return { id, owner, origin, mode, workspace, projectKey: projectKey || null, goal, ...(title ? { title } : {}), runtime, createdAt: now, status: 'queued' };
}
/** Keep completedAt in step with the state: set when it reaches an end, cleared when it is active again. */
export function syncCompletedAt(task, now) {
  if (isTerminal(task)) { if (task.completedAt == null) task.completedAt = now; }
  else if (task.completedAt != null) delete task.completedAt; // no write when nothing changes
}

/**
 * Tasks that may move to the archive: ended (by taskState), no execution of
 * theirs active or unknown, no open decision, ended more than keepMs ago.
 */
export function archivableTasks(tasks, { now, keepMs, busyTaskIds = new Set() }) {
  return Object.values(tasks).filter(t => {
    const endedAt = t.completedAt || t.lastActivityAt || t.createdAt; // a record that cannot be dated stays
    return endedAt > 0 && endedAt < now - keepMs && isTerminal(t) && !busyTaskIds.has(t.id) && !(t.decision && !t.decision.answeredAt);
  });
}

export const archiveFile = root => path.join(root, 'task-archive.jsonl');
/** Append records durably (one JSON line each, fsync). Called before they leave the state, so a crash in between keeps both. */
export function appendArchive(file, records, now) {
  if (!records.length) return;
  const fd = fs.openSync(file, 'a+', 0o600);
  try {
    // Only newline-terminated entries were committed. Find the last delimiter
    // backwards, so repair and verification do not read the whole archive.
    const end = fs.fstatSync(fd).size;
    const chunk = Buffer.alloc(4096);
    let start = end;
    while (start > 0) {
      const size = Math.min(start, chunk.length);
      start -= size;
      if (fs.readSync(fd, chunk, 0, size, start) !== size) throw new Error('无法读取归档末尾');
      const newline = chunk.subarray(0, size).lastIndexOf(10);
      if (newline >= 0) { start += newline + 1; break; }
    }
    if (start < end) fs.ftruncateSync(fd, start);
    const batch = Buffer.from(records.map(r => JSON.stringify({ ...r, archivedAt: now })).join('\n') + '\n');
    fs.writeFileSync(fd, batch);
    fs.fsyncSync(fd);
    fsyncDirectory(path.dirname(file));
    for (let offset = 0; offset < batch.length;) {
      const size = Math.min(chunk.length, batch.length - offset);
      const n = fs.readSync(fd, chunk, 0, size, start + offset);
      if (!n || !chunk.subarray(0, n).equals(batch.subarray(offset, offset + n))) throw new Error('工作任务归档校验失败');
      offset += n;
    }
  } finally { fs.closeSync(fd); }
}
/** id → record (the latest line wins; a torn last line is skipped). */
export function readArchive(file) {
  const out = new Map();
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; return out; }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { const record = JSON.parse(line); if (record?.id) out.set(record.id, record); } catch { /* torn line */ }
  }
  return out;
}
export const ARCHIVE_DAYS_DEFAULT = 30;
export const archiveKeepMs = days => (Number(days) > 0 ? Number(days) * DAY : 0);
