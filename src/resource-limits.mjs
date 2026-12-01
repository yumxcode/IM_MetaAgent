// The account-wide ledger is written through DurableStore before starting work.
// A missing/unknown receipt keeps its whole reservation charged to the admission day.
export const DEFAULT_QUEUE_LIMIT = 100;
export const DEFAULT_DAILY_BUDGET = 30;
// Auto runs are managed by the runtime and timer park; IM does not impose a wall-clock cutoff by default.
export const DEFAULT_AUTO_TIMEOUT = 0;
const dayOf = now => new Date(now).toISOString().slice(0, 10);

const localTasks = /^(?:im|我的工作|list|列表|budget|额度|提醒|定时|reminders?|schedules?|inspect\s+A\d+|cancel\s+[AR]\d+|取消\s+R\d+|resend\s+A\d+|project(?:\s.*)?)$/i;
export function modelRequest(route) {
  if (route?.action === 'tasks') return !localTasks.test((route.prompt || '').trim());
  return route?.action === 'auto' || (route?.action === 'talk' && route.prompt !== '--clear');
}

export function runAllowance(cfg, kind) {
  const talk = cfg.talkMaxBudgetUsd ?? cfg.autoMaxBudgetUsd;
  const explicit = { talk, scheduled: talk, auto: cfg.autoMaxBudgetUsd, tasks: cfg.opsMaxBudgetUsd }[kind];
  if (!cfg.dailyBudgetUsd) return explicit;
  return Math.min(explicit || Math.min(5, cfg.dailyBudgetUsd / 4), cfg.dailyBudgetUsd);
}

export function budgetUsed(state, now) {
  return state.dailySpend?.day === dayOf(now) ? state.dailySpend.used : 0;
}

export function reserveBudget(state, cfg, kind, now, { fixed = false } = {}) {
  if (!cfg.dailyBudgetUsd || kind === 'clone') return null;
  const used = budgetUsed(state, now);
  const remaining = Math.floor((cfg.dailyBudgetUsd - used + 1e-10) * 1e6) / 1e6;
  const cap = runAllowance(cfg, kind);
  // A resident process has one startup ceiling. A CLI job can use a smaller remainder.
  if (remaining <= 0 || (fixed && remaining < cap)) {
    const error = new Error('今日模型额度不足（含运行中预留）；/tasks budget 查看，UTC 零点刷新。');
    error.code = 'IM_BUDGET_EXHAUSTED';
    throw error;
  }
  const amount = Math.min(cap, remaining), day = dayOf(now);
  state.dailySpend = { day, used: used + amount };
  return { day, amount };
}

export function settleBudget(state, ticket, cost) {
  if (!ticket || state.dailySpend?.day !== ticket.day || !Number.isFinite(cost) || cost < 0) return;
  state.dailySpend.used = Math.max(0, state.dailySpend.used - ticket.amount + cost);
}
