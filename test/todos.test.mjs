import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PersonalAgent } from '../src/personal-agent.mjs';
import { identityOf } from '../src/durable-store.mjs';
import { parseDue, todoCommand, todoListText, missingParts } from '../src/todos.mjs';
import { assistantSystemPrompt, ASSISTANT_SYSTEM_PROMPT } from '../src/runtime-adapter.mjs';
import { loadConfig } from '../weixin-meta-agent.mjs';

const flush = () => new Promise(resolve => setImmediate(resolve));
const DAY = 24 * 60 * 60 * 1000, TZ = 'Asia/Shanghai';
// Saturday 2026-11-07 10:00 in Shanghai.
const START = Date.UTC(2026, 10, 7, 2, 0);

class FakeHost {
  constructor() { this.available = true; this.turns = []; }
  turn(request) { return new Promise(resolve => this.turns.push({ request, resolve })); }
}
function fixture(t, { todos = true, followups = false, briefTime = 'off' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'im-todos-'));
  let seq = 0, time = START;
  const owner = identityOf({ accountId: 'b', fromUserId: 'u' });
  const options = { root, bot: { async sendText(m) { return { messageId: m.clientId }; } }, launcher: () => {}, now: () => time, log: { warn() {}, info() {}, error() {} },
    adapter: { settings: () => ({ bin: 'fake', profile: '/fake/config.json' }), env: {} },
    cfg: { allowFrom: ['u'], groupTrigger: 'off', decisionPollMs: 0, slowNoticeMs: 0, typing: false, todos, followups, briefTime } };
  const make = () => { const app = new PersonalAgent(options); app.store.update(s => { s.notificationPreferences[owner] = { timeZone: TZ }; }); return app; };
  let app = make(), host = new FakeHost(); app.setTalkHost(host);
  const msg = (text, extra = {}) => ({ accountId: 'b', fromUserId: 'u', messageId: String(++seq), contextToken: 'token', commandText: text, text, ...extra });
  t.after(async () => { await app.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return {
    get app() { return app; }, get host() { return host; }, owner, advance(ms) { time += ms; },
    async restart() { await app.close(); app = make(); host = new FakeHost(); app.setTalkHost(host); return app; },
    async say(text, extra) { const before = host.turns.length; app.accept(msg(text, extra)); await app.tick(); await flush(); return host.turns.length > before ? host.turns.at(-1) : null; },
    async end(turn, result = {}) { turn.resolve({ ok: true, subtype: 'success', text: '好的', sessionId: 's', ...result }); await flush(); await flush(); },
    tool(turn, name, input = {}) { return app.tools.call(name, input, { turnId: turn.request.id }); },
    last() { return Object.values(app.store.state.outbox).filter(o => o.kind !== 'file').sort((a, b) => a.createdAt - b.createdAt).at(-1)?.text; },
    todo(id) { return app.store.state.todos?.[id]; },
    /** One chat turn in which the assistant records complete todos; returns the turn's reply. */
    async record(...items) {
      const turn = await this.say('记一下');
      for (const item of items) { const out = await this.tool(turn, 'todo_create', item); assert.equal(out.isError, false, out.content); }
      await this.end(turn, { text: '好的' });
      return this.last();
    },
  };
}

test('due dates are read in the owner\'s time zone; past and malformed ones are refused', () => {
  assert.deepEqual(parseDue('2026-11-13', START, TZ), { date: '2026-11-13' });
  assert.deepEqual(parseDue('2026-11-07', START, TZ), { date: '2026-11-07' }, 'today is fine');
  assert.equal(parseDue('2026-11-07 18:00', START, TZ).at, Date.UTC(2026, 10, 7, 10, 0));
  assert.equal(parseDue('', START, TZ), null);
  for (const bad of ['2026-11-06', '2026-11-07 09:00', '2026-02-30', '下周五']) assert.throws(() => parseDue(bad, START, TZ), undefined, bad);
});

test('commands are exact; ordinary sentences are not commands', () => {
  assert.deepEqual(todoCommand('待办'), { op: 'list' });
  assert.deepEqual(todoCommand('/todo 买牛奶'), { op: 'add', title: '买牛奶' });
  assert.deepEqual(todoCommand('收 1、3'), { op: 'triage', verb: 'accept', numbers: [1, 3] });
  assert.deepEqual(todoCommand('完成 t5 T6'), { op: 'ids', verb: 'done', ids: ['T5', 'T6'] });
  assert.deepEqual(todoCommand('删 T5'), { op: 'ids', verb: 'drop', ids: ['T5'] });
  for (const text of ['待办事项有哪些', '完成了', '删除', '收到', '记一下明天开会', '1']) assert.equal(todoCommand(text), null, text);
});

test('switched off: nothing changes — 待办 goes to the assistant and no todo tools are offered', async t => {
  const f = fixture(t, { todos: false });
  assert.ok(await f.say('待办'));
  assert.equal(f.app.tools.specs.some(s => s.name.startsWith('todo_')), false);
  assert.equal(assistantSystemPrompt({}), ASSISTANT_SYSTEM_PROMPT);
  assert.equal(loadConfig({}).todos, false); assert.equal(loadConfig({ IM_TODO_ENABLED: 'true' }).todos, true);
});

test('a complete todo is recorded and confirmed by IM; duplicates and bad dates are refused', async t => {
  const f = fixture(t);
  assert.ok(f.app.tools.specs.some(s => s.name === 'todo_create'));
  const turn = await f.say('记一下，下周五前给老王发报价');
  const out = await f.tool(turn, 'todo_create', { title: '发报价', target: '老王', due: '2026-11-13' });
  assert.equal(out.isError, false, out.content);
  assert.match((await f.tool(turn, 'todo_create', { title: '发 报价！', target: '老王', due: '2026-11-14' })).content, /已有 T1/);
  const past = await f.tool(turn, 'todo_create', { title: '交周报', target: '部门', due: '2026-11-06' });
  assert.equal(past.isError, true); assert.match(past.content, /已经过去/);
  await f.end(turn, { text: '记好了' });
  const todo = f.todo('T1');
  assert.equal(todo.status, 'open'); assert.equal(todo.target, '老王'); assert.deepEqual(todo.due, { date: '2026-11-13' });
  assert.equal(todo.source.kind, 'explicit'); assert.equal(todo.source.quote, '记一下，下周五前给老王发报价');
  assert.equal(Object.keys(f.app.store.state.todos).length, 1);
  assert.match(f.last(), /^记好了\n\n📝 已记下 T1 【老王】发报价（11-13 周五）$/);
});

test('对象 defaults to 自己; a missing 日期 makes a draft, not a todo, until the user supplies it', async t => {
  const f = fixture(t);
  const turn = await f.say('记一下发报价');
  const out = await f.tool(turn, 'todo_create', { title: '发报价' });
  assert.equal(out.isError, false);
  assert.match(out.content, /^没有记进待办：还缺日期。已暂存为草稿 T1（发报价）。请问用户什么时候前要完成/);
  await f.end(turn, { text: '什么时候前要发？' });
  assert.equal(f.last(), '什么时候前要发？', 'no "已记下" for a draft');
  assert.equal(f.todo('T1').status, 'inbox'); assert.equal(f.todo('T1').target, '自己'); assert.equal(f.todo('T1').acceptPending, true);
  assert.deepEqual(missingParts(f.todo('T1')), ['日期']);

  const answer = await f.say('下周五前，发给老王');
  assert.match(answer.request.prompt, /等用户补充的草稿（补全后 IM 自动记进待办）：T1 【自己】发报价（缺：日期）/);
  await f.tool(answer, 'todo_update', { id: 'T1', target: '老王', due: '2026-11-13' });
  await f.end(answer, { text: '好的' });
  assert.equal(f.todo('T1').status, 'open'); assert.equal(f.todo('T1').acceptPending, undefined);
  assert.match(f.last(), /好的\n\n📝 已记下 T1 【老王】发报价（11-13 周五）/);
  await f.record({ title: '喝水', due: '2026-11-07 15:00' });
  assert.equal(f.todo('T2').target, '自己'); assert.equal(f.todo('T2').status, 'open');
});

test('a recorded todo keeps its 对象 and 日期: they can be changed, not cleared', async t => {
  const f = fixture(t);
  await f.record({ title: '发报价', target: '老王', due: '2026-11-13' });
  const turn = await f.say('报价不用定日期了');
  const due = await f.tool(turn, 'todo_update', { id: 'T1', due: '' });
  assert.equal(due.isError, true); assert.match(due.content, /日期是待办的必填项/);
  const target = await f.tool(turn, 'todo_update', { id: 'T1', target: '' });
  assert.equal(target.isError, true); assert.match(target.content, /对象是待办的必填项/);
  assert.equal((await f.tool(turn, 'todo_update', { id: 'T1', due: '2026-11-20', target: '老王和小张' })).isError, false);
  await f.end(turn);
  assert.equal(f.todo('T1').target, '老王和小张'); assert.deepEqual(f.todo('T1').due, { date: '2026-11-20' });
});

test('待整理: complete items are accepted; incomplete ones are held until the user fills them in', async t => {
  const f = fixture(t);
  const turn = await f.say('明天得去趟区税务局，还要交物业费，烦');
  await f.tool(turn, 'todo_create', { title: '办退税', target: '区税务局', due: '2026-11-08', inferred: true });
  await f.tool(turn, 'todo_create', { title: '交物业费', target: '阳光物业', inferred: true });
  await f.tool(turn, 'todo_create', { title: '整理发票', inferred: true });
  await f.end(turn, { text: '辛苦了' });
  assert.equal(f.last(), '辛苦了', 'nothing is said about 待整理');
  assert.equal(await f.say('收 1'), null);
  assert.match(f.last(), /请先发“待办”查看待整理列表/);
  await f.say('待办');
  assert.match(f.last(), /待整理（还没记进待办[^\n]*）\n1\. T1 【区税务局】办退税（11-08 周日）\n2\. T2 【阳光物业】交物业费（缺：日期）\n3\. T3 【自己】整理发票（缺：日期）/);
  await f.say('收 1 2');
  assert.match(f.last(), /^已收进待办：\n• T1 【区税务局】办退税（11-08 周日）\n还缺对象或日期，暂不能收进待办：\n• T2 【阳光物业】交物业费（缺：日期）\n直接告诉我缺的内容/);
  assert.equal(f.todo('T1').status, 'open'); assert.equal(f.todo('T2').status, 'inbox'); assert.equal(f.todo('T2').acceptPending, true);
  const fill = await f.say('物业费月底前交');
  assert.match(fill.request.prompt, /等用户补充的草稿[^\n]*T2 【阳光物业】交物业费（缺：日期）/);
  assert.match(fill.request.prompt, /待整理 1 条：T3 整理发票/);
  await f.tool(fill, 'todo_update', { id: 'T2', due: '2026-11-30' });
  await f.end(fill, { text: '好的' });
  assert.equal(f.todo('T2').status, 'open');
  assert.match(f.last(), /📝 已记下 T2 【阳光物业】交物业费（11-30 周一）/);
  await f.say('删 9');
  assert.match(f.last(), /没有第 9 条/);
  await f.say('全删');
  assert.equal(f.todo('T3').status, 'dropped');
  await f.say('全收');
  assert.equal(f.last(), '待整理是空的。');
});

test('/todo is handed to the assistant, which applies the same rules', async t => {
  const f = fixture(t);
  const turn = await f.say('/todo 下周五前给老王发报价');
  assert.ok(turn, '/todo starts an assistant turn');
  assert.match(turn.request.prompt, /\[用户用 \/todo 要记一条待办：按待办规则调用 todo_create；对象、日期缺了就问用户，不要自己编\]\n下周五前给老王发报价$/);
});

test('完成 and 删 work without the assistant; closed todos are deleted a day later', async t => {
  const f = fixture(t);
  await f.record({ title: '买牛奶', target: '家里', due: '2026-11-07' }, { title: '修自行车', target: '自己', due: '2026-11-10' });
  assert.equal(await f.say('完成 T1'), null);
  assert.match(f.last(), /^✅ 已完成 T1 买牛奶\n还有 1 条待办。$/);
  await f.say('删 T2');
  assert.match(f.last(), /🗑️ 已删除 T2 修自行车\n还有 0 条待办。/);
  await f.say('完成 T1');
  assert.match(f.last(), /T1 已经完成/);
  await f.say('完成 T9');
  assert.match(f.last(), /没有找到 T9/);
  f.advance(DAY + 1000); await f.app.tick();
  assert.equal(Object.keys(f.app.store.state.todos).length, 0);
  await f.say('待办');
  assert.match(f.last(), /目前没有待办/);
});

test('waiting moves a todo to 等别人 and back; todo_close and todo_list', async t => {
  const f = fixture(t);
  await f.record({ title: '合同签字', target: 'A 客户', due: '2026-11-13' });
  const turn = await f.say('合同等小李回复');
  assert.equal((await f.tool(turn, 'todo_update', { id: 'T1', waiting_on: '小李回复' })).isError, false);
  assert.equal(f.todo('T1').status, 'waiting');
  assert.equal((await f.tool(turn, 'todo_update', { id: 'T1' })).isError, true, 'nothing to change');
  assert.match((await f.tool(turn, 'todo_list')).content, /等别人\n• T1 【A 客户】合同签字（等小李回复 0 天；11-13 周五）/);
  await f.end(turn, { text: '改好了' });
  assert.match(f.last(), /改好了\n\n✏️ 已更新 T1 【A 客户】合同签字（等小李回复 0 天；11-13 周五）/);
  const second = await f.say('小李回了');
  await f.tool(second, 'todo_update', { id: 't1', waiting_on: '' });
  assert.equal(f.todo('T1').status, 'open');
  assert.match((await f.tool(second, 'todo_close', { id: 'T1', reason: 'done' })).content, /✅ 已完成 T1/);
  assert.equal((await f.tool(second, 'todo_update', { id: 'T1', title: 'x' })).isError, true, 'a closed todo is not edited');
});

test('the assistant sees the list every turn, overdue first', async t => {
  const f = fixture(t);
  await f.record({ title: '看合同', target: 'A 客户', due: '2026-11-13' }, { title: '交周报', target: '部门', due: '2026-11-07 18:00' }, { title: '去体检', inferred: true });
  f.advance(DAY);
  const next = await f.say('今天干嘛');
  assert.match(next.request.prompt, /\[你的待办，IM 记录\]\n- T2 【部门】交周报（逾期：11-07 周六 18:00） ⏰过期待用户决定[^\n]*\n- T1 【A 客户】看合同（11-13 周五）\n待整理 1 条：T3 去体检/);
});

test('the board shows todos even with unfinished-work tracking off', async t => {
  const f = fixture(t);
  await f.record({ title: '买牛奶', target: '家里', due: '2026-11-08' }, { title: '合同签字', target: 'A 客户', due: '2026-11-13', waiting_on: '小李' }, { title: '去体检', inferred: true });
  assert.equal(await f.say('看板'), null);
  assert.match(f.last(), /^📋 看板 · .*\n\n你的待办\n• T1 【家里】买牛奶（11-08 周日）\n\n等别人\n• T2 【A 客户】合同签字（等小李 0 天；11-13 周五）\n\n待整理\n• 1 条，发“待办”查看并确认/);
});

test('unconfirmed 待整理 items and drafts are dropped after seven days; todos are never cleaned up', async t => {
  const f = fixture(t);
  await f.record({ title: '学 Rust', target: '自己', due: '2026-12-31' });
  const turn = await f.say('也许要去体检，还有记一下买书');
  await f.tool(turn, 'todo_create', { title: '去体检', inferred: true });
  await f.tool(turn, 'todo_create', { title: '买书' });
  await f.end(turn);
  f.advance(7 * DAY + 1000); await f.app.tick();
  assert.equal(f.todo('T2').closeReason, 'inbox-expired'); assert.equal(f.todo('T3').closeReason, 'inbox-expired');
  f.advance(30 * DAY); await f.app.tick();
  assert.equal(f.todo('T2'), undefined); assert.equal(f.todo('T1').status, 'open');
});

test('limits, and asking for an entry already in 待整理 completes it instead of duplicating', async t => {
  const f = fixture(t);
  const turn = await f.say('记一堆');
  for (let i = 0; i < 10; i++) assert.equal((await f.tool(turn, 'todo_create', { title: `事情 ${i}`, target: '自己', due: '2026-11-20' })).isError, false);
  const over = await f.tool(turn, 'todo_create', { title: '事情 10', target: '自己', due: '2026-11-20' });
  assert.equal(over.isError, true); assert.match(over.content, /一轮最多记 10 条/);
  await f.end(turn);
  const heard = await f.say('得交物业费');
  await f.tool(heard, 'todo_create', { title: '交物业费', inferred: true });
  await f.end(heard);
  const ask = await f.say('记一下交物业费');
  assert.match((await f.tool(ask, 'todo_create', { title: '交物业费' })).content, /还缺日期。已暂存为草稿 T11/);
  await f.end(ask, { text: '交给谁？什么时候？' });
  assert.equal(f.todo('T11').acceptPending, true); assert.equal(f.todo('T12'), undefined);
  const fill = await f.say('阳光物业，月底前');
  await f.tool(fill, 'todo_create', { title: '交物业费', target: '阳光物业', due: '2026-11-30' });
  await f.end(fill);
  assert.equal(f.todo('T11').status, 'open'); assert.equal(f.todo('T12'), undefined);
  assert.match(f.last(), /📝 已从待整理转为待办 T11 【阳光物业】交物业费（11-30 周一）/);
});

test('todos survive a restart', async t => {
  const f = fixture(t);
  await f.record({ title: '买牛奶', target: '家里', due: '2026-11-08' });
  await f.restart();
  await f.say('待办');
  assert.match(f.last(), /接下来\n• T1 【家里】买牛奶（11-08 周日）/);
});

test('with both features on, the stores are separate: F for unfinished work, T for todos', async t => {
  const f = fixture(t, { followups: true });
  const turn = await f.say('渲染视频');
  await f.end(turn, { ok: false, subtype: 'timeout', text: '渲染中' });
  assert.equal(f.app.store.state.followups.F1.kind, 'followup');
  assert.equal(f.app.store.state.todos, undefined, 'nothing in the todo store');
  await f.record({ title: '买牛奶', target: '家里', due: '2026-11-08' });
  assert.equal(f.todo('T1').kind, 'todo');
  await f.say('完成 F1');
  assert.match(f.last(), /已关闭 F1，不再继续。/);
  assert.equal(f.app.store.state.followups.F1.status, 'done');
  await f.say('完成 T1');
  assert.match(f.last(), /✅ 已完成 T1 买牛奶/);
  const prompt = assistantSystemPrompt({ followups: true, todos: true });
  assert.ok(prompt.indexOf('三项缺一不可') < prompt.indexOf('followup_close') && prompt.indexOf('followup_close') < prompt.indexOf('回复格式'));
});

test('the list groups overdue, today, upcoming and waiting', () => {
  const todos = [
    { id: 'T1', kind: 'todo', status: 'open', title: '报价', target: '老王', due: { date: '2026-11-06' }, createdAt: 1 },
    { id: 'T2', kind: 'todo', status: 'open', title: '周报', target: '部门', due: { at: Date.UTC(2026, 10, 7, 10, 0) }, createdAt: 2 },
    { id: 'T3', kind: 'todo', status: 'open', title: '学 Rust', target: '自己', due: { date: '2026-12-31' }, createdAt: 3 },
    { id: 'T4', kind: 'todo', status: 'waiting', title: '签字', target: 'A 客户', due: { date: '2026-11-13' }, waitingOn: '小李', waitingSince: START - 3 * DAY, createdAt: 4 },
  ];
  assert.match(todoListText(todos, START, TZ).text, /逾期\n• T1 【老王】报价（逾期：11-06 周五）\n\n今天\n• T2 【部门】周报（今天 18:00）\n\n接下来\n• T3 【自己】学 Rust（12-31 周四）\n\n等别人\n• T4 【A 客户】签字（等小李 3 天；11-13 周五）/);
});
