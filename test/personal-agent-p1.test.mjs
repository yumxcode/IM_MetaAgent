import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PersonalAgent, parseDecisionMessage } from '../src/personal-agent.mjs';
import { atomicWrite, identityOf, DurableStore } from '../src/durable-store.mjs';

const DAY = 24 * 60 * 60 * 1000;

function fixture(t, extra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'im-p1-'));
  const sent = [], files = [], launches = [], alerts = [], calls = [];
  let seq = 0, time = Date.UTC(2026, 9, 28, 1, 0);
  const bot = {
    async sendText(msg) { sent.push(msg); return { messageId: msg.clientId }; },
    async sendFileAttachment(msg) { files.push({ kind: 'file', ...msg }); return {}; },
    async sendImageFile(msg) { files.push({ kind: 'image', ...msg }); return {}; },
  };
  const runtime = { list: [], inspect: {} };
  const options = { root, cfg: { allowFrom: ['u'], groupTrigger: 'off', maxConcurrent: 2, decisionPollMs: 60000, ...extra.cfg },
    adapter: { settings: () => ({ bin: 'fake', profile: '/fake/config.json' }), env: {} },
    bot, launcher: dir => { launches.push(dir); }, now: () => time, log: { warn() {}, info() {}, error() {} },
    alerts: { send(text, opts) { alerts.push({ text, opts }); return true; } },
    runtimeCall: async (capability, input) => { calls.push({ capability, input });
      if (capability === 'task.list') return { tasks: runtime.list, nextCursor: null };
      return runtime.inspect; },
    ...extra, cfg: undefined };
  options.cfg = { allowFrom: ['u'], groupTrigger: 'off', maxConcurrent: 2, decisionPollMs: 60000, ...extra.cfg };
  let app = new PersonalAgent(options);
  const msg = (commandText, overrides = {}) => ({ accountId: 'b', fromUserId: 'u', messageId: String(++seq), contextToken: 'token', commandText, text: commandText, ...overrides });
  t.after(async () => { await app.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, sent, files, launches, alerts, calls, runtime, msg, options,
    get app() { return app; }, advance(ms) { time += ms; }, get time() { return time; },
    async restart(cfg) { await app.close(); app = new PersonalAgent({ ...options, cfg: { ...options.cfg, ...cfg } }); return app; },
    request(index) { return JSON.parse(fs.readFileSync(path.join(launches[index], 'request.json'))); },
    finish(index, result = {}) { const request = this.request(index);
      atomicWrite(path.join(launches[index], 'result.json'), { ok: true, text: '完成结果', sessionId: `session-${index}`, requestId: request.id, ...result }); } };
}
const outboxTexts = app => Object.values(app.store.state.outbox).filter(o => o.kind !== 'file').map(o => o.text);

test('without WEIXIN_ALLOW_FROM the first private sender becomes the only owner', async t => {
  const f = fixture(t, { cfg: { allowFrom: [] } });
  f.app.accept(f.msg('/talk', { groupId: 'g1', fromUserId: 'group-member' }));
  assert.equal(f.app.store.state.owner, undefined);
  f.app.accept(f.msg('/talk'));
  assert.equal(f.app.store.state.owner.userId, 'u');
  assert.ok(outboxTexts(f.app).some(text => /唯一主人/.test(text)));
  const before = Object.keys(f.app.store.state.inbox).length;
  f.app.accept(f.msg('/auto', { fromUserId: 'stranger' })); f.app.accept(f.msg('rm -rf', { fromUserId: 'stranger' }));
  assert.equal(Object.keys(f.app.store.state.inbox).length, before);
  assert.ok(!Object.values(f.app.store.state.outbox).some(o => o.to === 'stranger'));
  assert.equal(f.alerts.filter(a => /stranger/.test(a.text)).length, 1);
  await f.restart();
  f.app.accept(f.msg('/auto', { fromUserId: 'stranger' }));
  assert.equal(f.app.store.state.owner.userId, 'u');
});

test('owner upgrade: one historic contact is adopted, several fail closed, * stays open', async t => {
  const f = fixture(t, { cfg: { allowFrom: [] } });
  await f.app.close();
  const seed = contacts => { const store = new DurableStore(f.root); store.update(state => { state.contacts = contacts; delete state.ownerMigrationDone; delete state.owner; delete state.ownerAmbiguous; }); store.close(); };
  seed({ [identityOf({ accountId: 'b', fromUserId: 'old' })]: { accountId: 'b', userId: 'old', token: 't' } });
  await f.restart({ allowFrom: [] });
  assert.equal(f.app.store.state.owner.via, 'migrated'); assert.equal(f.app.store.state.owner.userId, 'old');
  await f.app.close();
  seed({ [identityOf({ accountId: 'b', fromUserId: 'a' })]: { userId: 'a' }, [identityOf({ accountId: 'b', fromUserId: 'c' })]: { userId: 'c' } });
  await f.restart({ allowFrom: [] });
  assert.equal(f.app.store.state.owner, undefined); assert.equal(f.app.store.state.ownerAmbiguous, true);
  f.app.accept(f.msg('/talk', { fromUserId: 'a' }));
  assert.equal(Object.keys(f.app.store.state.inbox).length, 0);
  assert.ok(f.alerts.some(a => /多个历史私聊联系人/.test(a.text)));
  f.app.bindOwner('a', 'cli'); f.app.accept(f.msg('/talk', { fromUserId: 'a' }));
  assert.equal(Object.keys(f.app.store.state.inbox).length, 1);
  await f.restart({ allowFrom: ['*'] });
  f.app.accept(f.msg('/talk', { fromUserId: 'anyone' }));
  assert.equal(Object.keys(f.app.store.state.inbox).length, 2);
});

async function parkedTask(f) {
  f.app.accept(f.msg('/auto 部署新版本')); await f.app.tick();
  f.finish(0, { text: '[verify] 待决策' }); await f.app.tick();
  f.runtime.list = [{ target: { workspace: f.app.store.state.tasks.A1.workspace, sessionId: 'session-0' }, status: 'needs-decision', wakeId: 'w1' }];
  f.runtime.inspect = { task: { wake: { reason: '[待决策] 用哪个环境？', checkpoint: { needsHuman: { question: '部署到 staging 还是 prod？' } } } } };
}

test('needs-decision tasks are announced once and a quoted reply steers the task', async t => {
  const f = fixture(t);
  await parkedTask(f);
  await f.app.checkDecisions(); await f.app.checkDecisions();
  const notices = outboxTexts(f.app).filter(text => text.startsWith('❓ A1 待决策'));
  assert.equal(notices.length, 1); assert.match(notices[0], /staging 还是 prod/);
  assert.equal(f.app.store.state.tasks.A1.status, 'needs-decision');
  // A quoted reply reaches the task wherever the conversation is.
  f.app.accept(f.msg('部署到 staging', { quoteContext: `[引用: ${notices[0]}]`, quotes: [{ body: notices[0] }] }));
  await f.app.tick();
  const request = f.request(1);
  assert.equal(request.intent, 'steer'); assert.equal(request.resumeSessionId, 'session-0'); assert.equal(request.prompt, '部署到 staging');
  assert.ok(f.app.store.state.tasks.A1.decision.answeredAt);
  // A new wake id (a second decision later) is announced again.
  f.finish(1, { sessionId: 'session-0' }); await f.app.tick();
  f.runtime.list[0].wakeId = 'w2'; await f.app.checkDecisions();
  assert.equal(outboxTexts(f.app).filter(text => text.startsWith('❓ A1 待决策')).length, 2);
});

test('a decision card lists the options, hides the wake id, and a quoted number is spelled out for the task', async t => {
  const f = fixture(t);
  f.app.accept(f.msg('/auto 部署新版本')); await f.app.tick();
  f.finish(0, { text: '[verify] 待决策' }); await f.app.tick();
  f.runtime.list = [{ target: { workspace: f.app.store.state.tasks.A1.workspace, sessionId: 'session-0' }, status: 'needs-decision', wakeId: 'w1' }];
  f.runtime.inspect = { task: { wake: { checkpoint: { needsHuman: { question: '部署目标已就绪，下一步选哪条——(a) 先上 staging 观察一天；(b) 直接上 prod；(c) 暂停发布？' } } } } };
  await f.app.checkDecisions();
  const card = outboxTexts(f.app).find(text => text.startsWith('❓ A1 待决策'));
  assert.equal(card, '❓ A1 待决策 · 部署新版本\n\n部署目标已就绪，下一步选哪条？\n① 先上 staging 观察一天\n② 直接上 prod\n③ 暂停发布\n\n↩️ 引用本条回复编号或你的决定，或直接告诉助理');
  assert.doesNotMatch(card, /请求标识|w1/);
  f.app.accept(f.msg('2', { quoteContext: `[引用: ${card}]`, quotes: [{ body: card }] })); await f.app.tick();
  const request = f.request(1);
  assert.equal(request.prompt, '选 ②：直接上 prod'); assert.equal(request.expectedWakeId, 'w1');
  // A later decision gets its own card; quoting the OLD card cannot answer the new question.
  f.finish(1, { sessionId: 'session-0' }); await f.app.tick();
  f.runtime.list[0].wakeId = 'w2';
  f.runtime.inspect = { task: { wake: { checkpoint: { needsHuman: { question: '上线后错误率 0.3%，要回滚吗？' } } } } };
  await f.app.checkDecisions();
  assert.equal(outboxTexts(f.app).filter(text => text.startsWith('❓ A1 待决策')).length, 2);
  f.app.accept(f.msg('回滚', { quoteContext: `[引用: ${card}]`, quotes: [{ body: card }] })); await f.app.tick(); await f.app.flushOutbox();
  assert.ok(f.sent.some(s => /没有可回复的当前待决策请求/.test(s.text)), 'an answer to an old card is refused');
  assert.equal(f.app.store.state.tasks.A1.decision.wakeId, 'w2'); assert.equal(f.app.store.state.tasks.A1.decision.answeredAt, undefined);
});

test('the explicit decision command works anywhere and unknown tasks are refused', async t => {
  const f = fixture(t);
  await parkedTask(f); await f.app.checkDecisions();
  assert.deepEqual(parseDecisionMessage({ commandText: '决定 a1 用 prod' }), { taskId: 'A1', prompt: '用 prod' });
  assert.equal(parseDecisionMessage({ commandText: '', quoteContext: '【待决策 A1】' }), null);
  f.app.accept(f.msg('决定 A1 用 prod')); await f.app.tick();
  assert.equal(f.request(1).prompt, '用 prod');
  f.app.accept(f.msg('决定 A9 任意')); await f.app.flushOutbox();
  assert.ok(f.sent.some(s => /没有找到你的任务 A9/.test(s.text)));
});

test('reminders proposed by chat are confirmed, fire durably and can be cancelled', async t => {
  const f = fixture(t);
  f.app.accept(f.msg('一小时后提醒我喝水，每天早上8点提醒我看日报')); await f.app.tick();
  const job = f.request(0); assert.deepEqual(job.schedules, []);
  f.finish(0, { text: '好的', scheduleOps: [
    { type: 'create', kind: 'remind', text: '喝水', at: f.time + 60 * 60 * 1000, nextAt: f.time + 60 * 60 * 1000 },
    { type: 'create', kind: 'remind', text: '看日报', cron: '0 8 * * *' },
    { type: 'create', kind: 'remind', text: '过期的', at: f.time - 1000 }] });
  await f.app.tick();
  const confirmation = outboxTexts(f.app).find(text => text.startsWith('好的'));
  assert.match(confirmation, /已创建 R1 · 提醒/); assert.match(confirmation, /已创建 R2 · 提醒 · 每天 08:00/); assert.match(confirmation, /提醒未生效/);
  f.advance(60 * 60 * 1000); await f.app.tick();
  const fired = Object.values(f.app.store.state.outbox).find(o => o.text.startsWith('⏰ R1 提醒\n喝水'));
  assert.ok(fired); assert.equal(fired.fallbackAlert, true);
  assert.equal(f.app.store.state.schedules.R1.enabled, false);
  await f.restart(); await f.app.tick();
  assert.equal(Object.values(f.app.store.state.outbox).filter(o => o.text.startsWith('⏰ R1 提醒\n喝水')).length, 1);
  assert.ok(f.app.store.state.notices[identityOf(f.msg(''))].some(n => n.refId === 'R1'), 'the fired reminder is remembered for the assistant');
  // Local commands in /tasks.
  f.app.accept(f.msg('/tasks 提醒')); await f.app.tick();
  assert.ok(outboxTexts(f.app).some(text => /^R2 · 提醒 · 每天 08:00/.test(text)));
  f.app.accept(f.msg('/tasks cancel R2')); await f.app.tick();
  assert.equal(f.app.store.state.schedules.R2.enabled, false);
});

test('scheduled prompts are handed to runtime and receipts are delivered exactly once locally', async t => {
  const f = fixture(t, { cfg: { dailyBudgetUsd: 0 } }); const submitted = [], cancelled = [];
  const receipts = [{ id: 'run-1', status: 'succeeded', text: '今日要闻', completedAt: f.time }];
  f.app.adapter.schedules = async () => ({ submit(spec) { submitted.push(spec); }, cancel(id) { cancelled.push(id); }, receipts() { return receipts; }, ensureWorker() {} });
  f.app.store.update(state => {
    state.schedules.R1 = { id: 'R1', owner: identityOf(f.msg('')), origin: { accountId: 'b', fromUserId: 'u' }, kind: 'talk', text: '搜索新闻', cron: '*/30 * * * *', nextAt: f.time, enabled: true };
    state.contacts[identityOf(f.msg(''))] = { accountId: 'b', userId: 'u', token: 'token' };
  });
  await f.app.syncRuntimeSchedules(); await f.app.syncRuntimeSchedules();
  assert.equal(f.launches.length, 0);
  assert.equal(submitted.length, 1, 'submit is not repeated every sync');
  assert.equal(outboxTexts(f.app).filter(text => text.includes('今日要闻')).length, 1);
  f.app.store.update(state => { state.schedules.R1.enabled = false; });
  await f.app.syncRuntimeSchedules(); assert.equal(cancelled.length, 1);
  assert.equal(f.app.store.state.schedules.R1.runtimeCancelled, true);
  // A cancelled schedule leaves the sync: no client, no cancel, no receipts read.
  f.app.adapter.schedules = async () => { throw new Error('should not be called'); }; f.app.scheduleClient = null;
  await f.app.syncRuntimeSchedules(); assert.equal(cancelled.length, 1);
});

test('declared deliverables are snapshotted and sent as files after the text result', async t => {
  const f = fixture(t);
  f.app.accept(f.msg('/auto 生成周报')); await f.app.tick();
  const workspace = f.app.store.state.tasks.A1.workspace;
  fs.mkdirSync(workspace, { recursive: true });
  const report = path.join(workspace, 'report.pdf'), chart = path.join(workspace, 'chart.png'), big = path.join(workspace, 'big.zip');
  fs.writeFileSync(report, 'pdf'); fs.writeFileSync(chart, 'png'); fs.writeFileSync(big, Buffer.alloc(2048));
  await f.restart({ sendFileMaxBytes: 1024 });
  f.finish(0, { deliverables: { files: [report, chart, big], source: 'declared' } });
  await f.app.tick(); await f.app.flushOutbox();
  assert.match(f.sent[f.sent.length - 1].text, /交付文件 2 个/); assert.match(f.sent[f.sent.length - 1].text, /big\.zip/);
  assert.deepEqual(f.files.map(file => [file.kind, path.basename(file.filePath)]), [['file', '1-report.pdf'], ['image', '2-chart.png']]);
  assert.ok(f.files.every(file => file.filePath.startsWith(f.app.root) && file.contextToken === 'token'));
  fs.rmSync(report); // the snapshot, not the workspace file, is sent
  assert.ok(fs.existsSync(f.files[0].filePath));
});

test('pruning removes old finished records and their directories but keeps live work', async t => {
  const f = fixture(t, { cfg: { retentionDays: 30 } });
  f.app.accept(f.msg('/auto 旧任务')); await f.app.tick();
  f.finish(0); await f.app.tick(); await f.app.flushOutbox();
  f.app.accept(f.msg('/auto 新任务')); await f.app.tick();
  const oldExecution = Object.values(f.app.store.state.executions).find(e => e.status === 'succeeded');
  assert.ok(fs.existsSync(f.app.directory(oldExecution.id)));
  f.advance(31 * DAY);
  const dry = f.app.prune({ dryRun: true });
  assert.equal(dry.executions, 1); assert.ok(fs.existsSync(f.app.directory(oldExecution.id)));
  f.app.prune();
  const state = f.app.store.state;
  assert.equal(state.executions[oldExecution.id], undefined); assert.ok(!fs.existsSync(f.app.directory(oldExecution.id)));
  assert.ok(Object.values(state.executions).some(e => e.status === 'running'), 'running execution kept');
  assert.ok(state.inbox[Object.values(state.executions).find(e => e.status === 'running').inboxId], 'its inbox item kept');
  assert.equal(Object.values(state.outbox).filter(o => o.status === 'sent').length, 0);
  assert.equal(state.tasks.A1.goal, '旧任务', 'task records stay');
  assert.ok(state.lastPruneAt);
});

test('file snapshot integrity is checked before sending and a missing file fails permanently', async t => {
  const f=fixture(t),file=path.join(f.root,'snapshot.bin');fs.writeFileSync(file,Buffer.from([0xff]));
  const owner=identityOf(f.msg(''));
  f.app.store.update(state=>f.app.addFile(state,f.msg(''),{path:file,name:'snapshot.bin'},'integrity'));
  const entry=Object.values(f.app.store.state.outbox).find(e=>e.owner===owner&&e.kind==='file');
  fs.writeFileSync(file,Buffer.from([0xfe]));
  await assert.rejects(()=>f.app.sendEntry(entry,'token'),error=>error.permanent===true);
  fs.unlinkSync(file);
  await assert.rejects(()=>f.app.sendEntry(entry,'token'),error=>error.permanent===true);
});

test('a rejected delivery releases the next reply and a rejected failure notice cannot recurse', async t => {
  const f = fixture(t), msg = f.msg('hello');
  const attempts = [];
  f.app.bot.sendText = async ({ text }) => {
    attempts.push(text);
    if (text !== 'second') throw Object.assign(new Error('invalid content'), { status: 400 });
  };
  f.app.store.update(state => {
    state.contacts[identityOf(msg)] = { token: 't' };
    f.app.addReply(state, msg, 'first', 'one');
    f.app.addReply(state, msg, 'second', 'two');
  });
  await f.app.flushOutbox(); await f.app.flushOutbox(); await f.app.flushOutbox();
  assert.deepEqual(attempts.slice(0, 2), ['first', 'second']);
  assert.equal(attempts.length, 3);
  assert.equal(f.app.index.pendingOutbox.size, 0);
});

test('an external decision and completion clear the old IM question', async t => {
  const f = fixture(t);
  await parkedTask(f); await f.app.checkDecisions();
  const owner = identityOf(f.msg(''));
  assert.equal(f.app.pendingDecisions(f.app.store.state, owner).length, 1);
  f.advance(60000);
  f.runtime.list[0].status = 'finished';
  await f.app.syncTasks();
  const task = f.app.store.state.tasks.A1;
  assert.equal(f.app.pendingDecisions(f.app.store.state, owner).length, 0);
  assert.equal(task.runtimeState.status, 'finished');
  assert.equal(task.completedAt, f.time);
  assert.match(f.app.taskSummary(owner, 'A1'), /已完成/);
});

test('the daily admission budget is shared across workers, survives restart and rolls over', async t => {
  const f = fixture(t, { cfg: { dailyBudgetUsd: 2, autoMaxBudgetUsd: 1.5, maxConcurrent: 3 } });
  for (const goal of ['first', 'second', 'third']) f.app.accept(f.msg('/auto ' + goal));
  await f.app.tick();
  assert.equal(f.launches.length, 2);
  assert.deepEqual([f.request(0).runtime.maxBudgetUsd, f.request(1).runtime.maxBudgetUsd], [1.5, 0.5]);
  assert.equal(f.app.store.state.dailySpend.used, 2);
  assert.ok(outboxTexts(f.app).some(text => text.includes('今日模型额度不足')));
  await f.restart();
  f.app.accept(f.msg('/tasks budget')); await f.app.tick();
  assert.ok(outboxTexts(f.app).some(text => text.includes('$2.0000 / $2')));
  f.finish(0, { costUsd: 0.1 }); f.finish(1, { costUsd: 0.2 }); await f.app.tick();
  assert.ok(Math.abs(f.app.store.state.dailySpend.used - 0.3) < 1e-8);
  f.advance(DAY);
  f.app.accept(f.msg('/auto tomorrow')); await f.app.tick();
  assert.equal(f.app.store.state.dailySpend.used, 1.5);
});

test('a metered schedule uses a durable one-shot worker and delivers its receipt once', async t => {
  const f = fixture(t, { cfg: { dailyBudgetUsd: 4, talkMaxBudgetUsd: 0.75 } });
  const origin = f.msg(''), owner = identityOf(origin);
  f.app.store.update(state => f.app.applyScheduleOps(state, owner, origin,
    [{ type: 'create', kind: 'talk', text: 'brief', at: f.time + 1000 }]));
  f.advance(1000); await f.app.tick(); await f.app.tick();
  assert.equal(f.launches.length, 1);
  assert.equal(f.request(0).kind, 'scheduled');
  assert.equal(f.request(0).runtime.maxBudgetUsd, 0.75);
  await f.restart(); f.finish(0, { text: 'scheduled result', costUsd: 0.1 });
  await f.app.tick(); await f.app.tick();
  assert.equal(f.app.store.state.schedules.R1.enabled, false);
  assert.equal(f.app.store.state.schedules.R1.lastStatus, 'succeeded');
  assert.equal(outboxTexts(f.app).filter(text => text.includes('scheduled result')).length, 1);
  assert.equal(f.launches.length, 1);
  assert.ok(Math.abs(f.app.store.state.dailySpend.used - 0.1) < 1e-8);
});

test('local status and cancellation remain available when the execution queue is full', async t => {
  const f = fixture(t, { cfg: { maxQueued: 1 } });
  f.app.accept(f.msg('/auto one')); f.app.accept(f.msg('/auto two')); await f.app.tick();
  assert.equal(f.launches.length, 1);
  assert.ok(outboxTexts(f.app).some(text => text.includes('队列已满')));
  f.app.accept(f.msg('/tasks budget')); f.app.accept(f.msg('/tasks cancel A1')); await f.app.tick();
  assert.ok(outboxTexts(f.app).some(text => text.includes('执行队列：1 / 1')));
  assert.ok(fs.existsSync(path.join(f.launches[0], 'cancel.json')));
});

test('a reset owner stays cleared after restart and can be claimed by a new private contact', async t => {
  const f = fixture(t, { cfg: { allowFrom: [] } });
  f.app.accept(f.msg('想法本'));
  await f.app.close();
  const { execFileSync } = await import('node:child_process');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'im-owner-cli-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const dir = path.join(base, 'openclaw-weixin', 'personal-agent');
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  fs.cpSync(f.root, dir, { recursive: true });
  execFileSync(process.execPath, ['weixin-meta-agent.mjs', '--reset-owner'], {
    env: { ...process.env, WEIXIN_STATE_DIR: base, WEIXIN_ALLOW_FROM: '' },
  });
  const app = new PersonalAgent({ root: dir, bot: {}, cfg: { allowFrom: [], groupTrigger: 'off' } });
  try {
    assert.equal(app.store.state.owner, undefined);
    app.accept(f.msg('想法本', { fromUserId: 'new' }));
    assert.equal(app.store.state.owner.userId, 'new');
  } finally { await app.close(); }
});

test('switching a previously delegated schedule drains its receipt before local admission', async t => {
  const f = fixture(t, { cfg: { dailyBudgetUsd: 4 } });
  const origin = f.msg(''), owner = identityOf(origin);
  const first = f.time, future = first + 60000, cancelled = [];
  let active = true;
  f.app.adapter.schedules = async () => ({
    cancel(id) { cancelled.push(id); },
    inspect() { return active ? { running: first } : { nextAt: future }; },
    receipts() { return active ? [] : [{ id: 'old:' + first, status: 'succeeded', text: 'old result' }]; },
    ensureWorker() {}, submit() { throw new Error('old schedule re-submitted'); },
  });
  f.app.store.update(s => { s.schedules.R1 = { id: 'R1', owner, origin, kind: 'talk', text: 'brief',
    enabled: true, nextAt: first, cron: '* * * * *', runtimeSpec: { id: 'old', workspace: f.root } }; });
  await f.app.syncRuntimeSchedules(); f.app.runSchedules();
  assert.equal(f.app.index.activeExec.size, 0);
  active = false; await f.app.syncRuntimeSchedules(); f.app.runSchedules();
  assert.deepEqual(cancelled, ['old', 'old']);
  assert.equal(f.app.store.state.schedules.R1.metered, true);
  assert.ok(outboxTexts(f.app).some(text => text.includes('old result')));
  f.advance(61000); await f.app.tick(); assert.equal(f.launches.length, 1);
});

test('simultaneous schedules share queue capacity and a running schedule accepts cancellation', async t => {
  const f = fixture(t, { cfg: { maxQueued: 1 } });
  const origin = f.msg(''), owner = identityOf(origin);
  f.app.store.update(state => f.app.applyScheduleOps(state, owner, origin, ['one', 'two'].map(text => ({
    type: 'create', kind: 'talk', text, at: f.time + 1000,
  }))));
  f.advance(1000); await f.app.tick();
  assert.equal(f.app.index.activeExec.size, 1);
  assert.equal(f.app.store.state.schedules.R2.inFlight, undefined);
  f.app.accept(f.msg('/tasks cancel R1')); await f.app.tick();
  assert.ok(fs.existsSync(path.join(f.launches[0], 'cancel.json')));
  f.finish(0, { ok: false, subtype: 'cancelled', costUsd: 0 }); await f.app.tick(); await f.app.tick();
  assert.equal(f.launches.length, 2);
  assert.equal(f.request(1).scheduleId, 'R2');
});

test('a scheduled occurrence leaves capacity for a previously accepted user request', async t => {
  const f = fixture(t, { cfg: { maxQueued: 1 } });
  const origin = f.msg(''), owner = identityOf(origin);
  f.app.store.update(state => f.app.applyScheduleOps(state, owner, origin, [{ type: 'create', kind: 'talk', text: 'later', at: f.time + 1000 }]));
  f.app.accept(f.msg('/auto first'));
  f.advance(1000); await f.app.tick();
  assert.equal(f.request(0).kind, 'auto');
  assert.equal(f.app.store.state.schedules.R1.inFlight, undefined);
  f.finish(0, { costUsd: 0 }); await f.app.tick(); await f.app.tick();
  assert.equal(f.request(1).scheduleId, 'R1');
});

test('a refused continuation preserves the original task result and execution', async t => {
  const f = fixture(t, { cfg: { dailyBudgetUsd: 1, autoMaxBudgetUsd: 1 } });
  f.app.accept(f.msg('/auto original')); await f.app.tick();
  f.finish(0, { costUsd: 1 }); await f.app.tick();
  const id = f.app.store.state.tasks.A1.executionId;
  f.app.accept(f.msg('/auto --continue A1')); await f.app.tick();
  const task = f.app.store.state.tasks.A1;
  assert.equal(task.executionId, id);
  assert.equal(task.status, 'succeeded');
  assert.equal(task.result.text, '完成结果');
  assert.equal(f.launches.length, 1);
  assert.ok(outboxTexts(f.app).some(text => text.includes('此次请求未启动')));
});

test('flushOutbox uses 15s text timeout, dead-letters repeated business errors and expires ancient pending items', async t => {
  const f = fixture(t, { cfg: { outboxMaxErrorAttempts: 3, outboxMaxAgeMs: 2 * DAY } });
  const msg = f.msg('hello'), owner = identityOf(msg);
  const timeouts = [];
  f.app.bot.sendText = async opts => {
    timeouts.push(opts.timeoutMs);
    if (opts.text === 'bad-biz') throw Object.assign(new Error('WeixinApiError: errcode=40001'), { name: 'WeixinApiError', errcode: 40001 });
    return { messageId: opts.clientId };
  };
  f.app.store.update(state => {
    state.contacts[owner] = { token: 't' };
    f.app.addReply(state, msg, 'bad-biz', 'biz', { fallbackAlert: true });
    f.app.addReply(state, msg, 'ancient', 'old');
  });
  const ancientEntry = Object.values(f.app.store.state.outbox).find(o => o.text === 'ancient');
  f.app.store.update(state => { state.outbox[ancientEntry.id].createdAt = f.time - 3 * DAY; });

  for (let i = 0; i < 4; i++) {
    await f.app.flushOutbox();
    f.advance(6 * 60 * 1000);
  }
  const biz = Object.values(f.app.store.state.outbox).find(o => o.error?.includes('40001'));
  assert.equal(timeouts[0], 15000);
  assert.equal(biz.status, 'failed');
  assert.equal(f.app.store.state.outbox[ancientEntry.id].status, 'failed');
  assert.match(f.app.store.state.outbox[ancientEntry.id].error, /最大重试期限/);
  assert.ok(f.alerts.some(a => /均被拒绝/.test(a.text)));
  assert.equal(f.app.index.pendingOutbox.size, 0);
});

test('PersonalAgent.close is bounded and still closes DurableStore when an in-flight flag is stuck', async t => {
  const f = fixture(t);
  f.app.sending = true;
  const started = Date.now();
  await f.app.close({ drainTimeoutMs: 50 });
  assert.ok(Date.now() - started < 1000);
  assert.equal(f.app.store.closed, true);
  assert.equal(fs.existsSync(path.join(f.root, 'consumer.lock')), false);
});

test('humanBot routes unsolicited human tickets through unified outbox with quiet hours and fallback alerts', async t => {
  const f = fixture(t);
  const { createHumanTasks } = await import('../src/human-tasks.mjs');
  const humanDir = path.join(f.root, 'human');
  const task = { taskId: 'ht-aaaaaaaaaaaaaaaa', workspace: f.root, sessionId: 's1', title: '现场确认', why: '核对',
    steps: ['查看仪表'], safety: [], requiredOutputs: [{ name: 'ok', type: 'bool', required: true }],
    status: 'pending', deliveries: [], priority: 'high', waitMode: 'blocking', deadlineAt: f.time + DAY };
  const api = async (name, input) => {
    if (name === 'human_task.events') return { data: { events: [], nextCursor: 0 } };
    if (name === 'human_task.list') return { data: { tasks: [task] }, page: { cursor: null } };
    if (name === 'human_task.inspect') return { data: { task, inbox: path.join(f.root, 'inbox') } };
    if (name === 'human_task.deliver') { task.status = 'delivered'; task.deliveries.push(input); return { data: { task } }; }
    return { data: { task } };
  };
  const human = createHumanTasks({ bot: f.app.humanBot(), stateDir: humanDir, api, now: () => f.time, log: { warn() {} } });
  t.after(() => human.close());
  f.app.setHumanTasks(human);
  f.app.accept(f.msg('/notify mute')); await f.app.tick(); await f.app.flushOutbox();
  const before = f.sent.length;
  await human.tick();
  await f.app.flushOutbox();
  assert.equal(f.sent.length, before, 'muted owner defers unsolicited human ticket push');
  assert.equal(task.status, 'delivered', 'ticket is durably queued in outbox and registered once');

  // Unmuting delivers the deferred ticket through the unified outbox.
  f.app.accept(f.msg('/notify unmute')); await f.app.tick(); await f.app.flushOutbox();
  assert.ok(f.sent.some(m => m.text.includes('现场确认')));
});

test('auto has no default hard timeout and timeout notices report duration, last tool and resume hint', async t => {
  const { loadConfig } = await import('../weixin-meta-agent.mjs');
  assert.equal(loadConfig({}).timeoutMs, 0);
  assert.equal(loadConfig({ META_AGENT_TIMEOUT_MS: '60000' }).timeoutMs, 60000);

  const f = fixture(t);
  f.app.accept(f.msg('/auto 跑一个长任务')); await f.app.tick();
  const started = f.time;
  f.advance(2 * 60 * 60 * 1000);
  f.finish(0, {
    ok: false, isError: true, subtype: 'timeout', text: '', sessionId: 'sess-a1',
    durationMs: 2 * 60 * 60 * 1000, timeoutMs: 2 * 60 * 60 * 1000,
    lastToolName: 'bash', lastEventAt: started + 60 * 60 * 1000, eventCount: 12,
  });
  await f.app.tick(); await f.app.flushOutbox();
  const notice = f.sent.find(m => m.text.includes('A1 本轮未完成'));
  assert.ok(notice);
  assert.match(notice.text, /已运行 2 小时，配置时限 2 小时/);
  assert.match(notice.text, /终止前最后工具：bash（此前已静默 1 小时）/);
  assert.match(notice.text, /\/auto --continue A1/);
});
