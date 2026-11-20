import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PersonalAgent } from '../src/personal-agent.mjs';
import { identityOf } from '../src/durable-store.mjs';
import { taskState, syncCompletedAt, archivableTasks, appendArchive, readArchive, archiveFile } from '../src/task-store.mjs';
import { addTodo, updateTodo, triageTodos, staleTodos, expireTodos } from '../src/todo-store.mjs';
import { collectStores, writeExport, todosText, tasksText } from '../src/export.mjs';
import { exportCommand } from '../weixin-meta-agent.mjs';

const DAY = 24 * 60 * 60 * 1000, TZ = 'Asia/Shanghai', NOW = Date.UTC(2026, 10, 7, 2, 0);
const flush = () => new Promise(resolve => setImmediate(resolve));
const tmp = (t, prefix) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };

// ── task store ────────────────────────────────────────────────────────────────
test('one current state for a task, from IM\'s execution and the runtime\'s report', () => {
  const s = task => taskState(task).code;
  assert.equal(s({ status: 'running', runtimeState: { status: 'finished', changedAt: 9 } }), 'running', 'an IM execution in flight wins');
  assert.equal(s({ status: 'queued' }), 'queued');
  assert.equal(s({ status: 'unknown' }), 'unknown');
  assert.equal(s({ status: 'succeeded', decision: { wakeId: 'w' }, lastActivityAt: 5 }), 'needs_decision');
  assert.equal(s({ status: 'succeeded', lastActivityAt: 5, runtimeState: { status: 'parked', changedAt: 6 } }), 'parked', 'a newer runtime report wins');
  assert.equal(s({ status: 'succeeded', lastActivityAt: 7, runtimeState: { status: 'parked', changedAt: 6 } }), 'finished', 'a newer IM run wins');
  assert.equal(s({ status: 'succeeded', lastActivityAt: 7, result: { subtype: 'parked' } }), 'parked');
  assert.equal(s({ status: 'handed_off', lastActivityAt: 7, runtimeState: { status: 'finished', changedAt: 6 } }), 'background', 'handed over after the last report');
  assert.equal(s({ status: 'handed_off', lastActivityAt: 7, runtimeState: { status: 'running', changedAt: 8 } }), 'running');
  assert.equal(s({ status: 'failed', lastActivityAt: 1 }), 'failed');
  assert.equal(s({ status: 'cancelled', lastActivityAt: 1 }), 'cancelled');
  assert.equal(s({ status: 'succeeded', lastActivityAt: 1, runtimeState: { status: 'untracked', changedAt: 2 } }), 'untracked');
  for (const status of ['running', 'parked', 'blocked', 'needs-decision', 'waiting-human', 'overdue', 'stale-claim', 'orphaned', 'failed', 'finished'])
    assert.ok(taskState({ status: 'handed_off', lastActivityAt: 1, runtimeState: { status, changedAt: 2 } }).label, status);
  assert.deepEqual(taskState({ status: 'succeeded', lastActivityAt: 1 }), { code: 'finished', label: '已完成', terminal: true });
});

test('completedAt follows the state and is not rewritten while nothing changes', () => {
  const task = { status: 'succeeded', lastActivityAt: 1 };
  syncCompletedAt(task, 10); assert.equal(task.completedAt, 10);
  syncCompletedAt(task, 20); assert.equal(task.completedAt, 10);
  task.status = 'queued'; syncCompletedAt(task, 30); assert.equal('completedAt' in task, false);
});

test('archivable: ended, dated, older than the window, nothing pending', () => {
  const tasks = {
    A1: { id: 'A1', status: 'succeeded', completedAt: NOW - 31 * DAY },
    A2: { id: 'A2', status: 'succeeded', completedAt: NOW - 29 * DAY },
    A3: { id: 'A3', status: 'succeeded' },
    A4: { id: 'A4', status: 'handed_off', lastActivityAt: NOW - 40 * DAY },
    A5: { id: 'A5', status: 'failed', completedAt: NOW - 31 * DAY },
    A6: { id: 'A6', status: 'succeeded', completedAt: NOW - 31 * DAY, decision: { wakeId: 'w' } },
  };
  assert.deepEqual(archivableTasks(tasks, { now: NOW, keepMs: 30 * DAY, busyTaskIds: new Set(['A5']) }).map(t => t.id), ['A1']);
});

test('the archive file: appended durably, latest line wins, a torn line is skipped', t => {
  const file = archiveFile(tmp(t, 'im-archive-'));
  assert.equal(readArchive(file).size, 0);
  appendArchive(file, [{ id: 'A1', goal: 'old' }, { id: 'A2', goal: 'two' }], 1);
  appendArchive(file, [{ id: 'A1', goal: 'new' }], 2);
  fs.appendFileSync(file, '{"id":"A9","go');
  const map = readArchive(file);
  assert.deepEqual([...map.keys()], ['A1', 'A2']);
  assert.equal(map.get('A1').goal, 'new'); assert.equal(map.get('A1').archivedAt, 2);
  appendArchive(file, [{ id: 'A3', goal: 'after torn tail' }], 3);
  assert.deepEqual([...readArchive(file).keys()], ['A1', 'A2', 'A3']);
});

function agent(t, cfg = {}) {
  const root = tmp(t, 'im-stores-');
  let time = NOW;
  const owner = identityOf({ accountId: 'b', fromUserId: 'u' });
  const host = { available: true, turns: [], turn(request) { return new Promise(resolve => this.turns.push({ request, resolve })); } };
  const app = new PersonalAgent({ root, bot: { async sendText(m) { return { messageId: m.clientId }; } }, launcher: () => {}, now: () => time, log: { warn() {}, info() {}, error() {} },
    adapter: { settings: () => ({ bin: 'fake' }), env: {} }, cfg: { allowFrom: ['u'], decisionPollMs: 0, statePollMs: 0, slowNoticeMs: 0, typing: false, ...cfg } });
  app.setTalkHost(host);
  t.after(async () => { await app.close(); });
  let seq = 0;
  return { app, host, root, owner, advance(ms) { time += ms; }, get now() { return time; },
    async say(text) { app.accept({ accountId: 'b', fromUserId: 'u', messageId: String(++seq), contextToken: 'x', commandText: text, text }); await app.tick(); await flush(); },
    last() { return Object.values(app.store.state.outbox).filter(o => o.kind !== 'file').sort((a, b) => a.createdAt - b.createdAt).at(-1)?.text; } };
}
const task = (f, id, extra) => ({ id, owner: f.owner, goal: `任务 ${id}`, mode: 'auto', workspace: f.root, sessionId: `s-${id}`, runtime: {}, createdAt: NOW - 60 * DAY, ...extra });

test('tasks that ended over 30 days ago move to the archive once a day; they can be inspected, not continued', async t => {
  const f = agent(t);
  f.app.store.update(state => {
    state.tasks.A1 = task(f, 'A1', { status: 'succeeded', lastActivityAt: NOW - 40 * DAY, completedAt: NOW - 40 * DAY, result: { ok: true, text: '做完了' } });
    state.tasks.A2 = task(f, 'A2', { status: 'succeeded', lastActivityAt: NOW - 5 * DAY, completedAt: NOW - 5 * DAY });
    state.tasks.A3 = task(f, 'A3', { status: 'handed_off', lastActivityAt: NOW - 40 * DAY });
    state.lastArchiveAt = 0;
  });
  await f.app.tick();
  assert.deepEqual(Object.keys(f.app.store.state.tasks).sort(), ['A2', 'A3']);
  const archived = readArchive(archiveFile(f.app.root)).get('A1');
  assert.equal(archived.goal, '任务 A1'); assert.equal(archived.archivedAt, NOW);
  await f.say('/tasks inspect A1');
  assert.match(f.last(), /^A1 · 已完成（已归档，只能查看）/); assert.match(f.last(), /做完了/);
  await f.say('/auto --continue A1');
  assert.match(f.last(), /任务 A1 已归档（结束超过 30 天），只能查看/);
  await f.say('/tasks');
  assert.doesNotMatch(f.last(), /^A1 ·/m, 'the list shows live tasks');
  // Nothing else is due until tomorrow's pass.
  f.app.store.update(state => { state.tasks.A2.completedAt = NOW - 31 * DAY; });
  await f.app.tick();
  assert.ok(f.app.store.state.tasks.A2);
  f.advance(DAY + 1000); await f.app.tick();
  assert.equal(f.app.store.state.tasks.A2, undefined);
});

test('a crash between writing the archive and removing the task keeps both; the live record wins', async t => {
  const f = agent(t);
  f.app.store.update(state => { state.tasks.A1 = task(f, 'A1', { status: 'succeeded', lastActivityAt: NOW - 40 * DAY, completedAt: NOW - 40 * DAY, title: '活的' }); state.lastArchiveAt = NOW; });
  appendArchive(archiveFile(f.app.root), [{ ...f.app.store.state.tasks.A1, title: '旧的' }], NOW);
  assert.equal(f.app.findTask(f.owner, 'A1').task.title, '活的');
  f.app.store.update(state => { state.lastArchiveAt = 0; });
  await f.app.tick();
  assert.equal(f.app.findTask(f.owner, 'A1').archived, true);
  assert.equal(f.app.findTask(f.owner, 'A1').task.title, '活的');
});

test('IM_TASK_ARCHIVE_DAYS=0 keeps every task', async t => {
  const f = agent(t, { taskArchiveDays: 0 });
  f.app.store.update(state => { state.tasks.A1 = task(f, 'A1', { status: 'succeeded', completedAt: NOW - 400 * DAY }); state.lastArchiveAt = 0; });
  await f.app.tick();
  assert.ok(f.app.store.state.tasks.A1);
});

test('upgrade: unfinished work leaves the todo store for F numbers; ended tasks get completedAt', t => {
  const root = tmp(t, 'im-upgrade-');
  fs.writeFileSync(path.join(root, 'state.json'), JSON.stringify({ version: 1, storeVersion: 2, nextTask: 3, nextTodo: 3, inbox: {}, executions: {}, contacts: {}, conversations: {}, outbox: {},
    pendingMedia: {}, projects: {}, selectedProjects: {},
    tasks: { A1: { id: 'A1', owner: 'o', status: 'succeeded', lastActivityAt: 500, createdAt: 100, goal: 'g', workspace: root }, A2: { id: 'A2', owner: 'o', status: 'running', createdAt: 100, goal: 'g', workspace: root } },
    todos: { T1: { id: 'T1', kind: 'followup', owner: 'o', status: 'interrupted', request: '渲染', createdAt: 10 }, T2: { id: 'T2', kind: 'todo', owner: 'o', status: 'open', title: '买牛奶', createdAt: 20 } } }));
  const app = new PersonalAgent({ root, bot: null, launcher: () => {}, now: () => NOW, log: { warn() {}, info() {}, error() {} }, adapter: { settings: () => ({}), env: {} }, cfg: { allowFrom: ['u'] } });
  try {
    const state = app.store.state;
    assert.equal(state.storeVersion, 3);
    assert.deepEqual(Object.keys(state.todos), ['T2']);
    assert.equal(state.followups.F1.request, '渲染'); assert.equal(state.followups.F1.id, 'F1'); assert.equal(state.nextFollowup, 2);
    assert.equal(state.tasks.A1.completedAt, 500); assert.equal('completedAt' in state.tasks.A2, false);
  } finally { app.store.close(); }
});

// ── todo store ────────────────────────────────────────────────────────────────
test('todo store functions validate before writing: a refused change leaves the record as it was', () => {
  const state = {}, c = { owner: 'o', origin: {}, now: NOW, timeZone: TZ };
  const { todo } = addTodo(state, c, { title: '发报价', target: '老王', due: '2026-11-13' }, { kind: 'explicit' });
  assert.equal(todo.status, 'open');
  assert.throws(() => updateTodo(state, c, 'T1', { title: '改了', due: '2026-01-01' }), /已经过去/);
  assert.equal(state.todos.T1.title, '发报价', 'the valid title in the same call was not applied');
  assert.throws(() => updateTodo(state, c, 'T1', { target: '' }), /对象是待办的必填项/);
  assert.throws(() => updateTodo(state, c, 'T9', { title: 'x' }), /没有找到待办 T9/);
  assert.throws(() => addTodo(state, c, { title: ' ' }, { kind: 'explicit' }), /不能为空/);
  assert.equal(state.nextTodo, 2, 'no number was used by a refused add');
});

test('todo store: drafts, triage and cleanup', () => {
  const state = {}, c = { owner: 'o', origin: {}, now: NOW, timeZone: TZ };
  assert.equal(addTodo(state, c, { title: '买书' }, { kind: 'explicit' }).draft, true);
  addTodo(state, c, { title: '体检', target: '医院', due: '2026-11-20', inferred: true }, { kind: 'explicit' });
  const r = triageTodos(state, c, ['T1', 'T2', 'T9'], 'accept', 'triage');
  assert.deepEqual([r.done.map(t => t.id), r.incomplete.map(t => t.id), r.skipped], [['T2'], ['T1'], ['T9']]);
  assert.equal(updateTodo(state, c, 'T1', { target: '书店', due: '2026-11-10' }).recorded, true);
  assert.equal(state.todos.T1.status, 'open');
  addTodo(state, c, { title: '旧想法', inferred: true }, { kind: 'explicit' });
  const later = NOW + 8 * DAY;
  assert.deepEqual(staleTodos(state, later), ['T3']);
  assert.deepEqual(expireTodos(state, ['T3'], later), { dropped: ['T3'], deleted: [] });
  assert.deepEqual(staleTodos(state, later + DAY + 1), ['T3']);
  assert.deepEqual(expireTodos(state, ['T3'], later + DAY + 1), { dropped: [], deleted: ['T3'] });
});

// ── export ────────────────────────────────────────────────────────────────────
test('export: every store as JSON and readable text, archived tasks included, old-format unfinished work recognised', t => {
  const state = {
    todos: { T1: { id: 'T1', kind: 'todo', owner: 'o', status: 'open', title: '发报价', target: '老王', due: { date: '2026-11-13' }, createdAt: 1 },
      T2: { id: 'T2', kind: 'todo', owner: 'o', status: 'done', title: '买牛奶', target: '家里', due: { date: '2026-11-07' }, createdAt: 2, closedAt: NOW - 1000 },
      T3: { id: 'T3', kind: 'followup', owner: 'o', status: 'interrupted', request: '渲染视频', createdAt: 3 } },
    tasks: { A2: { id: 'A2', owner: 'o', status: 'running', goal: '写报告', workspace: '/w', createdAt: NOW - DAY } },
  };
  const archive = new Map([['A1', { id: 'A1', owner: 'o', status: 'succeeded', goal: '旧任务', workspace: '/w', createdAt: 1, completedAt: 2, lastActivityAt: 2, archivedAt: 3 }]]);
  const stores = collectStores(state, archive);
  assert.deepEqual(stores.todos.map(x => x.id), ['T1', 'T2']); assert.deepEqual(stores.followups.map(x => x.id), ['T3']);
  assert.deepEqual(stores.tasks.map(x => [x.id, x.archived]), [['A1', true], ['A2', false]]);
  assert.match(todosText(stores, NOW, TZ), /## 进行中[\s\S]*• T1 【老王】发报价（11-13 周五）[\s\S]*## 最近关闭（保留 1 天）\n• T2 【家里】买牛奶（完成于 2026-11-07 [\d:]+）[\s\S]*## 没做完的事\n• T3 渲染视频/);
  assert.match(tasksText(stores, NOW, TZ), /## 进行中\n• A2 · 运行中 · 写报告[\s\S]*## 已归档\n• A1 · 已完成 · 旧任务/);
  const dir = path.join(tmp(t, 'im-export-'), 'out');
  const files = writeExport(dir, stores, { now: NOW, timeZone: TZ });
  assert.deepEqual(files.map(x => path.basename(x)), ['todos.json', 'followups.json', 'tasks.json', '待办.md', '工作任务.md']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'tasks.json'), 'utf8')).length, 2);
  assert.throws(() => writeExport(dir, stores, { now: NOW, timeZone: TZ }), /已存在且不为空/);
});

test('--export reads the state files without the lock, so it works while the bot runs', async t => {
  const f = agent(t, { todos: true });
  f.app.store.update(state => { state.notificationPreferences[f.owner] = { timeZone: TZ }; state.todos = { T1: { id: 'T1', kind: 'todo', owner: f.owner, status: 'open', title: '发报价', target: '老王', due: { date: '2026-11-13' }, createdAt: 1 } }; });
  const stateDir = path.dirname(f.app.root);
  assert.equal(path.basename(f.app.root), path.basename(f.root));
  // The CLI looks for <stateDir>/personal-agent; point it at this agent's root.
  const linkDir = tmp(t, 'im-statedir-'); fs.symlinkSync(f.app.root, path.join(linkDir, 'personal-agent'));
  const out = [];
  assert.equal(exportCommand(['--export', path.join(linkDir, 'x')], linkDir, { now: NOW, out: line => out.push(line) }), true);
  assert.match(out[0], /^已导出 1 条待办、0 个工作任务/);
  assert.match(fs.readFileSync(path.join(linkDir, 'x', '待办.md'), 'utf8'), /T1 【老王】发报价/);
  assert.equal(exportCommand(['--check'], stateDir), false);
});
