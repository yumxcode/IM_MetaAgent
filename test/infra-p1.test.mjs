import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHmac } from 'node:crypto';
import { AlertNotifier, ConnectionMonitor, resolveAlertChannels, buildAlertPayload } from '../src/alerts.mjs';
import { RotatingLogFile, RepeatSuppressor } from '../src/util.mjs';
import { parseCron, nextCronTime, parseAt, planSchedule, describeCron, advanceSchedule } from '../src/schedules.mjs';
import { runRemindCli } from '../src/remind-cli.mjs';
import { declaredPathsFromEvent, collectDeliverables, containedFile } from '../src/deliverables.mjs';
import { startPolling } from '../src/poller.mjs';
import { _resetSessionGuardForTest } from '../src/session-guard.mjs';

function temp(t) { const root = fs.mkdtempSync(path.join(os.tmpdir(), 'im-infra-')); t.after(() => fs.rmSync(root, { recursive: true, force: true })); return root; }

test('alert channels come from the runtime notify config, with env expansion and direct override', t => {
  const root = temp(t), file = path.join(root, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ notify: { default: 'me', channels: {
    me: { type: 'feishu', url: 'https://open.feishu.cn/open-apis/bot/v2/hook/${HOOK}', secret: 'sec' },
    other: { type: 'slack', url: 'https://hooks.slack.com/x' } } } }));
  const fromConfig = resolveAlertChannels({ META_AGENT_CONFIG_FILE: file, META_AGENT_HOME: root, HOOK: 'abc' });
  assert.deepEqual(fromConfig.channels.map(c => [c.name, c.type, c.url]), [['me', 'feishu', 'https://open.feishu.cn/open-apis/bot/v2/hook/abc']]);
  const missing = resolveAlertChannels({ META_AGENT_CONFIG_FILE: file, META_AGENT_HOME: root });
  assert.equal(missing.channels.length, 0); assert.match(missing.issues[0], /HOOK/);
  const named = resolveAlertChannels({ META_AGENT_CONFIG_FILE: file, META_AGENT_HOME: root, IM_ALERT_CHANNEL: 'other' });
  assert.equal(named.channels[0].type, 'slack');
  const direct = resolveAlertChannels({ META_AGENT_HOME: root, IM_ALERT_WEBHOOK_URL: 'https://hooks.slack.com/services/T' });
  assert.equal(direct.channels[0].type, 'slack');
  assert.equal(resolveAlertChannels({ META_AGENT_HOME: root, IM_ALERT_WEBHOOK_URL: 'file:///etc/passwd' }).channels.length, 0);
});

test('feishu payload is signed like the runtime notify tool', () => {
  const body = buildAlertPayload({ type: 'feishu', secret: 's' }, 'hi', 1_700_000_000_000);
  assert.equal(body.timestamp, '1700000000');
  assert.equal(body.sign, createHmac('sha256', '1700000000\ns').update('').digest('base64'));
  assert.deepEqual(buildAlertPayload({ type: 'webhook' }, 'hi'), { text: 'hi' });
});

test('alerts dedupe by key across restarts and retry failed deliveries', async t => {
  const root = temp(t), stateFile = path.join(root, 'alerts.json'), posts = [];
  let fail = true, time = 1000;
  const fetchFn = async (url, init) => { posts.push(JSON.parse(init.body).content.text); if (fail) throw new Error('offline'); return new Response('{"code":0}'); };
  const channels = [{ name: 'me', type: 'feishu', url: 'https://open.feishu.cn/x', headers: {} }];
  const alerts = new AlertNotifier({ stateFile, fetchFn, channels, now: () => time });
  t.after(() => alerts.close());
  assert.equal(alerts.send('登录失效', { key: 'expired:b' }), true);
  await alerts.flush(); assert.equal(alerts.queue.length, 1);
  assert.equal(alerts.send('登录失效', { key: 'expired:b' }), false);
  fail = false; time += 60 * 1000; await alerts.flush();
  assert.equal(alerts.queue.length, 0); assert.equal(posts.length, 2); assert.match(posts[1], /登录失效/);
  const again = new AlertNotifier({ stateFile, fetchFn, channels, now: () => time });
  assert.equal(again.send('登录失效', { key: 'expired:b' }), false);
  again.reset('expired:b'); assert.equal(again.send('登录失效', { key: 'expired:b' }), true);
  await again.flush(); again.close();
});

test('connection monitor alerts on stale login, long outages and recovery', () => {
  const sent = []; let time = 0;
  const monitor = new ConnectionMonitor({ alerts: { send: (text, opts) => { sent.push(text); return true; }, reset() {} }, offlineAfterMs: 10 * 60 * 1000, now: () => time });
  monitor.onError(new Error('DNS')); time += 5 * 60 * 1000; monitor.onError(new Error('DNS'));
  assert.equal(sent.length, 0);
  time += 6 * 60 * 1000; monitor.onError(new Error('DNS')); monitor.onError(new Error('DNS'));
  assert.equal(sent.length, 1); assert.match(sent[0], /连续失败 11 分钟/);
  monitor.onRecovered({ accountId: 'b', downMs: 11 * 60 * 1000 });
  assert.match(sent[1], /已恢复/);
  monitor.onError({ errcode: -14, message: 'session timeout' });
  monitor.onExpired('b');
  assert.match(sent[2], /npm run agent:login/);
  monitor.onRecovered({ accountId: 'b', downMs: 60000 }); monitor.onRecovered({ accountId: 'b', downMs: 0 });
  assert.equal(sent.length, 4, 'recovery is announced only after an alert');
});

test('poller reports recovery once after failures', async () => {
  _resetSessionGuardForTest();
  const controller = new AbortController(), healthy = [];
  let call = 0;
  await startPolling({ baseUrl: 'https://x', token: 't', accountId: 'acc', abortSignal: controller.signal,
    sleepFn: async () => {}, minEmptyPollDelayMs: 0,
    getUpdatesFn: async () => { call++; if (call <= 2) throw new TypeError('fetch failed'); if (call >= 4) controller.abort(); return { ret: 0, msgs: [] }; },
    onHealthy: info => healthy.push(info) });
  assert.equal(healthy.length, 1); assert.equal(healthy[0].accountId, 'acc');
});

test('rotating log keeps a bounded number of files', t => {
  const root = temp(t), file = path.join(root, 'app.log');
  const sink = new RotatingLogFile(file, { maxBytes: 4096, keep: 2 });
  for (let i = 0; i < 40; i++) sink.write(`${'x'.repeat(500)}\n`);
  sink.close();
  assert.deepEqual(fs.readdirSync(root).sort(), ['app.log', 'app.log.1', 'app.log.2']);
  for (const name of fs.readdirSync(root)) assert.ok(fs.statSync(path.join(root, name)).size <= 4096);
});

test('repeated log lines are merged within the window and counted', () => {
  let time = 0;
  const repeat = new RepeatSuppressor({ windowMs: 1000, now: () => time });
  assert.deepEqual(repeat.check('dns'), { suppressedBefore: 0 });
  assert.equal(repeat.check('dns'), null); assert.equal(repeat.check('dns'), null);
  assert.ok(repeat.check('other'));
  time = 1500;
  assert.deepEqual(repeat.check('dns'), { suppressedBefore: 2 });
  assert.equal(repeat.check('dns'), null);
  time = 3000;
  assert.deepEqual(repeat.drain().map(d => [d.key, d.count]), [['dns', 1]]);
});

test('cron and one-shot parsing', () => {
  const at = (y, mo, d, h, mi) => new Date(y, mo - 1, d, h, mi).getTime();
  const now = at(2026, 10, 28, 9, 40);
  assert.equal(nextCronTime('0 8 * * *', now), at(2026, 10, 29, 8, 0));
  assert.equal(nextCronTime('30 9 * * 1-5', at(2026, 10, 30, 10, 0)), at(2026, 11, 2, 9, 30));
  assert.equal(nextCronTime('0 0 1 * *', now), at(2026, 11, 1, 0, 0));
  assert.equal(nextCronTime('0 9 * * 7', now), at(2026, 11, 1, 9, 0));
  assert.equal(nextCronTime('0 9 29 2 *', now), null);
  assert.throws(() => parseCron('0 8 * *'), /5 个字段/);
  assert.throws(() => parseCron('61 8 * * *'), /范围/);
  assert.equal(parseAt('08:00', now), at(2026, 10, 29, 8, 0));
  assert.equal(parseAt('2026-10-28 18:30', now), at(2026, 10, 28, 18, 30));
  assert.throws(() => parseAt('2026-02-30 10:00', now));
  assert.equal(describeCron('0 8 * * 1-5'), '工作日 08:00');
  assert.equal(describeCron('0 15 * * 1,3,5'), '每周一、三、五 15:00');
  assert.throws(() => planSchedule({ text: 'x', cron: '* * * * *' }, now), /频率过高/);
  assert.throws(() => planSchedule({ text: 'x', at: '2026-10-28 09:00' }, now), /已过去/);
  assert.throws(() => planSchedule({ text: 'x', at: '2026-10-29 09:00', cron: '0 8 * * *' }, now), /二选一/);
  assert.equal(advanceSchedule({ at: 1 }, now), null);
});

test('the reminder helper validates, lists pending requests and only cancels known ids', t => {
  const dir = temp(t), now = new Date(2026, 9, 28, 9, 40).getTime();
  fs.writeFileSync(path.join(dir, 'reminders.json'), JSON.stringify([{ id: 'R1', kind: 'remind', text: '喝水', cron: '0 15 * * *', nextAt: now + 1000 }]));
  assert.equal(runRemindCli(['create', '--text', '开会', '--at', '2026-10-29 10:00'], { dir, now }).code, 0);
  assert.throws(() => runRemindCli(['create', '--text', '错误', '--cron', 'bad'], { dir, now }), /5 个字段/);
  assert.match(runRemindCli(['list'], { dir, now }).out, /R1 · 提醒 · 每天 15:00[\s\S]*（本轮待确认）提醒 · 10-29 周四 10:00 · 开会/);
  assert.equal(runRemindCli(['cancel', 'r9'], { dir, now }).code, 1);
  assert.equal(runRemindCli(['cancel', 'r1'], { dir, now }).code, 0);
  assert.equal(runRemindCli(['bogus'], { dir, now }).code, 2);
  const ops = fs.readFileSync(path.join(dir, 'requests.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(ops.map(op => op.type), ['create', 'cancel']); assert.equal(ops[1].id, 'R1');
});

test('deliverables stay inside the workspace; undeclared runs do not implicitly deliver workspace documents', t => {
  const root = temp(t), workspace = path.join(root, 'ws'), outside = path.join(root, 'secret.pdf');
  fs.mkdirSync(path.join(workspace, 'out'), { recursive: true }); fs.mkdirSync(path.join(workspace, 'im-inputs'));
  fs.writeFileSync(path.join(workspace, 'out', 'a.pdf'), 'a'); fs.writeFileSync(outside, 's');
  fs.writeFileSync(path.join(workspace, 'im-inputs', 'upload.pdf'), 'u'); fs.writeFileSync(path.join(workspace, 'code.js'), 'c');
  fs.symlinkSync(outside, path.join(workspace, 'link.pdf'));
  assert.equal(containedFile(workspace, '../secret.pdf'), null);
  assert.equal(containedFile(workspace, 'link.pdf'), null);
  assert.equal(containedFile(workspace, outside), null);
  assert.deepEqual(declaredPathsFromEvent({ type: 'tool_use', toolName: 'task_journal', toolInput: { kind: 'artifact', paths: ['out/a.pdf', '../secret.pdf'] } }), ['out/a.pdf', '../secret.pdf']);
  assert.deepEqual(declaredPathsFromEvent({ type: 'tool_use', toolName: 'task_journal', toolInput: { kind: 'progress', text: 'x' } }), []);
  const declared = collectDeliverables({ workspace, declared: ['out/a.pdf', '../secret.pdf', 'link.pdf'], since: 0 });
  assert.equal(declared.source, 'declared'); assert.deepEqual(declared.files.map(f => path.basename(f)), ['a.pdf']);
  const scanned = collectDeliverables({ workspace, declared: [], since: Date.now() - 60000 });
  assert.equal(scanned.source, 'none'); assert.deepEqual(scanned.files, []);
  assert.deepEqual(collectDeliverables({ workspace, declared: [], since: Date.now() + 60000 }).files, []);
});

test('the execution worker reports declared deliverables from the runtime JSONL stream', async t => {
  const root = temp(t), workspace = path.join(root, 'ws'); fs.mkdirSync(workspace);
  const bin = path.join(root, 'fake-runtime');
  fs.writeFileSync(bin, `#!/usr/bin/env node
const fs = require('node:fs');
fs.writeFileSync('report.pdf', 'pdf');
const out = e => process.stdout.write(JSON.stringify(e) + '\\n');
out({ type: 'tool_use', toolName: 'task_journal', toolInput: { kind: 'artifact', paths: ['report.pdf', '/etc/hosts'] }, sessionId: 's' });
out({ type: 'result', isError: false, subtype: 'success', result: 'done', sessionId: 's', artifacts: ['report.pdf', '/etc/hosts'] });
`, { mode: 0o700 });
  const { atomicWrite, readState } = await import('../src/durable-store.mjs');
  const { runWorker } = await import('../src/execution-worker.mjs');
  const dir = path.join(root, 'e-1');
  atomicWrite(path.join(dir, 'request.json'), { id: 'e-1', kind: 'auto', mode: 'auto', intent: 'new', prompt: 'work', workspace, runtime: { bin } });
  await runWorker(dir);
  const result = readState(path.join(dir, 'result.json'), null);
  assert.equal(result.text, 'done'); assert.equal(result.deliverables.source, 'declared');
  assert.deepEqual(result.deliverables.files.map(f => path.basename(f)), ['report.pdf']);
});

test('chat turns deliver files saved under outbox/ (any type) and ignore the reminder helper folder', async t => {
  const root = temp(t), workspace = path.join(root, 'chat'); fs.mkdirSync(workspace);
  const bin = path.join(root, 'fake-runtime');
  fs.writeFileSync(bin, `#!/usr/bin/env node
const fs = require('node:fs');
fs.mkdirSync('outbox', { recursive: true }); fs.writeFileSync('outbox/notes.txt', 'n');
fs.writeFileSync('scratch.txt', 's');
process.stdout.write(JSON.stringify({ type: 'result', isError: false, subtype: 'success', result: 'ok', sessionId: 's' }) + '\\n');
`, { mode: 0o700 });
  const { atomicWrite, readState } = await import('../src/durable-store.mjs');
  const { runWorker } = await import('../src/execution-worker.mjs');
  const dir = path.join(root, 'e-2');
  atomicWrite(path.join(dir, 'request.json'), { id: 'e-2', kind: 'talk', prompt: 'hi', workspace, runtime: { bin } });
  await runWorker(dir);
  const result = readState(path.join(dir, 'result.json'), null);
  assert.equal(result.text, 'ok');
  assert.deepEqual(result.deliverables.files.map(f => path.basename(f)), ['notes.txt']);
  assert.ok(fs.existsSync(path.join(workspace, '.im', 'remind.mjs')));
});

test('channel cron first occurrence respects selected timezone before runtime handoff', async () => {
  const {nextCronTime}=await import('../src/schedules.mjs');
  assert.equal(nextCronTime('0 8 * * *',Date.parse('2026-11-01T00:00:00Z'),{timeZone:'America/New_York'}),Date.parse('2026-11-01T13:00:00Z'));
});

test('timezone cron handles yearly, leap-missing, half-hour offsets and DST transitions without blocking', () => {
  const start = Date.now();
  assert.equal(nextCronTime('0 9 29 2 *', Date.parse('2026-03-01T00:00:00Z'), { timeZone: 'Asia/Shanghai' }), null);
  assert.equal(nextCronTime('0 9 1 1 *', Date.parse('2026-01-02T00:00:00Z'), { timeZone: 'Asia/Shanghai' }), Date.parse('2027-01-01T01:00:00Z'));
  // America/New_York spring forward on 2026-03-08: 02:30 does not exist -> next day 02:30 EDT (06:30Z).
  assert.equal(nextCronTime('30 2 * * *', Date.parse('2026-03-08T05:00:00Z'), { timeZone: 'America/New_York' }), Date.parse('2026-03-09T06:30:00Z'));
  assert.equal(nextCronTime('0 3 * * *', Date.parse('2026-03-08T06:30:00Z'), { timeZone: 'America/New_York' }), Date.parse('2026-03-08T07:00:00Z'));
  // America/New_York fall back on 2026-11-01: 01:00 happens at 05:00Z (EDT) and 06:00Z (EST).
  assert.equal(nextCronTime('0 1 * * *', Date.parse('2026-11-01T04:30:00Z'), { timeZone: 'America/New_York' }), Date.parse('2026-11-01T05:00:00Z'));
  assert.equal(nextCronTime('0 1 * * *', Date.parse('2026-11-01T05:00:00Z'), { timeZone: 'America/New_York' }), Date.parse('2026-11-01T06:00:00Z'));
  // Asia/Kolkata (+05:30).
  assert.equal(nextCronTime('15 9 * * *', Date.parse('2026-10-28T03:00:00Z'), { timeZone: 'Asia/Kolkata' }), Date.parse('2026-10-28T03:45:00Z'));
  assert.ok(Date.now() - start < 200, 'jump-stepping cron must stay fast');
});

test('AlertNotifier persists undelivered alerts across restarts and ConnectionMonitor reminds hourly during outages', async t => {
  const root = temp(t), stateFile = path.join(root, 'alerts-persist.json'), delivered = [];
  let fail = true, time = 10_000;
  const fetchFn = async (_url, init) => {
    const body = JSON.parse(init.body).text;
    if (fail) throw new Error('network down');
    delivered.push(body);
    return new Response('ok');
  };
  const channels = [{ name: 'wh', type: 'webhook', url: 'https://example.invalid/hook', headers: {} }];
  const first = new AlertNotifier({ stateFile, fetchFn, channels, now: () => time });
  assert.equal(first.send('断网告警', { key: 'offline', minIntervalMs: 60 * 60 * 1000 }), true);
  await first.flush();
  assert.equal(first.queue.length, 1);
  first.close();

  // Process restarts after network comes back: persisted alert still delivers even though key is in dedupe window.
  fail = false; time += 2 * 60 * 1000;
  const second = new AlertNotifier({ stateFile, fetchFn, channels, now: () => time });
  t.after(() => second.close());
  assert.equal(second.queue.length, 1);
  await second.flush();
  assert.equal(second.queue.length, 0);
  assert.equal(delivered.length, 1);
  assert.match(delivered[0], /断网告警/);

  const sent = [];
  const monitor = new ConnectionMonitor({ alerts: { send(text) { sent.push(text); return true; }, reset() {} }, offlineAfterMs: 10 * 60 * 1000, offlineRemindMs: 60 * 60 * 1000, now: () => time });
  monitor.onError(new Error('DNS')); time += 15 * 60 * 1000; monitor.onError(new Error('DNS'));
  assert.equal(sent.length, 1);
  time += 30 * 60 * 1000; monitor.onError(new Error('DNS'));
  assert.equal(sent.length, 1, 'does not spam within remind interval');
  time += 35 * 60 * 1000; monitor.onError(new Error('DNS'));
  assert.equal(sent.length, 2, 're-alerts after prolonged outage');
  monitor.onRecovered({ downMs: 80 * 60 * 1000 });
  assert.equal(sent.length, 3);
});

test('installGracefulShutdown invokes onTimeout when cleanup hangs and still runs close if bot.stop rejects', async () => {
  const { installGracefulShutdown } = await import('../src/process-guard.mjs');
  let forced = 0, exitCode = null, closed = 0;
  const remove = installGracefulShutdown(
    { stop: () => Promise.reject(new Error('stop failed')) },
    {
      close: () => new Promise(() => { closed++; }),
      onTimeout: () => { forced++; },
      timeoutMs: 40,
      exit: code => { exitCode = code; },
    },
  );
  try {
    process.emit('SIGTERM');
    await new Promise(r => setTimeout(r, 90));
    assert.equal(closed, 1);
    assert.equal(forced, 1);
    assert.equal(exitCode, 0);
  } finally { remove(); }
});

test('worker checks cancellation between durable heartbeats', async t => {
  const dir = temp(t);
  const { atomicWrite, readState } = await import('../src/durable-store.mjs');
  const { runWorker } = await import('../src/execution-worker.mjs');
  atomicWrite(path.join(dir, 'request.json'), { id: 'e-heartbeat', kind: 'tasks', runtime: {} });
  const work = runWorker(dir, { adapterFactory: async () => ({
    execute: async (_job, { signal }) => new Promise(resolve => signal.addEventListener('abort',
      () => resolve({ ok: false, subtype: 'cancelled' }), { once: true })),
  }) });
  const file = path.join(dir, 'heartbeat.json'), first = readState(file).at;
  atomicWrite(path.join(dir, 'cancel.json'), {});
  await work;
  assert.equal(readState(file).at, first);
  assert.equal(readState(path.join(dir, 'result.json')).subtype, 'cancelled');
});
