/**
 * Unfinished work (phase 1 of the open-items ledger, docs: 待办与工作展板方案).
 *
 * A chat turn that ends abnormally — time limit, bot restart, assistant error,
 * turn or budget cap — becomes a follow-up item `F#` owned by the assistant.
 * IM tells the user in one structured notice what happened and waits: the
 * user replies "继续" to resume (never retried automatically, because the cut
 * turn may already have started paid or slow outside work) or "不用了" to drop it.
 *
 * Pure helpers only. PersonalAgent keeps the items in their own collection,
 * `state.followups` (F#, separate from the user's todos), and applies every
 * change inside its single writer; nothing here touches state or disk.
 */
import { formatLocal } from './schedules.mjs';
import { noticeHead, ICONS, taskName } from './wechat-format.mjs';

const DAY = 24 * 60 * 60 * 1000;
/** Open follow-ups an owner can have; registering one more retires the oldest. */
export const MAX_OPEN_FOLLOWUPS = 10;
/** An interrupted item nobody resumed is closed after this long. */
export const FOLLOWUP_TTL_MS = 3 * DAY;
/** Closed items are kept this long (so "继续" on a just-closed item gets a clear answer), then deleted. */
export const CLOSED_KEEP_MS = DAY;
/** What the abnormal-end handler may still send from the chat workspace: pictures and videos only. */
export const MEDIA_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.mp4', '.mov']);

/**
 * Turn outcomes that mean "cut off before finishing". A turn that ran to its
 * end with a failure the assistant reported itself is an answer, not unfinished
 * work; user cancellation is the user's choice.
 */
const ABNORMAL = new Set(['timeout', 'interrupted', 'error', 'serve_error', 'error_max_turns', 'error_max_budget',
  'error_max_output_tokens', 'error_during_execution', 'no_result', 'event_handler_failed', 'spawn_failed',
  'execution_unknown', 'corrupt_execution_claim', 'output_limit']);
/** Outcomes whose result text is IM's own canned message, not the assistant's progress. */
const CANNED = new Set(['interrupted', 'error', 'serve_error', 'spawn_failed', 'execution_unknown', 'corrupt_execution_claim']);

export const isAbnormalEnd = result => Boolean(result) && result.ok !== true && ABNORMAL.has(result.subtype);
export const isOpenFollowup = item => item?.kind === 'followup' && item.status === 'interrupted';

const chars = text => Array.from(String(text ?? ''));
/** The end of a text (where the latest progress is), at most `max` characters. */
export function tail(text, max) {
  const all = chars(String(text ?? '').trim());
  return all.length > max ? `…${all.slice(-max).join('')}` : all.join('');
}
const head = (text, max) => { const all = chars(String(text ?? '').trim()); return all.length > max ? `${all.slice(0, max).join('')}…` : all.join(''); };
const oneLine = text => String(text ?? '').replace(/\s+/g, ' ').trim();

/**
 * Deterministic replies to an unfinished-work notice. A bare word applies to
 * the latest notice only (PersonalAgent checks that); "继续 F3" names the item.
 */
export function followupOp(text) {
  const raw = String(text || '').trim();
  let m = /^(?:继续|接着做|继续做)(?:\s*(F\d+))?[。.!！]?$/i.exec(raw);
  if (m) return { op: 'continue', ...(m[1] ? { id: m[1].toUpperCase() } : {}) };
  m = /^(?:完成|做完了?)\s*(F\d+)[。.!！]?$/i.exec(raw);
  if (m) return { op: 'done', id: m[1].toUpperCase() };
  m = /^(?:(?:不用了|算了|不要了?|放弃)(?:\s*(F\d+))?|(?:关闭|放弃|删除?)\s*(F\d+))[。.!！]?$/i.exec(raw);
  if (m) return { op: 'drop', ...(m[1] || m[2] ? { id: (m[1] || m[2]).toUpperCase() } : {}) };
  return null;
}

/** Why the turn stopped, in words. */
export function reasonText(subtype, { timeoutMs, error } = {}) {
  const minutes = timeoutMs > 0 ? Math.max(1, Math.round(timeoutMs / 60000)) : null;
  switch (subtype) {
    case 'timeout': return `超过${minutes ? ` ${minutes} 分钟的` : ''}单轮时限，已终止`;
    case 'interrupted': return '机器人重启，这一轮被中断';
    case 'error_max_turns': return '达到单轮最大步数';
    case 'error_max_budget': return '达到单轮预算上限';
    case 'error_max_output_tokens': return '模型单次输出达到上限';
    default: return `助理执行出错（${subtype}${error ? `：${head(oneLine(error), 120)}` : ''}）`;
  }
}

/** What the user asked for in the cut-off turn, as the resume prompt and notices quote it. */
export function requestOf(item) {
  const route = item?.route || {}, msg = item?.msg || {};
  let text = route.action === 'auto' ? `/auto ${route.prompt || ''}` : (route.prompt ?? msg.commandText ?? msg.text ?? '');
  if (msg.fileName) text += `\n（附件：${head(msg.fileName, 120)}）`;
  if (route.quoted) text += `\n（引用的消息：${head(oneLine(route.quoted), 300)}）`;
  return head(text, 2000);
}

/** Short name for notice headers: the request's first line up to its first clause. */
export const followupName = item => taskName({ goal: item?.request || '' });

/** The progress text worth keeping from a cut-off turn (empty when the text is IM's own message). */
export const progressOf = result => (CANNED.has(result?.subtype) ? '' : tail(result?.text || '', 1500));

/** "⚠️ F3 没做完 · …": what happened, what was sent, how to go on. */
export function followupNotice(item, { reason, sent = [], skipped = [], notes = [] } = {}) {
  const lines = [noticeHead(ICONS.warn, item.id, '没做完', followupName(item))];
  const count = item.interruptions?.length || 1;
  lines.push(`原因：${reason}${count > 1 ? `（第 ${count} 次中断）` : ''}`);
  const progress = oneLine(item.lastText);
  if (progress) lines.push(`最后进展：${tail(progress, 200)}`);
  if (sent.length) lines.push(`已发出：${sent.join('、')}`);
  if (skipped.length) lines.push(`未发出（数量或大小超限）：${skipped.slice(0, 5).join('、')}`);
  lines.push('回复“继续”接着做；不需要了回复“不用了”。');
  return [...lines, ...(notes.length ? ['', ...notes] : [])].join('\n');
}

/**
 * The resume request. It carries its own context — the original request, the
 * last progress and what was already sent — instead of relying on the session
 * history, which may not hold a turn that was killed.
 */
export function resumePrompt(item, now) {
  const last = item.interruptions?.at(-1) || {};
  const started = last.startedAt ? `${formatLocal(last.startedAt, now)} 开始的` : '';
  return [
    `[续做 ${item.id}：用户回复“继续”，下面是 IM 记录的上下文]`,
    `上一轮（${started}）${last.reason || '被中断'}，没有做完。`,
    `原请求：\n${item.request || '（未记录）'}`,
    `终止前你最后的输出（尾部）：\n${item.lastText || '（无）'}`,
    ...(item.sent?.length ? [`已经发给用户的文件：${item.sent.join('、')}`] : []),
    '先核实已经完成的部分（已下载或生成的文件、已启动的外部任务及其状态），不要重复创建付费或耗时的外部任务，然后接着完成剩下的部分。需要等待外部任务时不要在本轮长时间轮询，告诉用户任务编号和大约多久能好即可。',
  ].join('\n');
}

/** One line per open item for the assistant's context and the board. */
export function followupLine(item, now) {
  const last = item.interruptions?.at(-1) || {};
  return `${item.id}（${formatLocal(last.at || item.createdAt, now)}，${last.reason || '中断'}）：${head(oneLine(item.request), 150)}`;
}
