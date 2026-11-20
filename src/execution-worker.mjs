/** Detached transport supervisor: bot restart does not stop the runtime process. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { atomicWrite, readState } from './durable-store.mjs';
import { collectDeliverables, outboxFiles } from './deliverables.mjs';

export async function runWorker(directory, { adapterFactory } = {}) {
  const job = readState(path.join(directory, 'request.json'), null);
  if (!job || !job.id) throw new Error('Invalid execution request');
  // Claim before *any* model/tool side effect. A second launcher can never replay it.
  let claim;
  try { claim = fs.openSync(path.join(directory, 'started.json'), 'wx', 0o600); }
  catch (error) { if (error.code === 'EEXIST') return; throw error; }
  const startedAt = Date.now();
  try { fs.writeFileSync(claim, JSON.stringify({ pid: process.pid, id: job.id, at: startedAt })); fs.fsyncSync(claim); }
  finally { fs.closeSync(claim); }
  // Process-local settings, before importing anything that caches model config.
  if (job.runtime.profile) process.env.META_AGENT_CONFIG_FILE = job.runtime.profile;
  if (job.runtime.runtimeDir) process.env.META_AGENT_RUNTIME_DIR = job.runtime.runtimeDir;
  if (job.timeZone) { new Intl.DateTimeFormat('en', { timeZone: job.timeZone }).format(); process.env.TZ = job.timeZone; }
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.once('SIGTERM', abort); process.once('SIGINT', abort);
  let eventCount = 0, lastSessionId;
  const declared = [];
  let nextHeartbeat = 0;
  const heartbeat = () => {
    const at = Date.now();
    if (at >= nextHeartbeat) {
      atomicWrite(path.join(directory, 'heartbeat.json'), { pid: process.pid, id: job.id, at });
      nextHeartbeat = at + 60000;
    }
    if (fs.existsSync(path.join(directory, 'cancel.json'))) controller.abort();
  };
  heartbeat();
  const timer = setInterval(heartbeat, 1000);
  let result;
  try {
    if (job.kind === 'clone') {
      result = await new Promise(resolve => {
        if (controller.signal.aborted) { resolve({ ok: false, subtype: 'cancelled', text: '已取消克隆。' }); return; }
        const child = spawn('git', ['clone', '--depth', '1', '--', job.url, job.workspace], { shell: false, stdio: ['ignore', 'ignore', 'pipe'], detached: process.platform !== 'win32' });
        let stderr = '', failure, killTimer;
        const kill = signal => {
          try { if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal); else child.kill(signal); }
          catch (error) { if (error.code !== 'ESRCH') failure = error; }
        };
        const cancel = () => { kill('SIGTERM'); killTimer ??= setTimeout(() => kill('SIGKILL'), 3000); };
        controller.signal.addEventListener('abort', cancel, { once: true });
        const timeout = setTimeout(() => controller.abort(), job.runtime.timeoutMs || 600000);
        child.stderr.on('data', data => { stderr = (stderr + data).slice(-4096); });
        child.once('error', error => { failure = error; });
        child.once('close', code => {
          clearTimeout(timeout); clearTimeout(killTimer); controller.signal.removeEventListener('abort', cancel);
          resolve({ ok: code === 0 && !failure && !controller.signal.aborted,
            text: controller.signal.aborted ? '克隆已取消或超时。' : failure?.message || (code === 0 ? '项目克隆完成。' : stderr),
            subtype: controller.signal.aborted ? 'cancelled' : failure ? 'clone_error' : 'clone' });
        });
      });
    } else {
      const adapter = adapterFactory ? await adapterFactory() : new (await import('./runtime-adapter.mjs')).RuntimeAdapter();
      result = await adapter.execute(job, { signal: controller.signal, onEvent(event) {
        // Persist identity and the latest progress; avoid an unbounded transcript copy.
        if (event.sessionId && event.sessionId !== lastSessionId) {
          atomicWrite(path.join(directory, 'session.json'), { sessionId: event.sessionId });
          lastSessionId = event.sessionId;
        }
        if (event.type === 'result' && Array.isArray(event.artifacts)) { declared.length = 0; declared.push(...event.artifacts.filter(p => typeof p === 'string').slice(0, 200)); }
        if (++eventCount % 10 === 0 || ['tool_use', 'result'].includes(event.type)) {
          atomicWrite(path.join(directory, 'progress.json'), { at: Date.now(), type: event.type,
            toolName: event.toolName, sessionId: event.sessionId });
        }
      } });
    }
  } catch (error) { result = { ok: false, text: '', subtype: controller.signal.aborted ? 'cancelled' : 'worker_error', errors: [error.message] }; }
  finally { clearInterval(timer); process.removeListener('SIGTERM', abort); process.removeListener('SIGINT', abort); }
  // A hand-off ran nothing here: files changing in the workspace belong to the runtime's turn.
  if (['auto', 'talk', 'scheduled'].includes(job.kind) && job.workspace && result.subtype !== 'handed_off') {
    // Files are reported, not sent, here: the bot applies size/count limits and owns delivery.
    try {
      if (job.kind === 'talk') declared.push(...outboxFiles(job.workspace, startedAt - 1000));
      const found = collectDeliverables({ workspace: job.workspace, declared, since: startedAt - 1000 }); if (found.files.length) result = { ...result, deliverables: found }; }
    catch (error) { result = { ...result, deliverableError: error.message }; }
  }
  atomicWrite(path.join(directory, 'result.json'), { ...result, requestId: job.id, completedAt: Date.now() });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runWorker(path.resolve(process.argv[2])).catch(error => { console.error(error.message); process.exitCode = 1; });
}
