import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PersonalAgent } from '../src/personal-agent.mjs';
import { identityOf } from '../src/durable-store.mjs';
import { followupOp, isAbnormalEnd, reasonText, resumePrompt, tail, progressOf } from '../src/followups.mjs';
import { NOTICE_HEAD } from '../src/wechat-format.mjs';
import { assistantSystemPrompt, ASSISTANT_SYSTEM_PROMPT } from '../src/runtime-adapter.mjs';
import { loadConfig } from '../weixin-meta-agent.mjs';

const flush = () => new Promise(resolve => setImmediate(resolve));
const DAY = 24 * 60 * 60 * 1000;

class FakeHost {
  constructor() { this.available = true; this.turns = []; }
  turn(request) { return new Promise(resolve => this.turns.push({ request, resolve })); }
}

function fixture(t, { followups = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'im-followups-'));
  let seq = 0, time = Date.UTC(2026, 10, 7, 2, 0);
  const bot = { async sendText(msg) { return { messageId: msg.clientId }; }, async sendFileAttachment() { return {}; } };
  const options = { root, bot, launcher: () => {}, now: () => time, log: { warn() {}, info() {}, error() {} },
    adapter: { settings: () => ({ bin: 'fake', profile: '/fake/config.json' }), env: {} },
    cfg: { allowFrom: ['u'], groupTrigger: 'off', decisionPollMs: 0, slowNoticeMs: 0, typing: false, followups } };
  let app = new PersonalAgent(options), host = new FakeHost(); app.setTalkHost(host);
  const msg = (text, extra = {}) => ({ accountId: 'b', fromUserId: 'u', messageId: String(++seq), contextToken: 'token', commandText: text, text, ...extra });
  t.after(async () => { await app.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const f = {
    get app() { return app; }, get host() { return host; }, advance(ms) { time += ms; },
    async restart() { await app.close(); app = new PersonalAgent(options); host = new FakeHost(); app.setTalkHost(host); return app; },
    /** Accept a message and run one pass; returns the new assistant turn, if one started. */
    async say(text, extra) { const before = host.turns.length; app.accept(msg(text, extra)); await app.tick(); await flush(); return host.turns.length > before ? host.turns.at(-1) : null; },
    async end(turn, result) { turn.resolve({ sessionId: 'chat-session', costUsd: 0, ...result }); await flush(); await flush(); },
    texts() { return Object.values(app.store.state.outbox).filter(o => o.kind !== 'file').sort((a, b) => a.createdAt - b.createdAt).map(o => o.text); },
    files() { return Object.values(app.store.state.outbox).filter(o => o.kind === 'file').map(o => o.fileName); },
    todos() { return Object.values(app.store.state.followups || {}); },
    owner: identityOf({ accountId: 'b', fromUserId: 'u' }),
  };
  return f;
}
const TIMEOUT = { ok: false, subtype: 'timeout', text: '平台任务跑完了。下载 0.5 档视频（1.2MB）。补 0.45 档：' };

test('reply words: bare and numbered forms, nothing else', () => {
  assert.deepEqual(followupOp('继续'), { op: 'continue' });
  assert.deepEqual(followupOp('继续 f3'), { op: 'continue', id: 'F3' });
  assert.deepEqual(followupOp('接着做。'), { op: 'continue' });
  assert.deepEqual(followupOp('不用了'), { op: 'drop' });
  assert.deepEqual(followupOp('关闭 F2'), { op: 'drop', id: 'F2' });
  assert.deepEqual(followupOp('删 F2'), { op: 'drop', id: 'F2' });
  assert.deepEqual(followupOp('完成 F2'), { op: 'done', id: 'F2' });
  assert.equal(followupOp('继续 T2'), null, 'T numbers are todos');
  assert.equal(followupOp('关闭'), null, 'a bare 关闭 is too vague');
  for (const text of ['继续渲染视频', '好的', '确认', '1', '继续吗？']) assert.equal(followupOp(text), null, text);
});

test('only cut-off turns count as unfinished; canned texts are not progress', () => {
  for (const subtype of ['timeout', 'interrupted', 'error_max_turns', 'no_result']) assert.equal(isAbnormalEnd({ ok: false, subtype }), true, subtype);
  for (const result of [{ ok: true, subtype: 'success' }, { ok: false, subtype: 'cancelled' }, { ok: false, subtype: 'success' }, null]) assert.equal(isAbnormalEnd(result), false);
  assert.equal(progressOf({ subtype: 'interrupted', text: '上一条消息处理到一半时机器人重启了' }), '');
  assert.equal(reasonText('timeout', { timeoutMs: 15 * 60 * 1000 }), '超过 15 分钟的单轮时限，已终止');
  assert.equal(tail('abcdef', 3), '…def');
});

test('resume prompt carries the request, the last progress and what was sent', () => {
  const prompt = resumePrompt({ id: 'F4', request: '渲染 sim2sim 视频发我', lastText: '已下载 0.5 档', sent: ['v0p5.mp4'],
    interruptions: [{ at: 2, startedAt: 1, reason: '超过 15 分钟的单轮时限，已终止' }] }, 3);
  assert.match(prompt, /^\[续做 F4/);
  assert.match(prompt, /渲染 sim2sim 视频发我/); assert.match(prompt, /已下载 0\.5 档/);
  assert.match(prompt, /已经发给用户的文件：v0p5\.mp4/); assert.match(prompt, /不要重复创建付费或耗时的外部任务/);
});

test('switched off, a cut-off turn is answered exactly as before and 继续 / 看板 go to the assistant', async t => {
  const f = fixture(t, { followups: false });
  const turn = await f.say('渲染视频发我');
  fs.writeFileSync(path.join(turn.request.workspace, 'v.mp4'), 'video');
  await f.end(turn, TIMEOUT);
  assert.equal(f.todos().length, 0);
  assert.equal(f.files().length, 0, 'no salvage when off');
  assert.match(f.texts().at(-1), /补 0\.45 档：\n状态：timeout/);
  assert.ok(await f.say('继续'), '继续 is an ordinary chat message');
  assert.equal(f.app.tools.specs.some(s => s.name === 'followup_close'), false);
  assert.equal(loadConfig({}).followups, false); assert.equal(loadConfig({ IM_FOLLOWUP_ENABLED: 'true' }).followups, true);
  assert.equal(assistantSystemPrompt({}), ASSISTANT_SYSTEM_PROMPT);
});

test('a timed-out turn becomes F1: new media is sent, one notice replaces the narration, 继续 resumes with context', async t => {
  const f = fixture(t);
  const turn = await f.say('渲染 sim2sim 的视频，发我看看');
  fs.mkdirSync(path.join(turn.request.workspace, 'renders'));
  fs.writeFileSync(path.join(turn.request.workspace, 'renders', 'videov0p5.mp4'), 'video');
  fs.writeFileSync(path.join(turn.request.workspace, 'notes.txt'), 'not media');
  await f.end(turn, TIMEOUT);

  const [item] = f.todos();
  assert.equal(item.id, 'F1'); assert.equal(item.status, 'interrupted'); assert.equal(item.assignee, 'assistant');
  assert.equal(item.request, '渲染 sim2sim 的视频，发我看看');
  assert.deepEqual(f.files(), ['videov0p5.mp4'], 'only the new video is salvaged');
  const notice = f.texts().at(-1);
  assert.match(notice, /^⚠️ F1 没做完 · 渲染 sim2sim 的视频/);
  assert.match(notice, /原因：超过 15 分钟的单轮时限，已终止/);
  assert.match(notice, /最后进展：.*补 0\.45 档/); assert.match(notice, /已发出：videov0p5\.mp4/);
  assert.match(notice, /回复“继续”接着做/); assert.doesNotMatch(notice, /状态：timeout/);
  assert.equal(NOTICE_HEAD.exec(notice)[1], 'F1', 'quotes of the notice route back to F1');

  const resume = await f.say('继续');
  assert.ok(resume, '继续 starts a resume turn');
  assert.match(resume.request.prompt, /\[续做 F1/);
  assert.match(resume.request.prompt, /原请求：\n渲染 sim2sim 的视频，发我看看/);
  assert.match(resume.request.prompt, /已经发给用户的文件：videov0p5\.mp4/);
  assert.doesNotMatch(resume.request.prompt, /\[没做完的事/, 'the item being resumed is not listed again');
  assert.equal(await f.say('继续'), null, 'a second 继续 while resuming does not start another turn');
  assert.match(f.texts().at(-1), /F1 正在继续/);
  await f.end(resume, { ok: true, subtype: 'success', text: '两段视频都发你了' });
  assert.equal(f.todos()[0].status, 'done');
  await f.say('继续 F1');
  assert.match(f.texts().at(-1), /F1 已经做完了/);
});

test('a resume that is cut off again updates the same item; 不用了 closes it', async t => {
  const f = fixture(t);
  await f.end(await f.say('查一下平台任务'), TIMEOUT);
  const resume = await f.say('继续');
  await f.end(resume, { ok: false, subtype: 'error_max_turns', text: '还在等 TASK_100' });
  const items = f.todos();
  assert.equal(items.length, 1); assert.equal(items[0].interruptions.length, 2);
  assert.equal(items[0].request, '查一下平台任务', 'the original request, not "继续"');
  assert.match(f.texts().at(-1), /^⚠️ F1 没做完[\s\S]*达到单轮最大步数（第 2 次中断）[\s\S]*还在等 TASK_100/);
  assert.equal(await f.say('不用了'), null);
  assert.equal(f.todos()[0].status, 'dropped');
  assert.match(f.texts().at(-1), /已关闭 F1/);
});

test('a bare 继续 only means the item when its notice is the latest message; quotes and numbers always work', async t => {
  const f = fixture(t);
  await f.end(await f.say('整理会议纪要'), TIMEOUT);
  const chat = await f.say('今天天气怎么样');
  assert.match(chat.request.prompt, /\[没做完的事，IM 记录，供参考\]\n- F1（.*）：整理会议纪要/);
  f.advance(1000);
  await f.end(chat, { ok: true, subtype: 'success', text: '晴' });
  const plain = await f.say('继续');
  assert.ok(plain); assert.doesNotMatch(plain.request.prompt, /\[续做/, 'another message came after the notice');
  await f.end(plain, { ok: true, subtype: 'success', text: '继续说天气' });
  const quoted = await f.say('继续', { quoteContext: '[引用: ⚠️ F1 没做完 · 整理会议纪要]' });
  assert.match(quoted.request.prompt, /\[续做 F1/);
  await f.end(quoted, { ok: true, subtype: 'success', text: '好了' });
  assert.equal(f.todos()[0].status, 'done');
});

test('a turn cut by a restart is registered, and the item survives the next restart', async t => {
  const f = fixture(t);
  await f.say('写一份周报');
  let app = await f.restart(); await app.tick(); await flush();
  assert.equal(f.todos()[0].interruptions[0].subtype, 'interrupted');
  assert.match(f.texts().at(-1), /⚠️ F1 没做完[\s\S]*原因：机器人重启，这一轮被中断/);
  assert.doesNotMatch(f.texts().at(-1), /最后进展/, 'the canned restart text is not progress');
  app = await f.restart();
  const resume = await f.say('继续');
  assert.match(resume.request.prompt, /原请求：\n写一份周报/);
});

test('cancelled and successful turns are not registered', async t => {
  const f = fixture(t);
  await f.end(await f.say('a'), { ok: false, subtype: 'cancelled', text: '已取消' });
  await f.end(await f.say('b'), { ok: true, subtype: 'success', text: 'done' });
  assert.equal(f.todos().length, 0);
});

test('/看板 lists open items from IM records without calling the assistant', async t => {
  const f = fixture(t);
  assert.equal(await f.say('/看板'), null);
  assert.match(f.texts().at(-1), /^📋 看板 · .*\n目前没有没做完的事/);
  await f.end(await f.say('渲染视频'), TIMEOUT);
  assert.equal(await f.say('看板'), null);
  const board = f.texts().at(-1);
  assert.match(board, /没做完的事\n• F1（.*超过 15 分钟的单轮时限，已终止）：渲染视频\n {2}回复“继续 F1”接着做，“关闭 F1”不再做/);
  assert.ok(await f.say('看板一下最近的进度'), 'only the exact word is a command');
});

test('items expire after three days, are deleted a day later, and at most ten stay open', async t => {
  const f = fixture(t);
  for (let i = 0; i < 11; i++) { await f.end(await f.say(`任务 ${i}`), TIMEOUT); f.advance(1000); }
  const open = f.todos().filter(x => x.status === 'interrupted');
  assert.equal(open.length, 10);
  assert.equal(f.app.store.state.followups.F1.closeReason, 'evicted');
  f.advance(3 * DAY + 1000); await f.app.tick();
  assert.ok(f.todos().every(x => x.status !== 'interrupted'));
  f.advance(DAY + 1000); await f.app.tick();
  assert.equal(f.todos().length, 0);
});

test('followup_close closes an item from a later turn; it is offered only when the feature is on', async t => {
  const f = fixture(t);
  assert.ok(f.app.tools.specs.some(s => s.name === 'followup_close'));
  await f.end(await f.say('翻译这份合同'), TIMEOUT);
  const turn = await f.say('合同我自己翻好了');
  const out = await f.app.tools.call('followup_close', { id: 'f1', reason: 'dropped' }, { turnId: turn.request.id });
  assert.equal(out.isError, false, JSON.stringify(out)); assert.match(out.content, /已关闭 F1/);
  assert.equal(f.todos()[0].status, 'dropped');
  const bad = await f.app.tools.call('followup_close', { id: 'F9', reason: 'done' }, { turnId: turn.request.id });
  assert.equal(bad.isError, true);
});

test('the prompt rules come with the feature', () => {
  const prompt = assistantSystemPrompt({ followups: true });
  assert.match(prompt, /不要在本轮反复轮询/); assert.match(prompt, /outbox\//); assert.match(prompt, /followup_close/);
  assert.ok(prompt.indexOf('followup_close') < prompt.indexOf('回复格式'));
});

test('reminders a cut-off one-shot turn asked for are still created and listed in the notice', async t => {
  const f = fixture(t);
  const turn = await f.say('明早提醒我看视频，再渲染一下');
  // One-shot runs (no resident assistant) report reminder requests in their receipt.
  f.app.settle(f.app.store.state.executions[turn.request.id], { ...TIMEOUT, scheduleOps: [{ type: 'create', text: '看视频', at: Date.UTC(2026, 10, 8, 0, 0), timeZone: 'Asia/Shanghai' }] });
  assert.equal(Object.values(f.app.store.state.schedules).length, 1);
  assert.match(f.texts().at(-1), /⚠️ F1 没做完[\s\S]*\n\n⏰ 已创建/);
});

