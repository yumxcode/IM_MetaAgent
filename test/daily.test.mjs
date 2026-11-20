import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PersonalAgent } from '../src/personal-agent.mjs';
import { identityOf } from '../src/durable-store.mjs';
import { parseBriefTime, postponeCommand, newlyOverdue } from '../src/daily.mjs';
import { loadConfig } from '../weixin-meta-agent.mjs';

const flush = () => new Promise(resolve => setImmediate(resolve));
const MIN = 60 * 1000, HOUR = 60 * MIN, DAY = 24 * HOUR, TZ = 'Asia/Shanghai';
// Saturday 2026-11-07 07:00 in Shanghai.
const START = Date.UTC(2026, 10, 6, 23, 0);

class FakeHost {
  constructor() { this.available = true; this.turns = []; }
  turn(request) { return new Promise(resolve => this.turns.push({ request, resolve })); }
}
function fixture(t, { todos = true, briefTime = '08:30' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'im-daily-'));
  let seq = 0, time = START;
  const owner = identityOf({ accountId: 'b', fromUserId: 'u' }), sent = [];
  const app = new PersonalAgent({ root, bot: { async sendText(m) { sent.push(m.text); return { messageId: m.clientId }; } }, launcher: () => {}, now: () => time,
    log: { warn() {}, info() {}, error() {} }, adapter: { settings: () => ({ bin: 'fake' }), env: {} },
    cfg: { allowFrom: ['u'], decisionPollMs: 0, statePollMs: 0, slowNoticeMs: 0, typing: false, todos, briefTime } });
  app.store.update(s => { s.notificationPreferences[owner] = { timeZone: TZ }; });
  const host = new FakeHost(); app.setTalkHost(host);
  t.after(async () => { await app.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const msg = (text, extra = {}) => ({ accountId: 'b', fromUserId: 'u', messageId: String(++seq), contextToken: 'token', commandText: text, text, ...extra });
  const f = {
    app, host, owner, sent,
    at(ms) { time = ms; }, advance(ms) { time += ms; }, get now() { return time; },
    async tick() { await app.tick(); await flush(); },
    async say(text, extra) { const before = host.turns.length; app.accept(msg(text, extra)); await app.tick(); await flush(); return host.turns.length > before ? host.turns.at(-1) : null; },
    /** Record complete todos in one assistant turn. */
    async record(...items) {
      const turn = await f.say('记一下');
      for (const item of items) { const out = await app.tools.call('todo_create', item, { turnId: turn.request.id }); assert.equal(out.isError, false, out.content); }
      turn.resolve({ ok: true, subtype: 'success', text: '好的', sessionId: 's' }); await flush(); await flush();
    },
    /** Texts still in the outbox (a sent message without a ref keeps no text) plus what the bot sent. */
    texts() { return Object.values(app.store.state.outbox).filter(o => o.kind !== 'file' && typeof o.text === 'string').sort((a, b) => a.createdAt - b.createdAt).map(o => o.text); },
    briefs() { return [...new Set([...f.sent, ...f.texts()])].filter(x => x.startsWith('📋 每日提醒')); },
    last() { return f.texts().at(-1); },
    todo(id) { return app.store.state.todos?.[id]; },
  };
  return f;
}
const shanghai = (d, h, m = 0) => Date.UTC(2026, 10, d, h - 8, m);

test('brief time and 延期 parsing', () => {
  assert.equal(parseBriefTime('08:30'), 510); assert.equal(parseBriefTime('off'), null); assert.throws(() => parseBriefTime('8点'));
  assert.equal(loadConfig({}).briefTime, '08:30'); assert.equal(loadConfig({ IM_BRIEF_TIME: 'off' }).briefTime, 'off');
  assert.deepEqual(postponeCommand('延期 T3 3天'), { op: 'postpone', id: 'T3', spec: { days: 3 } });
  assert.deepEqual(postponeCommand('推迟到 11-20'), { op: 'postpone', spec: { month: 11, day: 20 } });
  assert.deepEqual(postponeCommand('延期 明天'), { op: 'postpone', spec: { days: 1 } });
  for (const text of ['延期', '推迟 30 分钟', '延期 T3 下下周', '会议延期了']) assert.equal(postponeCommand(text), null, text);
});

test('the daily reminder goes out once a day at 08:30, weekends too, built from IM records', async t => {
  const f = fixture(t);
  await f.record({ title: '交周报', target: '部门', due: '2026-11-07 18:00' }, { title: '看合同', target: 'A 客户', due: '2026-11-13' }, { title: '学 Rust', due: '2026-12-31' });
  f.app.store.update(s => { s.tasks.A1 = { id: 'A1', owner: f.owner, status: 'running', goal: '写季度报告', workspace: '/w', createdAt: f.now, lastActivityAt: f.now };
    f.app.applyScheduleOps(s, f.owner, { accountId: 'b', fromUserId: 'u' }, [{ type: 'create', text: '喝水', at: shanghai(7, 15), timeZone: TZ }]); });
  await f.tick();
  assert.equal(f.briefs().length, 0, 'not before 08:30');
  f.at(shanghai(7, 8, 30)); await f.tick();
  const [brief] = f.briefs();
  assert.equal(brief, ['📋 每日提醒 · 11-07 周六', '', '今天', '• T1 【部门】交周报（今天 18:00）', '', '接下来 7 天', '• T2 【A 客户】看合同（11-13 周五）', '',
    '今天的提醒', '• 15:00 喝水（R1）', '', '工作任务', '• A1 · 运行中 · 写季度报告', '', '回复“完成 T1”“删 T1”，“待办”查看全部。'].join('\n'));
  assert.equal(Object.values(f.app.store.state.outbox).find(o => o.text === brief).unsolicited, true, 'waits out quiet hours like other unsolicited messages');
  f.advance(HOUR); await f.tick();
  assert.equal(f.briefs().length, 1, 'once a day');
  f.at(shanghai(8, 8, 31)); await f.tick();
  assert.equal(f.briefs().length, 2, 'Sunday too');
  assert.match(f.briefs()[1], /^📋 每日提醒 · 11-08 周日/);
});

test('nothing to say, nothing sent; a day missed until 12:00 is skipped; IM_BRIEF_TIME=off sends none', async t => {
  const f = fixture(t);
  await f.record({ title: '学 Rust', due: '2026-12-31' });
  f.at(shanghai(7, 8, 30)); await f.tick();
  assert.equal(f.briefs().length, 0, 'only a todo beyond 7 days');
  assert.equal(f.app.store.state.briefs[f.owner].empty, true);
  const g = fixture(t);
  await g.record({ title: '看合同', target: 'A 客户', due: '2026-11-13' });
  g.at(shanghai(7, 12, 5)); await g.tick();
  assert.equal(g.briefs().length, 0); assert.equal(g.app.store.state.briefs[g.owner].skipped, true);
  const h = fixture(t, { briefTime: 'off' });
  await h.record({ title: '看合同', target: 'A 客户', due: '2026-11-13' });
  h.at(shanghai(7, 8, 30)); await h.tick();
  assert.equal(h.briefs().length, 0);
  const off = fixture(t, { todos: false });
  off.at(shanghai(7, 8, 30)); await off.tick();
  assert.equal(off.texts().length, 0);
});

test('a timed todo is reminded once when it passes; deleted 24 hours after the reminder was sent, not before', async t => {
  const f = fixture(t, { briefTime: 'off' });
  await f.record({ title: '交周报', target: '部门', due: '2026-11-07 18:00' });
  f.at(shanghai(7, 17, 59)); await f.tick();
  assert.equal(f.todo('T1').overdue, undefined);
  f.at(shanghai(7, 18, 0)); await f.tick();
  assert.equal(f.last(), '⏰ T1 已过期 · 【部门】交周报\n截止：11-07 周六 18:00\n延期回复“延期 T1 3天”或“延期 T1 到 11-10”，做完了回复“完成 T1”，不要了回复“删 T1”。\n24 小时内不回复将自动删除。');
  f.advance(HOUR); await f.tick();
  assert.equal(f.texts().filter(x => x.startsWith('⏰ T1')).length, 1, 'reminded once');
  f.advance(30 * HOUR); await f.tick();
  assert.equal(f.todo('T1').status, 'open', 'the reminder was never sent: the clock has not started');
  await f.app.flushOutbox();
  assert.ok(f.sent.some(x => x.startsWith('⏰ T1')));
  f.advance(23 * HOUR); await f.tick();
  assert.equal(f.todo('T1').status, 'open');
  f.advance(HOUR + 1000); await f.tick();
  assert.equal(f.todo('T1').status, 'dropped'); assert.equal(f.todo('T1').closeReason, 'overdue');
  assert.equal(f.app.store.state.briefNotes[f.owner][0].id, 'T1');
});

test('a date-only todo is reminded in the next morning\'s reminder; the deletion is reported the day after', async t => {
  const f = fixture(t);
  await f.record({ title: '发报价', target: '老王', due: '2026-11-07' });
  f.at(shanghai(7, 8, 30)); await f.tick();
  f.at(shanghai(8, 1, 0)); await f.tick();
  assert.equal(f.todo('T1').overdue, undefined, 'not in the middle of the night');
  f.at(shanghai(8, 8, 30)); await f.tick();
  const brief = f.briefs().at(-1);
  assert.match(brief, /^📋 每日提醒 · 11-08 周日\n\n已过期，请决定（24 小时内不回复将自动删除）\n• T1 【老王】发报价（逾期：11-07 周六）\n\n回复“完成 T1”“删 T1”；延期回复“延期 T1 3天”或“延期 T1 到 11-11”。$/);
  assert.equal(f.texts().filter(x => x.startsWith('⏰')).length, 0, 'no separate notice');
  assert.equal(f.todo('T1').overdue.key, 'brief:2026-11-08');
  await f.app.flushOutbox();
  f.advance(DAY + 1000); await f.tick();
  assert.equal(f.todo('T1').status, 'dropped');
  assert.match(f.briefs().at(-1), /^📋 每日提醒 · 11-09 周一\n\n已自动删除（过期 24 小时未处理）\n• T1 发报价/);
  f.at(shanghai(10, 8, 30)); await f.tick();
  assert.equal(f.app.store.state.briefs[f.owner].empty, true, 'the deletion was reported once; 11-10 had nothing to say');
});

test('延期 by number, by quoting the reminder, or bare when one todo waits; the assistant can postpone too', async t => {
  const f = fixture(t, { briefTime: 'off' });
  await f.record({ title: '交周报', target: '部门', due: '2026-11-07 18:00' }, { title: '发报价', target: '老王', due: '2026-11-07 19:00' });
  f.at(shanghai(7, 18, 0)); await f.tick();
  assert.equal(await f.say('延期 3天'), null, 'handled by IM');
  assert.equal(f.last(), '📅 已延期 T1 【部门】交周报（11-10 周二 18:00）', 'one todo waits, so a bare 延期 means it');
  assert.equal(f.todo('T1').overdue, undefined);
  assert.deepEqual(f.todo('T1').due, { at: shanghai(10, 18, 0) });
  f.at(shanghai(7, 19, 0)); await f.tick();
  f.app.store.update(s => { s.todos.T1.due = { at: shanghai(7, 18, 30) }; delete s.todos.T1.overdue; });
  f.at(shanghai(7, 19, 1)); await f.tick();
  await f.say('延期 到 11-20');
  assert.match(f.last(), /有 2 条过期待你决定，请写明编号/);
  await f.say('延期 到 11-20', { quoteContext: '[引用: ⏰ T2 已过期 · 【老王】发报价]' });
  assert.match(f.last(), /📅 已延期 T2 【老王】发报价（11-20 周五 19:00）/);
  await f.say('延期 T1 2026-11-06');
  assert.match(f.last(), /没有延期：2026-11-06 已经过去/);
  const turn = await f.say('周报推到下周一吧');
  assert.ok(turn, 'free-form postponing goes to the assistant');
  assert.match(turn.request.prompt, /T1 【部门】交周报（逾期：11-07 周六 18:30） ⏰过期待用户决定/);
  await f.app.tools.call('todo_update', { id: 'T1', due: '2026-11-09 18:00' }, { turnId: turn.request.id });
  assert.equal(f.todo('T1').overdue, undefined, 'a new date clears the overdue state');
});

test('newlyOverdue ignores drafts, closed and already reminded todos', () => {
  const now = shanghai(8, 9, 0);
  assert.equal(newlyOverdue({ status: 'inbox', due: { date: '2026-11-07' } }, now, TZ, 510), false);
  assert.equal(newlyOverdue({ status: 'done', due: { date: '2026-11-07' } }, now, TZ, 510), false);
  assert.equal(newlyOverdue({ status: 'open', due: { date: '2026-11-07' }, overdue: { at: 1 } }, now, TZ, 510), false);
  assert.equal(newlyOverdue({ status: 'waiting', due: { date: '2026-11-07' } }, now, TZ, 510), true);
  assert.equal(newlyOverdue({ status: 'open', due: { date: '2026-11-08' } }, now, TZ, 510), false);
});

/** A stand-in for createHumanTasks: only what PersonalAgent reads. */
const fakeHuman = (owner, tickets) => ({ openTickets: o => (o === owner ? tickets : []), isFilling: () => false, observe() {}, rememberOrigin() {} });

test('open H tickets are listed in the daily reminder and on 看板, linked to the task waiting on them', async t => {
  const f = fixture(t);
  f.app.setHumanTasks(fakeHuman(f.owner, [
    { ticketId: 'ht-0000000000000002', alias: 'H2', title: '拍摄运行视频', status: 'acked', sessionId: 'sess-1', waitMode: 'blocking', deadlineAt: START + 30 * DAY },
    { ticketId: 'ht-0000000000000003', alias: 'H3', title: '确认急停在手', status: 'delivered', sessionId: 'other', waitMode: 'parallel', deadlineAt: shanghai(7, 8, 30) + 2 * DAY - 1000, drafting: true },
  ]));
  f.app.store.update(s => { s.tasks.A1 = { id: 'A1', owner: f.owner, status: 'running', mode: 'sapiens', sessionId: 'sess-1', goal: '调步态', workspace: '/w', createdAt: f.now, lastActivityAt: f.now }; });
  f.at(shanghai(7, 8, 30)); await f.tick();
  const lines = ['人工工单（等你回填）', '• H2 · 已接单，待回填 · 拍摄运行视频（A1 在等你）', '• H3 · 填写中，草稿未提交 · 确认急停在手（2 天后过期）',
    '回复“/respond H2 填写”回填、“/respond H2 拒绝 原因”拒绝，也可以直接告诉我。'].join('\n');
  const [brief] = f.briefs();
  assert.ok(brief.includes(lines), brief);
  assert.doesNotMatch(brief, /完成 T1/, 'no todo hint without todos');
  assert.equal(await f.say('看板'), null);
  assert.ok(f.last().startsWith('📋 看板') && f.last().includes(lines), f.last());
});

test('看板 is available with only human tickets on; with none open it says so', async t => {
  const f = fixture(t, { todos: false });
  f.app.setHumanTasks(fakeHuman(f.owner, []));
  assert.equal(await f.say('看板'), null);
  assert.match(f.last(), /^📋 看板 · .*\n目前没有没做完的事/);
});

test('the grace period begins after the last part of a long overdue brief is delivered', async t => {
  const f = fixture(t);
  f.app.store.update(s => {
    s.todos = {};
    for (let n = 1; n <= 45; n++) {
      const id = `T${n}`;
      s.todos[id] = { id, kind: 'todo', owner: f.owner, status: 'open', target: '自己',
        title: '待'.repeat(110) + n, due: { date: '2026-11-06' }, createdAt: START };
    }
  });
  f.at(shanghai(7, 8, 30)); await f.tick();
  const parts = Object.values(f.app.store.state.outbox);
  assert.ok(parts.length > 1);
  const markSent = entries => f.app.store.update(s => {
    for (const e of entries) Object.assign(s.outbox[e.id], { status: 'sent', sentAt: f.now });
  });
  markSent(parts.slice(0, 1));
  f.advance(8 * DAY);
  f.app.prune();
  assert.ok(f.app.store.state.outbox[parts[0].id]);
  await f.tick();
  assert.equal(f.todo('T45').status, 'open');
  markSent(parts.slice(1));
  f.advance(DAY - 1); await f.tick();
  assert.equal(f.todo('T45').status, 'open');
  f.advance(1); await f.tick();
  assert.equal(f.todo('T45').closeReason, 'overdue');
});

test('a schedule or open human ticket alone makes its owner eligible for a brief', async t => {
  const f = fixture(t), ticketOwner = identityOf({ accountId: 'b', fromUserId: 'u2' });
  f.app.store.update(s => {
    s.notificationPreferences[ticketOwner] = { timeZone: TZ };
    f.app.applyScheduleOps(s, f.owner, { accountId: 'b', fromUserId: 'u' },
      [{ type: 'create', text: '喝水', at: shanghai(7, 15), timeZone: TZ }]);
  });
  f.app.setHumanTasks({ ...fakeHuman(ticketOwner, [{ alias: 'H1', status: 'acked', title: '检查急停' }]),
    openTicketOwners: () => [ticketOwner] });
  f.at(shanghai(7, 8, 30)); await f.tick();
  const messages = Object.values(f.app.store.state.outbox);
  assert.match(messages.find(o => o.owner === f.owner).text, /喝水/);
  assert.match(messages.find(o => o.owner === ticketOwner).text, /检查急停/);
});
