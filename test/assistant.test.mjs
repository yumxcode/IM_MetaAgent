import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { PersonalAgent, proposalOp, REF_TAG } from '../src/personal-agent.mjs';
import { atomicWrite, identityOf } from '../src/durable-store.mjs';
import { TalkHost, probeServe } from '../src/talk-host.mjs';
import { parseRoots, resolveInRoots, planCreate, WorkspaceCatalog, searchTokens, gitInfo } from '../src/workspaces.mjs';
import { parseAt, planSchedule } from '../src/schedules.mjs';
import { ASSISTANT_TOOL_SPECS } from '../src/assistant-tools.mjs';

const flush = () => new Promise(resolve => setImmediate(resolve));

/** A user folder tree: two projects inside the roots, one folder outside, one symlink escaping. */
function folders(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'im-roots-')));
  const roots = path.join(base, 'code'), outside = path.join(base, 'outside');
  fs.mkdirSync(path.join(roots, 'wechat-bot', '.git'), { recursive: true }); fs.mkdirSync(path.join(roots, 'notes')); fs.mkdirSync(outside);
  fs.writeFileSync(path.join(roots, 'wechat-bot', 'README.md'), '# 微信个人智能体\n以 meta-agent 为执行底座的微信机器人。');
  fs.writeFileSync(path.join(roots, 'wechat-bot', '.git', 'HEAD'), 'ref: refs/heads/main\n');
  fs.writeFileSync(path.join(roots, 'wechat-bot', '.git', 'config'), '[remote "origin"]\n\turl = https://user:secret-token@example.com/me/wechat-bot.git\n');
  fs.writeFileSync(path.join(roots, 'notes', 'README.md'), '读书笔记与周报');
  fs.symlinkSync(outside, path.join(roots, 'escape'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  return { base, roots, outside };
}

class FakeHost {
  constructor() { this.available = true; this.turns = []; this.next = null; }
  turn(request, options) {
    if (this.next) { const answer = this.next; this.next = null; return Promise.resolve({ id: request.id, ...answer }); }
    return new Promise(resolve => this.turns.push({ request, options, resolve }));
  }
}

function fixture(t, { cfg = {}, roots = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'im-assistant-'));
  const sent = [], files = [], launches = [], typing = [];
  let seq = 0, time = Date.UTC(2026, 9, 28, 1, 0);
  const bot = {
    async sendText(msg) { sent.push(msg); return { messageId: msg.clientId }; },
    async sendFileAttachment(msg) { files.push(msg); return {}; },
    async typing() { return { async start() { typing.push('start'); }, async stop() { typing.push('stop'); } }; },
  };
  const options = { root, bot, launcher: dir => { launches.push(dir); }, now: () => time, log: { warn() {}, info() {}, error() {} },
    adapter: { settings: () => ({ bin: 'fake', profile: '/fake/config.json' }), env: {} },
    cfg: { allowFrom: ['u', 'u2'], groupTrigger: 'off', maxConcurrent: 1, decisionPollMs: 0, statePollMs: 0, slowNoticeMs: 0, workspaceRoots: roots, ...cfg } };
  let app = new PersonalAgent(options), host = new FakeHost(); app.setTalkHost(host);
  const msg = (commandText, overrides = {}) => ({ accountId: 'b', fromUserId: 'u', messageId: String(++seq), contextToken: 'token', commandText, text: commandText, ...overrides });
  t.after(async () => { await app.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const f = { root, sent, files, launches, typing, msg, options, get app() { return app; }, get host() { return host; },
    advance(ms) { time += ms; }, get time() { return time; },
    async restart() { await app.close(); app = new PersonalAgent(options); host = new FakeHost(); app.setTalkHost(host); return app; },
    /** Accept a chat message and run until the assistant has it. Returns the pending turn. */
    async say(text, overrides) { app.accept(msg(text, overrides)); await app.tick(); await flush(); return host.turns.at(-1); },
    tool(turn, name, input = {}) { return app.tools.call(name, input, { turnId: turn.request.id }); },
    async answer(turn, result = {}) { turn.resolve({ ok: true, subtype: 'success', text: '好的', sessionId: 'chat-session', ...result }); await flush(); await flush(); },
    texts() { return Object.values(app.store.state.outbox).filter(o => o.kind !== 'file').map(o => o.text); },
    owner: identityOf({ accountId: 'b', fromUserId: 'u' }) };
  return f;
}

test('chat turns run on the resident assistant, show typing, resume the session and deliver outbox files', async t => {
  const f = fixture(t);
  f.app.store.update(state => { state.notificationPreferences[f.owner] = { timeZone: 'UTC' }; });
  const turn = await f.say('你好');
  assert.equal(f.launches.length, 0, 'no worker process for a chat turn');
  const execution = f.app.store.state.executions[turn.request.id];
  assert.equal(execution.transport, 'serve'); assert.equal(turn.request.sessionId, undefined);
  assert.match(turn.request.prompt, /^\[当前时间：2026-10-28 .*\]\n你好$/);
  fs.mkdirSync(path.join(turn.request.workspace, 'outbox'), { recursive: true });
  fs.writeFileSync(path.join(turn.request.workspace, 'outbox', 'summary.txt'), '摘要');
  await f.answer(turn, { text: '你好呀', costUsd: 0.01, timing: { firstEventMs: 5, totalMs: 9 }, result: { artifacts: [] } });
  const done = f.app.store.state.executions[turn.request.id];
  assert.equal(done.status, 'succeeded'); assert.equal(done.timing.firstEventMs, 5);
  assert.ok(f.texts().some(text => text.startsWith('你好呀') && /交付文件 1 个/.test(text)));
  assert.deepEqual(f.typing, ['start', 'stop']);
  await f.app.flushOutbox(); assert.equal(path.basename(f.files[0].filePath), '1-summary.txt');
  const second = await f.say('继续');
  assert.equal(second.request.sessionId, 'chat-session'); assert.equal(second.request.workspace, turn.request.workspace);
});

test('replies are sent as WeChat plain text: no #, ** or tables reach the user', async t => {
  const f = fixture(t);
  const turn = await f.say('A5 怎么样');
  await f.answer(turn, { text: '## 进展\n**v6 在跑**，已越过死亡窗口。\n\n| 指标 | 值 |\n|---|---|\n| 速度 | 0.56 m/s |\n\n- 预算余量不多' });
  assert.deepEqual(f.texts(), ['▎进展\nv6 在跑，已越过死亡窗口。\n\n• 速度：0.56 m/s\n\n• 预算余量不多']);
});

test('"正在处理，稍等…" is sent only when WeChat is not showing "正在输入"', async t => {
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const typing = fixture(t, { cfg: { slowNoticeMs: 30 } });
  const a = await typing.say('慢一点的问题');
  await wait(120);
  assert.deepEqual(typing.texts(), [], 'typing indicator shown: no extra message');
  await typing.answer(a);
  const plain = fixture(t, { cfg: { slowNoticeMs: 30 } });
  plain.app.bot.typing = undefined;
  const b = await plain.say('慢一点的问题');
  await wait(120);
  assert.deepEqual(plain.texts(), ['正在处理，稍等…']);
  await plain.answer(b);
});

test('/auto 目标 asks the assistant to settle the folder and propose; it never starts work by itself', async t => {
  const f = fixture(t);
  const turn = await f.say('/auto 修复登录失败的问题');
  assert.match(turn.request.prompt, /task_propose[\s\S]*修复登录失败的问题/);
  await f.answer(turn);
  assert.equal(Object.keys(f.app.store.state.tasks).length, 0); assert.equal(f.launches.length, 0);
});

test('a proposal starts work only after the user confirms, in the confirmed folder', async t => {
  const dirs = folders(t), f = fixture(t, { roots: [dirs.roots] });
  const turn = await f.say('帮我修一下微信机器人项目的登录');
  const search = JSON.parse((await f.tool(turn, 'workspace_search', { query: '微信机器人' })).content);
  assert.equal(search.results[0].name, 'wechat-bot');
  assert.doesNotMatch(JSON.stringify(search), /secret-token/, 'credentials in remotes are never shown');
  const proposed = await f.tool(turn, 'task_propose', { goal: '修复登录', workspace: path.join(dirs.roots, 'wechat-bot'), alternatives: [path.join(dirs.roots, 'notes')], reason: 'README 写的是微信机器人' });
  assert.equal(proposed.isError, false); assert.match(proposed.content, /P1/);
  await f.answer(turn, { text: '我已发出确认，回复“确认”即可开始。' });
  const card = f.texts().find(text => text.startsWith('📝 P1 待确认 · 启动新任务'));
  assert.match(card, /目标：修复登录/); assert.match(card, /wechat-bot（git main/); assert.match(card, /2\. .*notes/);
  assert.equal(Object.keys(f.app.store.state.tasks).length, 0, 'nothing runs before the user answers');
  f.app.accept(f.msg('确认')); await f.app.tick();
  const task = f.app.store.state.tasks.A1;
  assert.equal(task.workspace, path.join(dirs.roots, 'wechat-bot')); assert.equal(task.goal, '修复登录');
  assert.equal(f.launches.length, 1); assert.equal(JSON.parse(fs.readFileSync(path.join(f.launches[0], 'request.json'))).workspace, task.workspace);
  assert.ok(f.texts().some(text => text.startsWith('▶️ A1 已开始 · 修复登录\n目标：修复登录')));
  assert.equal(f.app.store.state.lastWorkspace[f.owner], task.workspace);
  f.app.accept(f.msg('确认')); await f.app.tick(); await f.app.tick();
  assert.equal(Object.keys(f.app.store.state.tasks).length, 1, 'a repeated confirmation does not start a second task');
});

test('proposals: choose an alternative, create a folder on confirm, cancel, supersede and expire', async t => {
  const dirs = folders(t), f = fixture(t, { roots: [dirs.roots] });
  let turn = await f.say('整理笔记');
  await f.tool(turn, 'task_propose', { goal: '整理笔记', workspace: path.join(dirs.roots, 'wechat-bot'), alternatives: [path.join(dirs.roots, 'notes')] });
  await f.answer(turn);
  f.app.accept(f.msg('2')); await f.app.tick();
  assert.equal(f.app.store.state.tasks.A1.workspace, path.join(dirs.roots, 'notes'));

  turn = await f.say('新开一个项目');
  await f.tool(turn, 'task_propose', { goal: '搭建新项目', create: { parent: dirs.roots, name: 'new-proj' } });
  await f.answer(turn);
  assert.equal(fs.existsSync(path.join(dirs.roots, 'new-proj')), false, 'created only after confirmation');
  f.app.accept(f.msg('好')); await f.app.tick();
  assert.equal(f.app.store.state.tasks.A2.workspace, path.join(dirs.roots, 'new-proj'));
  assert.ok(fs.statSync(path.join(dirs.roots, 'new-proj')).isDirectory());

  turn = await f.say('两个方案');
  await f.tool(turn, 'task_propose', { goal: '方案一' }); await f.tool(turn, 'task_propose', { goal: '方案二' });
  await f.answer(turn);
  const proposals = f.app.store.state.proposals;
  assert.equal(proposals.P3.status, 'superseded'); assert.equal(proposals.P4.status, 'pending');
  f.app.accept(f.msg('取消')); await f.app.tick();
  assert.equal(f.app.store.state.proposals.P4.status, 'cancelled');

  turn = await f.say('明天再说');
  await f.tool(turn, 'task_propose', { goal: '过期的提议' }); await f.answer(turn);
  f.advance(25 * 60 * 60 * 1000);
  f.app.accept(f.msg('确认')); await f.app.tick();
  assert.equal(Object.keys(f.app.store.state.tasks).length, 2, 'an expired proposal never starts work');
  assert.equal(Object.values(f.app.store.state.executions).at(-1).kind, 'talk', 'with nothing pending, "确认" is just chat');
  const quotedExpired = f.msg('确认', { quoteContext: '[引用: 【P5·确认】准备启动工作任务]' });
  f.app.accept(quotedExpired); await f.app.tick();
  assert.ok(f.texts().some(text => /P5 已过期/.test(text)));
  assert.equal(Object.keys(f.app.store.state.tasks).length, 2);
  assert.deepEqual([proposalOp('确认'), proposalOp('2号'), proposalOp('算了'), proposalOp('确认一下目录对不对')], [{ op: 'confirm' }, { op: 'choose', choice: 2 }, { op: 'cancel' }, null]);
});

test('folder tools stay inside IM_WORKSPACE_ROOTS and refuse symlink escapes', async t => {
  const dirs = folders(t), f = fixture(t, { roots: [dirs.roots] });
  const turn = await f.say('看看我的项目');
  const listed = JSON.parse((await f.tool(turn, 'workspace_list')).content);
  assert.deepEqual(listed.roots[0].folders, ['notes', 'wechat-bot'], 'symlinked folders are not offered');
  const peek = JSON.parse((await f.tool(turn, 'workspace_peek', { path: path.join(dirs.roots, 'wechat-bot') })).content);
  assert.match(peek.readme, /微信个人智能体/); assert.equal(peek.git.branch, 'main');
  for (const bad of [dirs.outside, path.join(dirs.roots, 'escape'), path.join(dirs.roots, '..'), 'relative/path']) {
    const result = await f.tool(turn, 'workspace_peek', { path: bad });
    assert.equal(result.isError, true, bad);
  }
  const refused = await f.tool(turn, 'task_propose', { goal: 'x', workspace: path.join(dirs.roots, 'escape') });
  assert.equal(refused.isError, true); assert.match(refused.content, /不在允许的范围/);
  assert.equal((await f.tool(turn, 'task_propose', { goal: 'x', create: { parent: dirs.roots, name: '../up' } })).isError, true);
  await f.answer(turn);
  assert.ok(!f.texts().some(text => /【P\d+·确认】/.test(text)), 'no card for a refused proposal');
  assert.equal((await f.tool(turn, 'workspace_list')).isError, true, 'tools only work during their own turn');
  const none = fixture(t);
  const noRoots = await none.say('找项目');
  assert.match((await none.tool(noRoots, 'workspace_search', { query: 'x' })).content, /未配置 IM_WORKSPACE_ROOTS/);
  await none.answer(noRoots);
});

test('quoted notices route back to their task, and notices reach the assistant once', async t => {
  const f = fixture(t);
  f.app.store.update(state => {
    state.tasks.A1 = { id: 'A1', owner: f.owner, goal: '生成周报', workspace: f.root, sessionId: 's', status: 'succeeded', mode: 'auto', result: { ok: true, text: '周报已生成' } };
    state.schedules.R1 = { id: 'R1', owner: f.owner, origin: { accountId: 'b', fromUserId: 'u' }, kind: 'remind', text: '交周报', at: f.time, nextAt: f.time, enabled: true };
    f.app.addReply(state, f.msg(''), '【A1·结果】本次执行已返回\n周报已生成，共 3 页', 'result-a1', { ref: { kind: 'task_result', refId: 'A1' }, notice: true });
  });
  await f.app.tick();
  const first = await f.say('刚才的提醒推迟一小时');
  assert.match(first.request.prompt, /\[期间发给用户的通知，供参考\][\s\S]*【A1·结果】[\s\S]*⏰ R1 提醒 交周报[\s\S]*\[用户消息\]\n刚才的提醒推迟一小时/);
  await f.answer(first);
  const second = await f.say('谢谢');
  assert.doesNotMatch(second.request.prompt, /期间发给用户的通知/);
  await f.answer(second);
  const quoted = await f.say('第二页再展开一下', { quoteContext: '[引用: 【A1·结果】本次执行已返回]' });
  assert.match(quoted.request.prompt, /\[用户引用的任务\]\nA1 · [\s\S]*生成周报/);
  await f.answer(quoted);
  const byText = await f.say('这个结果对吗', { quoteContext: '[引用: 周报已生成，共 3 页]', quotes: [{ body: '周报已生成，共 3 页' }] });
  assert.match(byText.request.prompt, /\[用户引用的任务\]\nA1/, 'a quote without the tag is matched by its text');
  await f.answer(byText);
  assert.equal(REF_TAG.exec('【待决策 A12】')[1], 'A12'); assert.equal(REF_TAG.exec('【R3·定时】')[1], 'R3');
  // New-style headers route the same way.
  const headed = await f.say('这个呢', { quoteContext: '[引用: ✅ A1 本轮完成 · 生成周报]' });
  assert.match(headed.request.prompt, /\[用户引用的任务\]\nA1/);
  await f.answer(headed);
});

test('task tools only touch the owner\'s tasks; steer and decide wait for the user\'s 确认', async t => {
  const f = fixture(t, { cfg: { maxConcurrent: 2 } });
  f.app.store.update(state => {
    state.tasks.A1 = { id: 'A1', owner: f.owner, goal: '写文档', workspace: f.root, sessionId: 's1', status: 'succeeded', mode: 'auto', runtime: { bin: 'fake' } };
    state.tasks.A2 = { id: 'A2', owner: identityOf({ accountId: 'b', fromUserId: 'u2' }), goal: '别人的', workspace: f.root, sessionId: 's2', status: 'succeeded', mode: 'auto', runtime: {} };
  });
  const autoRuns = () => Object.values(f.app.store.state.executions).filter(e => e.kind === 'auto');
  const turn = await f.say('给 A1 加一章');
  assert.match((await f.tool(turn, 'task_status')).content, /A1 · 已完成 · 写文档/);
  assert.doesNotMatch((await f.tool(turn, 'task_status')).content, /别人的/);
  assert.equal((await f.tool(turn, 'task_steer', { task: 'A2', text: '删除' })).isError, true);
  assert.equal((await f.tool(turn, 'task_decide', { task: 'A1', answer: '用 prod' })).isError, true, 'no pending decision');
  const steered = await f.tool(turn, 'task_steer', { task: 'a1', text: '加一章 FAQ' });
  assert.equal(steered.isError, false); assert.match(steered.content, /用户回复“确认”后 IM 才会交给 A1/);
  assert.equal(autoRuns().length, 0, 'nothing reaches the task before the user confirms');
  assert.deepEqual(f.texts(), [], 'the card waits for the reply');
  await f.answer(turn, { text: '我拟了一条补充，回复“确认”即可发给 A1。' });
  // Reply first, then the card it talks about.
  assert.deepEqual(f.texts(), ['我拟了一条补充，回复“确认”即可发给 A1。', '📝 P1 待确认 · 交给 A1 的补充\n\n加一章 FAQ\n\n↩️ 回复“确认”发送，“取消”放弃；要改内容直接说']);
  f.app.accept(f.msg('确认')); await f.app.tick(); for (let i = 0; i < 4; i++) await flush(); await f.app.tick();
  // This adapter cannot hand off, so IM resumes the session itself.
  assert.equal(autoRuns().length, 1);
  assert.equal(autoRuns()[0].intent, 'steer'); assert.equal(autoRuns()[0].prompt, '加一章 FAQ'); assert.equal(autoRuns()[0].resumeSessionId, 's1');
  assert.ok(f.texts().includes('📨 A1 补充已送达 · 写文档\n由 IM 恢复执行，这一轮结束时通知结果。'));
  assert.equal(f.app.store.state.proposals.P1.status, 'confirmed');
  f.app.accept(f.msg('确认')); await f.app.tick();
  assert.equal(autoRuns().length, 1, 'a repeated 确认 delivers nothing more');
});

/** Fixture whose runtime adapter can hand work to the runtime (RuntimeAdapter.handOff). */
function handoffFixture(t, handOff) {
  const f = fixture(t, { cfg: { maxConcurrent: 2 } });
  const calls = [];
  f.app.adapter.handOff = async job => { calls.push(job); return handOff(job); };
  f.app.store.update(state => {
    state.tasks.A5 = { id: 'A5', owner: f.owner, goal: 'X1 训练\n很长的说明', workspace: f.root, sessionId: 's5', status: 'needs-decision', mode: 'auto', runtime: { bin: 'fake' },
      decision: { wakeId: 'auto-wake-9', question: '下一步选哪条？', notifiedAt: 1 }, origin: { accountId: 'b', fromUserId: 'u' } };
  });
  return { f, calls };
}
const handed = (text, handoff = { from: 'needs-decision', steered: true, state: 'running' }) => ({ ok: true, subtype: 'handed_off', sessionId: 's5', text, handoff });

/** Run the user's 确认 through the inbox and let the asynchronous delivery finish. */
async function confirm(f, text = '确认') { f.app.accept(f.msg(text)); await f.app.tick(); for (let i = 0; i < 6; i++) await flush(); }

test('a decision through the assistant waits for 确认, then goes to the runtime without an IM process', async t => {
  const { f, calls } = handoffFixture(t, () => handed('决定已送达，runtime 已恢复执行（tasks 中显示为运行）。'));
  const turn = await f.say('1. 接受0.7m/s 2. 不接受滑行');
  const result = await f.tool(turn, 'task_decide', { task: 'A5', answer: '用户原话：「1. 接受0.7m/s 2. 不接受滑行」' });
  assert.equal(result.isError, false, result.content);
  assert.equal(calls.length, 0, 'not handed over before the user confirms');
  await f.answer(turn, { text: '已拟好，回复“确认”即可。' });
  assert.deepEqual(f.texts(), ['已拟好，回复“确认”即可。', '📝 P1 待确认 · 交给 A5 的决定\n回答：下一步选哪条？\n\n用户原话：「1. 接受0.7m/s 2. 不接受滑行」\n\n↩️ 回复“确认”发送，“取消”放弃；要改内容直接说']);
  await confirm(f);
  assert.equal(calls.length, 1);
  assert.deepEqual({ intent: calls[0].intent, expectedWakeId: calls[0].expectedWakeId, resumeSessionId: calls[0].resumeSessionId, prompt: calls[0].prompt },
    { intent: 'steer', expectedWakeId: 'auto-wake-9', resumeSessionId: 's5', prompt: '用户原话：「1. 接受0.7m/s 2. 不接受滑行」' });
  assert.equal(Object.values(f.app.store.state.executions).filter(e => e.kind === 'auto').length, 0, 'IM does not resume the session itself');
  const task = f.app.store.state.tasks.A5;
  assert.equal(task.status, 'handed_off'); assert.ok(task.decision.answeredAt); assert.equal(task.handoff.state, 'running');
  assert.equal(f.texts().at(-1), '📨 A5 决定已送达 · X1 训练\nruntime 已恢复执行（tasks 中显示为运行）。');
  assert.equal(f.app.store.state.proposals.P1.status, 'confirmed');
});

test('the card is sent after the reply that explains it; a superseded card is never sent; an interrupted turn still sends its card', async t => {
  const { f } = handoffFixture(t, () => handed('x'));
  f.app.store.update(state => { Object.assign(state.tasks.A5, { status: 'succeeded', decision: undefined }); });
  let turn = await f.say('A5 训练如何');
  await f.tool(turn, 'task_steer', { task: 'A5', text: '先核日志' });
  await f.tool(turn, 'task_steer', { task: 'A5', text: '先核日志，再跑 6k iter' });
  await f.answer(turn, { text: '进展汇报：G2 已过门。我拟了一条推进指令，回复“确认”生效。' });
  await f.app.flushOutbox();
  assert.deepEqual(f.sent.map(m => m.text.split('\n')[0]), ['进展汇报：G2 已过门。我拟了一条推进指令，回复“确认”生效。', '📝 P2 待确认 · 交给 A5 的补充'], 'reply first, only the latest card');
  // A turn cut short by a restart still sends the card it made.
  turn = await f.say('再看看');
  await f.tool(turn, 'task_steer', { task: 'A5', text: '看 eplen' });
  const app = await f.restart(); await app.tick();
  const texts = f.texts();
  assert.match(texts.at(-2), /机器人重启了/); assert.match(texts.at(-1), /^📝 P3 待确认 · 交给 A5 的补充\n\n看 eplen/);
});

test('asking for progress never changes the task: a proposed supplement is only a card, and 取消 drops it', async t => {
  const { f, calls } = handoffFixture(t, () => handed('补充已送达，runtime 已恢复执行（tasks 中显示为运行）。', { from: 'parked', steered: true, state: 'running' }));
  f.app.store.update(state => { Object.assign(state.tasks.A5, { status: 'succeeded', decision: undefined }); });
  const turn = await f.say('A5推进如何？');
  await f.tool(turn, 'task_steer', { task: 'A5', text: '立即 gm task run --task-id TASK_168' });
  await f.answer(turn, { text: 'A5 在等 30 分钟后的检查；我建议推一条启动指令，回复“确认”发送。' });
  assert.equal(calls.length, 0);
  await confirm(f, '取消');
  assert.equal(calls.length, 0, 'cancelled: nothing handed over');
  assert.equal(f.app.store.state.proposals.P1.status, 'cancelled');
  assert.ok(f.texts().includes('已取消 P1。'));
});

test('a supplement card: hand-off on 确认, an IM run only when the runtime will not resume the task', async t => {
  let owned = true;
  const { f, calls } = handoffFixture(t, () => owned ? handed('补充已送达，任务下次唤醒（11:30）时读到。', { from: 'parked', steered: true, state: 'waiting' }) : null);
  f.app.store.update(state => { Object.assign(state.tasks.A5, { status: 'succeeded', decision: undefined }); });
  let turn = await f.say('让 A5 先核日志');
  await f.tool(turn, 'task_steer', { task: 'A5', text: '先核日志' }); await f.answer(turn);
  await confirm(f);
  assert.equal(calls.length, 1); assert.equal(f.texts().at(-1), '📨 A5 补充已送达 · X1 训练\n任务下次唤醒（11:30）时读到。');
  assert.equal(Object.values(f.app.store.state.executions).filter(e => e.kind === 'auto').length, 0);
  owned = false;
  turn = await f.say('再让它看一眼');
  await f.tool(turn, 'task_steer', { task: 'A5', text: '再看一眼' }); await f.answer(turn);
  await confirm(f); await f.app.tick();
  const run = Object.values(f.app.store.state.executions).filter(e => e.kind === 'auto');
  assert.equal(run.length, 1); assert.equal(run[0].intent, 'steer'); assert.equal(run[0].prompt, '再看一眼'); assert.equal(calls.length, 2);
});

test('a confirmed delivery cut short by a restart is handed over again after it', async t => {
  let first = true;
  const { f, calls } = handoffFixture(t, () => first ? new Promise(() => {}) : handed('决定此前已送达，任务由 runtime 继续处理。', { from: 'needs-decision', steered: true, state: 'delivered' }));
  const turn = await f.say('用 prod');
  await f.tool(turn, 'task_decide', { task: 'A5', answer: '用 prod' }); await f.answer(turn);
  await confirm(f);
  assert.equal(calls.length, 1); assert.equal(f.app.store.state.proposals.P1.status, 'confirming');
  first = false;
  const app = await f.restart();
  app.adapter.handOff = async job => { calls.push(job); return handed('决定此前已送达，任务由 runtime 继续处理。', { from: 'needs-decision', steered: true, state: 'delivered' }); };
  f.advance(2000); await app.tick(); for (let i = 0; i < 6; i++) await flush();
  assert.equal(calls.length, 2); assert.equal(calls[1].id, calls[0].id, 'same request identity for the replay');
  assert.equal(app.store.state.proposals.P1.status, 'confirmed');
  assert.equal(f.texts().at(-1), '📨 A5 决定已送达 · X1 训练\n任务由 runtime 继续处理。');
});

test('a delivery card for a decision answered meanwhile reports it instead of delivering twice', async t => {
  const { f, calls } = handoffFixture(t, () => handed('决定已送达，runtime 已恢复执行（tasks 中显示为运行）。'));
  const turn = await f.say('用 prod');
  await f.tool(turn, 'task_decide', { task: 'A5', answer: '用 prod' }); await f.answer(turn);
  f.app.accept(f.msg('决定 A5 用 staging')); await f.app.tick(); for (let i = 0; i < 6; i++) await flush();
  assert.equal(calls.length, 1); assert.equal(calls[0].prompt, '用 staging');
  await confirm(f);
  assert.equal(calls.length, 1, 'the card no longer delivers');
  assert.match(f.texts().at(-1), /^(P1 已被新的提议取代|⚠️ A5 决定未送达 · X1 训练\nA5 当前没有可回复的待决策问题)/);
});

test('a decision sent as a message is handed to the runtime and answered with one line', async t => {
  const { f, calls } = handoffFixture(t, () => handed('决定已送达，runtime 已恢复执行（tasks 中显示为运行）。'));
  f.app.accept(f.msg('', { commandText: '用 0.7 m/s', text: '用 0.7 m/s', quoteContext: '【待决策 A5】X1 训练\n请求标识：auto-wake-9\n问题：下一步选哪条？' }));
  await f.app.tick(); await flush(); await flush(); await flush();
  assert.equal(calls.length, 1); assert.equal(calls[0].expectedWakeId, 'auto-wake-9'); assert.equal(calls[0].prompt, '用 0.7 m/s');
  assert.deepEqual(f.texts(), ['📨 A5 决定已送达 · X1 训练\nruntime 已恢复执行（tasks 中显示为运行）。']);
  assert.equal(Object.values(f.app.store.state.executions).filter(e => e.kind === 'auto').length, 0);
  assert.ok(f.app.store.state.tasks.A5.decision.answeredAt);
});

test('a decision message for a task the runtime no longer owns falls back to an IM run', async t => {
  const { f } = handoffFixture(t, () => null);
  f.app.accept(f.msg('决定 A5 用 prod')); await f.app.tick(); await flush(); await flush(); await f.app.tick();
  const run = Object.values(f.app.store.state.executions).filter(e => e.kind === 'auto');
  assert.equal(run.length, 1); assert.equal(run[0].expectedWakeId, 'auto-wake-9'); assert.equal(run[0].prompt, '用 prod');
  assert.ok(f.texts().some(text => /交付队列/.test(text)));
});

test('two decisions arriving together: the second waits for the first and is refused, never both handed over', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { f, calls } = handoffFixture(t, async () => { await gate; return handed('决定已送达，runtime 已恢复执行（tasks 中显示为运行）。'); });
  f.app.accept(f.msg('决定 A5 用 prod')); f.app.accept(f.msg('决定 A5 用 staging'));
  await f.app.tick(); await flush(); await flush();
  release(); for (let i = 0; i < 6; i++) await flush();
  assert.equal(calls.length, 1, 'only the first decision reached the runtime');
  assert.equal(calls[0].prompt, '用 prod');
  const texts = f.texts();
  assert.ok(texts.includes('📨 A5 决定已送达 · X1 训练\nruntime 已恢复执行（tasks 中显示为运行）。'));
  assert.ok(texts.some(text => /^⚠️ A5 决定未送达 · X1 训练\nA5 当前没有可回复的待决策问题/.test(text)), JSON.stringify(texts));
});

test('a decision interrupted by a restart is delivered once after it, without a false "expired"', async t => {
  let first = true;
  const { f, calls } = handoffFixture(t, () => first ? new Promise(() => {}) : handed('决定此前已送达，任务由 runtime 继续处理。', { from: 'needs-decision', steered: true, state: 'delivered' }));
  f.app.accept(f.msg('决定 A5 用 prod')); await f.app.tick(); await flush();
  assert.equal(calls.length, 1); assert.equal(Object.values(f.app.store.state.inbox).find(i => i.route.action === 'decision').status, 'processing');
  first = false;
  const app = await f.restart();
  app.adapter.handOff = async job => { calls.push(job); return handed('决定此前已送达，任务由 runtime 继续处理。', { from: 'needs-decision', steered: true, state: 'delivered' }); };
  await app.tick(); for (let i = 0; i < 4; i++) await flush();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].id, calls[0].id, 'same request identity, so the runtime recognises the replay');
  assert.deepEqual(f.texts(), ['📨 A5 决定已送达 · X1 训练\n任务由 runtime 继续处理。']);
  assert.ok(app.store.state.tasks.A5.decision.answeredAt);
});

test('a refused hand-off is reported, not swallowed', async t => {
  const { f } = handoffFixture(t, () => { throw new Error('待决策请求已变化或过期，请重新查询后回复'); });
  f.app.accept(f.msg('决定 A5 用 prod')); await f.app.tick(); await flush(); await flush(); await flush();
  assert.deepEqual(f.texts(), ['⚠️ A5 决定未送达 · X1 训练\n待决策请求已变化或过期，请重新查询后回复']);
  assert.equal(f.app.store.state.tasks.A5.decision.answeredAt, undefined);
});

test('reminders created by the assistant use the owner\'s time zone and are confirmed in the reply', async t => {
  const f = fixture(t);
  f.app.store.update(state => { state.notificationPreferences[f.owner] = { timeZone: 'Asia/Shanghai' }; });
  const turn = await f.say('今天下午三点提醒我开会');
  assert.match(turn.request.prompt, /\[当前时间：2026-10-28 周三 09:00（Asia\/Shanghai）\]/);
  const created = await f.tool(turn, 'reminder_create', { text: '开会', at: '2026-10-28 15:00' });
  assert.equal(created.isError, false, created.content);
  assert.equal(f.app.store.state.schedules.R1.at, Date.UTC(2026, 9, 28, 7, 0));
  assert.match((await f.tool(turn, 'reminder_list')).content, /R1/);
  assert.equal((await f.tool(turn, 'reminder_create', { text: '过去', at: '2026-10-28 08:00' })).isError, true);
  await f.answer(turn, { text: '好的，下午三点提醒你。' });
  assert.ok(f.texts().some(text => text.startsWith('好的，下午三点提醒你。') && /已创建 R1/.test(text)));
});

test('an interrupted resident turn is reported, never replayed; an unavailable assistant falls back to one-shot runs', async t => {
  const f = fixture(t);
  await f.say('一个很长的问题');
  await f.restart(); await f.app.tick();
  const [interrupted] = Object.values(f.app.store.state.executions);
  assert.equal(interrupted.status, 'failed'); assert.equal(interrupted.result.subtype, 'interrupted');
  assert.ok(f.texts().some(text => /重启了，请再发一次/.test(text)));
  assert.equal(f.host.turns.length, 0);
  f.host.next = { ok: false, subtype: 'serve_unavailable', error: { message: 'down' } };
  f.app.accept(f.msg('还在吗')); await f.app.tick(); await flush(); await flush();
  const queued = Object.values(f.app.store.state.executions).at(-1);
  assert.equal(queued.status, 'queued'); assert.equal(queued.forceCli, true);
  await f.app.tick();
  assert.equal(f.launches.length, 1, 'the same turn now runs as a one-shot CLI');
});

test('human_open hands the form to the work-order service', async t => {
  const f = fixture(t), opened = [];
  f.app.setHumanTasks({ observe() {}, isFilling: () => false, async handleInMode(msg, body) { opened.push(body); } });
  const turn = await f.say('我要填 H1');
  assert.equal((await f.tool(turn, 'human_open', { ticket: 'H1' })).isError, false);
  assert.equal((await f.tool(turn, 'human_open', { ticket: '; rm' })).isError, true);
  assert.deepEqual(opened, ['H1 填写']);
  await f.answer(turn);
  assert.ok(ASSISTANT_TOOL_SPECS.every(spec => /^[a-z][a-z0-9_]{1,63}$/.test(spec.name) && spec.inputSchema.type === 'object'));
});

// ── TalkHost against a scripted serve process ───────────────────────────────

const FAKE_SERVE = `
const readline = require('node:readline');
if (process.argv.includes('--help')) { console.log('Usage: meta-agent serve [options]'); process.exit(0); }
const out = m => process.stdout.write(JSON.stringify(m) + '\\n');
out({ type: 'ready', protocol: 1, version: '0.14.0', pid: process.pid });
let cost = 0;
const waiting = new Map();
readline.createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  if (m.type === 'close_session') { cost = 0; out({ type: 'session_closed', sessionId: m.sessionId, id: m.id }); }
  if (m.type === 'ping') out({ type: 'pong', id: m.id });
  if (m.type === 'shutdown') { out({ type: 'bye' }); process.exit(0); }
  if (m.type === 'tool_result') { const id = waiting.get(m.callId); out({ type: 'turn_end', id, ok: true, subtype: 'success', sessionId: 's', text: 'tool said ' + m.content }); }
  if (m.type === 'turn') {
    out({ type: 'accepted', id: m.id, position: 0 });
    if (m.prompt === 'crash') process.exit(3);
    if (m.prompt === 'tool') { waiting.set('c1', m.id); out({ type: 'tool_call', id: m.id, callId: 'c1', name: 'workspace_list', input: { path: '~' } }); return; }
    out({ type: 'turn_end', id: m.id, ok: true, subtype: 'success', sessionId: 's', costUsd: ++cost, text: 'echo ' + m.prompt });
  }
});`;

function serveScript(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'im-serve-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'serve.cjs'); fs.writeFileSync(file, FAKE_SERVE);
  return (bin, argv, opts) => spawn(process.execPath, [file, ...argv], opts);
}

test('TalkHost runs turns, answers tool calls, and restarts a crashed process', async t => {
  const spawnImpl = serveScript(t), tools = [];
  assert.equal(await probeServe('meta-agent', { spawnImpl }), true);
  const host = new TalkHost({ bin: 'meta-agent', spawnImpl, log: { info() {}, warn() {}, error() {} }, pingIntervalMs: 60000,
    onToolCall: async (name, input, meta) => { tools.push({ name, input, turnId: meta.turnId }); return { content: 'ok-folders', isError: false }; } });
  t.after(() => host.close());
  await host.start();
  const echo = await host.turn({ id: 't1', workspace: '/tmp', prompt: 'hi' });
  assert.equal(echo.ok, true); assert.equal(echo.text, 'echo hi'); assert.ok(echo.timing.totalMs >= 0);
  const metered = await host.turn({ id: 'metered', sessionId: 's', workspace: '/tmp', prompt: 'again' }, { freshCostCounter: true });
  assert.equal(metered.costUsd, 1);
  const tool = await host.turn({ id: 't2', workspace: '/tmp', prompt: 'tool' });
  assert.equal(tool.text, 'tool said ok-folders'); assert.deepEqual(tools, [{ name: 'workspace_list', input: { path: '~' }, turnId: 't2' }]);
  const crashed = await host.turn({ id: 't3', workspace: '/tmp', prompt: 'crash' });
  assert.equal(crashed.ok, false); assert.equal(crashed.subtype, 'serve_crashed');
  const after = await host.turn({ id: 't4', workspace: '/tmp', prompt: 'again' });
  assert.equal(after.text, 'echo again', 'the next turn restarts the process');
  assert.equal(host.available, true);
});

test('TalkHost disables itself after repeated crashes; probe rejects older runtimes', async t => {
  const spawnImpl = serveScript(t);
  const host = new TalkHost({ bin: 'meta-agent', spawnImpl, maxRestarts: 1, log: { info() {}, warn() {}, error() {} }, pingIntervalMs: 60000, onToolCall: async () => ({ content: '' }) });
  t.after(() => host.close());
  await host.turn({ id: 'a', workspace: '/tmp', prompt: 'crash' });
  await host.turn({ id: 'b', workspace: '/tmp', prompt: 'crash' });
  assert.equal(host.available, false);
  const refused = await host.turn({ id: 'c', workspace: '/tmp', prompt: 'hi' });
  assert.equal(refused.subtype, 'serve_unavailable');
  const old = (bin, argv, opts) => spawn(process.execPath, ['-e', 'console.log("meta-agent v0.13.6 usage: meta-agent [prompt]")'], opts);
  assert.equal(await probeServe('meta-agent', { spawnImpl: old }), false);
});

// ── Folders and time zones ──────────────────────────────────────────────────

test('workspace roots reject the home folder, root and missing paths; search ranks by meaning-bearing text', async t => {
  const dirs = folders(t);
  const parsed = parseRoots(`${dirs.roots},~,/,${path.join(dirs.base, 'missing')}`);
  assert.deepEqual(parsed.roots, [dirs.roots]); assert.equal(parsed.problems.length, 3);
  assert.throws(() => resolveInRoots([dirs.roots], dirs.roots), /不在允许的范围/, 'a root itself is not a task folder');
  assert.equal(resolveInRoots([dirs.roots], dirs.roots, { allowRoot: true }).real, dirs.roots);
  assert.throws(() => planCreate([dirs.roots], dirs.roots, 'notes'), /已存在/);
  assert.throws(() => planCreate([dirs.roots], dirs.roots, '.hidden'), /文件夹名/);
  assert.equal(planCreate([dirs.roots], dirs.roots, '新项目'), path.join(dirs.roots, '新项目'));
  const catalog = new WorkspaceCatalog([dirs.roots]);
  assert.equal(catalog.search('那个微信机器人')[0].name, 'wechat-bot');
  assert.equal(catalog.search('周报')[0].name, 'notes');
  assert.ok(catalog.search('').length >= 2);
  assert.ok(searchTokens('微信机器人').includes('机器'));
  assert.equal(gitInfo(path.join(dirs.roots, 'wechat-bot')).remote, 'https://example.com/me/wechat-bot.git');
});

test('wall-clock reminder times are read in the owner\'s time zone', () => {
  const now = Date.UTC(2026, 9, 28, 1, 0); // 09:00 in Shanghai
  assert.equal(parseAt('2026-10-28 15:00', now, { timeZone: 'Asia/Shanghai' }), Date.UTC(2026, 9, 28, 7, 0));
  assert.equal(parseAt('08:30', now, { timeZone: 'Asia/Shanghai' }), Date.UTC(2026, 9, 29, 0, 30), 'a time already past today means tomorrow');
  assert.equal(parseAt('2026-11-02 09:00', now, { timeZone: 'America/New_York' }), Date.UTC(2026, 10, 2, 14, 0));
  assert.throws(() => parseAt('2026-02-30 09:00', now, { timeZone: 'Asia/Shanghai' }), /无效时间/);
  assert.equal(planSchedule({ text: '开会', at: '2026-10-28 15:00' }, now, { timeZone: 'Asia/Shanghai' }).at, Date.UTC(2026, 9, 28, 7, 0));
});

const fakeHuman = () => ({ openTickets: () => [], isFilling: () => false, observe() {}, rememberOrigin() {} });

test('the assistant judges auto or sapiens; the card shows the mode and the user agrees or switches it', async t => {
  const dirs = folders(t), f = fixture(t, { roots: [dirs.roots] });
  f.app.setHumanTasks(fakeHuman());
  const workspace = path.join(dirs.roots, 'wechat-bot');
  let turn = await f.say('帮我调一下机器人步态，要拍视频看效果');
  const out = await f.tool(turn, 'task_propose', { goal: '调步态', workspace, sapiens: true });
  assert.equal(out.isError, false); assert.match(out.content, /P1（模式 sapiens）/);
  await f.answer(turn);
  const card = f.texts().find(text => text.startsWith('📝 P1 待确认 · 启动新任务'));
  assert.match(card, /\n模式：sapiens（人工协作：需要你亲手做的事，任务执行中会发 H 工单给你）\n/);
  assert.match(card, /回复“确认”开始，“改用 auto”换模式开始，“取消”放弃/);
  f.app.accept(f.msg('确认')); await f.app.tick();
  assert.equal(f.app.store.state.tasks.A1.mode, 'sapiens');
  const job = JSON.parse(fs.readFileSync(path.join(f.launches[0], 'request.json')));
  assert.equal(job.mode, 'sapiens'); assert.equal(job.prompt, '调步态', 'the brief is the confirmed goal; tickets are up to the task');
  assert.ok(f.texts().some(text => /▶️ A1 已开始[\s\S]*模式：sapiens（人工协作）/.test(text)));

  const g = fixture(t, { roots: [dirs.roots] });
  g.app.setHumanTasks(fakeHuman());
  turn = await g.say('整理一下项目文档');
  assert.match((await g.tool(turn, 'task_propose', { goal: '整理文档', workspace })).content, /P1（模式 auto）/);
  await g.answer(turn);
  assert.match(g.texts().find(text => text.startsWith('📝 P1')), /\n模式：auto（自主执行）\n[\s\S]*“改用 sapiens”换模式开始/);
  g.app.accept(g.msg('改用 sapiens')); await g.app.tick();
  assert.equal(g.app.store.state.tasks.A1.mode, 'sapiens', 'switching the mode also confirms');
  assert.equal(g.app.store.state.proposals.P1.confirmedMode, 'sapiens');
});

test('with human tickets off, proposals are auto and sapiens cannot be chosen', async t => {
  const dirs = folders(t), f = fixture(t, { roots: [dirs.roots] });
  const turn = await f.say('帮我调一下机器人步态');
  assert.match((await f.tool(turn, 'task_propose', { goal: '调步态', workspace: path.join(dirs.roots, 'wechat-bot'), sapiens: true })).content, /模式 auto：人工工单未开启/);
  await f.answer(turn);
  const card = f.texts().find(text => text.startsWith('📝 P1'));
  assert.match(card, /模式：auto（自主执行）/); assert.doesNotMatch(card, /改用/);
  f.app.accept(f.msg('改用 sapiens')); await f.app.tick();
  assert.equal(Object.keys(f.app.store.state.tasks).length, 0);
  assert.match(f.texts().at(-1), /人工工单未开启.*回复“确认”按 auto 开始/);
  f.app.accept(f.msg('确认')); await f.app.tick();
  assert.equal(f.app.store.state.tasks.A1.mode, 'auto');
});


test('metered chat charges warm deltas and reopens restored counters before reuse', async t => {
  const f = fixture(t, { cfg: { dailyBudgetUsd: 30 } });
  const turns = [[false, 0.1, false], [false, 0.3, false], [true, 0.4, false], [true, 0.5, true]];
  for (const [resumed, costUsd, fresh] of turns) {
    const turn = await f.say('继续聊');
    assert.equal(turn.options.freshCostCounter, fresh);
    await f.answer(turn, { resumed, costUsd });
  }
  assert.ok(Math.abs(f.app.store.state.dailySpend.used - 1.2) < 1e-8);
});

test('TalkHost survives wall-clock sleep jumps without killing a healthy child, and auto-restarts / recovers after cooldown', async t => {
  let time = 1_700_000_000_000;
  const alerts = [];
  const spawnImpl = serveScript(t);
  const host = new TalkHost({ bin: 'meta-agent', spawnImpl, log: { info() {}, warn() {}, error() {} },
    pingIntervalMs: 60000, pingTimeoutMs: 60, maxRestarts: 1, recoveryCooldownMs: 60000, restartBaseDelayMs: 20,
    now: () => time, alerts: { send(text, opts) { alerts.push({ text, opts }); return true; }, reset() {} },
    onToolCall: async () => ({ content: '' }) });
  t.after(() => host.close());
  const ready = await host.start();
  const pidBeforeSleep = ready.pid;
  // Simulate 2-hour machine sleep while idle, then healthCheck runs on wake.
  time += 2 * 60 * 60 * 1000;
  host.healthCheck();
  await new Promise(r => setTimeout(r, 80));
  assert.equal(host.child?.pid, pidBeforeSleep, 'healthy child must not be killed after wall-clock sleep jump');

  // Crash once: proactive background restart brings a new child up before any new turn.
  const crashed = await host.turn({ id: 'crash-1', workspace: '/tmp', prompt: 'crash' });
  assert.equal(crashed.subtype, 'serve_crashed');
  for (let i = 0; i < 40 && !host.ready; i++) await new Promise(r => setTimeout(r, 25));
  assert.equal(host.ready, true, 'proactive restart warmed a fresh serve process');
  assert.notEqual(host.info.pid, pidBeforeSleep);

  // Crash again to trip circuit breaker (maxRestarts: 1), then recover after cooldown.
  await host.turn({ id: 'crash-2', workspace: '/tmp', prompt: 'crash' });
  assert.equal(host.available, false);
  assert.ok(alerts.some(a => /临时降级/.test(a.text)));
  time += 61000;
  assert.equal(host.available, true, 'cooldown restores availability');
  const recovered = await host.turn({ id: 'ok-after', workspace: '/tmp', prompt: 'back' });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.text, 'echo back');
  assert.ok(alerts.some(a => /自动恢复/.test(a.text)));
});

test('TalkHost kills an unresponsive child on ping timeout and bounds close() when shutdown is ignored', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'im-serve-hang-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'hang.cjs');
  fs.writeFileSync(file, `
    process.on('SIGTERM', () => {});
    process.stdout.write(JSON.stringify({ type: 'ready', protocol: 1, version: '0.14.0', pid: process.pid }) + '\\n');
    setInterval(() => {}, 10000);
  `);
  const spawnImpl = (bin, argv, opts) => spawn(process.execPath, [file, ...argv], opts);
  const host = new TalkHost({ bin: 'meta-agent', spawnImpl, log: { info() {}, warn() {}, error() {} },
    pingIntervalMs: 60000, pingTimeoutMs: 60, maxRestarts: 5, restartBaseDelayMs: 60000, onToolCall: async () => ({ content: '' }) });
  t.after(() => host.close({ graceMs: 30, killGraceMs: 30 }));
  await host.start();
  const child = host.child;
  // Unresponsive child ignores ping -> SIGKILLed after pingTimeoutMs.
  host.healthCheck();
  await new Promise(resolve => child.once('exit', resolve));
  assert.equal(child.signalCode, 'SIGKILL');
  // Fresh hung child that ignores shutdown + SIGTERM must still be killed within bounded close().
  await host.ensure();
  const hung = host.child;
  const started = Date.now();
  await host.close({ graceMs: 40, killGraceMs: 40 });
  assert.ok(Date.now() - started < 1500);
  assert.ok(hung.exitCode !== null || hung.signalCode !== null);
});

test('proposal card omits stray 0 when alternatives are empty and breaks long goals cleanly without slicing URLs', async t => {
  const dirs = folders(t), f = fixture(t, { roots: [dirs.roots] });
  const workspace = path.join(dirs.roots, 'wechat-bot');
  const url = 'https://github.com/Lee-Weather/UMR/tree/main/umr_data';
  const longGoal = `${'这是一段很长的任务背景描述，用于验证确认卡片在超过六百字时的换行截断行为。\n'.repeat(16)}资源地址：${url}\n后续步骤：继续完成训练与验收。`;
  const turn = await f.say('帮我做个长任务');
  await f.tool(turn, 'task_propose', { goal: longGoal, workspace, reason: '已有资产' });
  await f.answer(turn);
  const card = f.texts().find(text => text.startsWith('📝 P1 待确认 · 启动新任务'));
  assert.doesNotMatch(card, /\n0\n/, 'empty alternatives must not render a stray 0 line');
  assert.doesNotMatch(card, /Lee-Weat(?!her)/, 'must not slice mid-URL');
  assert.match(card, /完整目标共 \d+ 字，其余已省略/);
  f.app.accept(f.msg('确认')); await f.app.tick();
  assert.equal(f.app.store.state.tasks.A1.goal, longGoal, 'confirmed task still receives the full goal');
});
