import { discoverTaskRuntime, loadOpsRuntime, runBoundedCommand } from './meta-agent-tasks.mjs';
import { resolveRuntimeCli, runtimeCliEnv } from './runtime-cli.mjs';

const READ = new Set(['human_task.list', 'human_task.events', 'human_task.inspect', 'task.inspect']);
const WRITE = new Set(['human_task.deliver', 'human_task.ack', 'human_task.complete', 'human_task.reject']);

/**
 * Public gateway only: never read or mutate runtime's private task files.
 * Uses an in-process capability caller from `@meta-agent/runtime/im` when the
 * installed runtime exports one, and falls back to `meta-agent call` CLI.
 */
export function createHumanTaskApi({ env = process.env, run, nativeLoader = loadOpsRuntime } = {}) {
  // Same CLI and config as every other route (see runtime-cli.mjs).
  const resolved = resolveRuntimeCli(env), bin = resolved.bin, childEnv = runtimeCliEnv(env, resolved);
  const exec = run || runBoundedCommand;
  let inProcess = run ? null : undefined; // undefined = not probed yet; null = CLI fallback; fn = in-process caller
  const resolveInProcess = async () => {
    if (inProcess !== undefined) return inProcess;
    try {
      const location = await discoverTaskRuntime({ bin, runtimeDir: resolved.runtimeDir, env });
      const mod = await nativeLoader(location.runtimeDir);
      const caller = typeof mod.callHumanTaskCapability === 'function' ? mod.callHumanTaskCapability
        : typeof mod.callCapability === 'function' ? mod.callCapability
          : typeof mod.createHumanTaskGateway === 'function' ? mod.createHumanTaskGateway({ env: childEnv }) : null;
      inProcess = typeof caller === 'function' ? caller : null;
    } catch { inProcess = null; }
    return inProcess;
  };
  return async (capability, input, { signal } = {}) => {
    if (!READ.has(capability) && !WRITE.has(capability)) throw new Error('Unsupported human-task capability');
    const caller = await resolveInProcess();
    if (caller) {
      const response = await caller(capability, input, { approve: WRITE.has(capability), signal, env: childEnv });
      if (!response || response.ok === false) {
        const error = new Error(response?.error?.message || '人工工单后端调用失败');
        error.code = response?.error?.code;
        throw error;
      }
      return response.data !== undefined ? response : { ok: true, data: response };
    }
    const args = ['call', capability, '--input', JSON.stringify(input)];
    if (WRITE.has(capability)) args.push('--yes');
    const result = await exec(bin, args, { env: childEnv, timeoutMs: 70_000, ...(signal ? { signal } : {}) });
    let response;
    try { response = JSON.parse(result.stdout); }
    catch { throw new Error('人工工单后端未返回 JSON；请检查 META_AGENT_CLI / META_AGENT_RUNTIME_DIR 指向的 runtime（需要支持 human_task.*，建议 >= 0.12.1）。'); }
    if (!response.ok || result.code !== 0) {
      const error = new Error(response.error?.message || '人工工单后端调用失败');
      error.code = response.error?.code;
      throw error;
    }
    return response;
  };
}
