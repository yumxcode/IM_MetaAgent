/**
 * WeChat-style plain text for everything IM sends, and the shared shape of the
 * notices IM writes itself.
 *
 * WeChat shows message text as typed: `**bold**`, `## heading` and Markdown
 * tables arrive as literal symbols. Asking the model not to write Markdown is
 * not enough, so every outgoing text is converted here, deterministically:
 *
 *   ## 标题         → ▎标题
 *   **重点**        → 重点
 *   - 条目 / * 条目  → • 条目（缩进保留）
 *   > 引用          → ｜引用
 *   | 表格 |        → • 名称：值（每行一条）
 *   [文字](链接)     → 文字（链接）
 *   ``` 代码块 ```   → 去掉围栏，内容原样
 *   `代码`          → 代码
 *   --- / ***       → 空行
 *
 * Text inside code fences is never touched. Notice markers (【A1·结果】, the
 * icon headers below) contain none of these constructs and pass unchanged.
 */

const FENCE = /^\s*(```|~~~)/;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const TABLE_ROW = /^\s*\|.*\|\s*$/;
const TABLE_SEP = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

const cells = line => line.trim().replace(/^\||\|$/g, '').split('|').map(cell => inline(cell.trim()));

function inline(text) {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '')                                       // images
    .replace(/\[([^\]]+)\]\((\S+?)\)/g, (_, label, url) => label === url ? url : `${label}（${url}）`)
    .replace(/\*\*([^*\n]+?)\*\*/g, '$1')                                         // bold (never __x__: __init__.py)
    .replace(/~~([^~\n]+?)~~/g, '$1')                                              // strike
    .replace(/(^|[^\w*])\*([^*\s][^*\n]*?)\*(?![\w*])/g, '$1$2')                   // *italic*, never bullets or a*b
    .replace(/`([^`\n]+)`/g, '$1');                                                // inline code
}

function table(rows) {
  const parsed = rows.filter(row => !TABLE_SEP.test(row)).map(cells);
  const header = rows.length > 1 && TABLE_SEP.test(rows[1]) ? parsed.shift() : null;
  return parsed.map(row => {
    if (row.length === 1) return `• ${row[0]}`;
    if (row.length === 2) return `• ${row[0]}：${row[1]}`;
    const rest = row.slice(1).map((value, i) => header?.[i + 1] ? `${header[i + 1]}：${value}` : value).filter(Boolean);
    return `• ${row[0]}${rest.length ? `｜${rest.join('，')}` : ''}`;
  });
}

/** Markdown → WeChat-style plain text (see the table above). */
export function wechatText(text) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fenceMark = FENCE.exec(line)?.[1];
    if (fence) { if (fenceMark === fence) fence = null; else out.push(line); continue; }
    if (fenceMark) { fence = fenceMark; continue; }
    if (TABLE_ROW.test(line) && (TABLE_ROW.test(lines[i + 1] || '') || TABLE_SEP.test(lines[i + 1] || ''))) {
      const rows = [];
      while (i < lines.length && (TABLE_ROW.test(lines[i]) || TABLE_SEP.test(lines[i]))) rows.push(lines[i++]);
      i--; out.push(...table(rows)); continue;
    }
    if (RULE.test(line)) { out.push(''); continue; }
    const heading = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) { out.push(`▎${inline(heading[1])}`); continue; }
    const quote = /^\s{0,3}>\s?(.*)$/.exec(line);
    if (quote) { out.push(`｜${inline(quote[1])}`); continue; }
    const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(line);
    if (bullet) { out.push(`${'  '.repeat(Math.min(3, Math.floor(bullet[1].replace(/\t/g, '  ').length / 2)))}• ${inline(bullet[2])}`); continue; }
    // Points run together on one line ("…完成） • 废除… • 支撑…") get a line each.
    out.push(...inline(line).replace(/\s+$/, '').split(/[ \t\u3000]+•[ \t\u3000]+/).map((part, i) => i ? `• ${part}` : part));
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+|\n+$/g, '');
}

/**
 * Short name for a task in notice headers: its title when the assistant gave
 * one, otherwise the goal's first line up to its first clause break.
 */
export function taskName(task, max = 24) {
  if (task?.title) return clipText(task.title, max);
  const first = String(task?.goal || '').split('\n').map(l => l.trim()).find(Boolean) || '';
  const cut = first.search(/[：:，,。；;（(]/);
  const head = cut >= 4 ? first.slice(0, cut) : first;
  return clipText(inline(head).trim(), max);
}
/** Clip to `max` characters, backing off to a word boundary rather than cutting a Latin word in half. */
const clipText = (text, max) => {
  const chars = Array.from(String(text));
  if (chars.length <= max) return chars.join('');
  let cut = chars.slice(0, max).join('');
  const space = cut.lastIndexOf(' ');
  if (/[A-Za-z0-9]/.test(chars[max]) && space >= Math.floor(max / 2)) cut = cut.slice(0, space);
  return `${cut.trimEnd()}…`;
};

/**
 * First line of a notice IM writes: `❓ A5 待决策 · X1 SMP 训练`. The icon names
 * the kind, the id is what quote replies route by, the name says which task.
 */
export const noticeHead = (icon, id, label, name) => `${[icon, id, label].filter(Boolean).join(' ')}${name ? ` · ${name}` : ''}`;
export const ICONS = { decide: '❓', done: '✅', parked: '⏸️', warn: '⚠️', start: '▶️', delivered: '📨', cancel: '🛑', finished: '🏁', confirm: '📝', remind: '⏰', schedule: '🔁' };

/** A quoted notice header (new style), anywhere in the quoted text: icon, id, label. */
export const NOTICE_HEAD = /(?:❓|✅|⏸️?|⚠️?|▶️?|📨|🛑|🏁|📝|⏰|🔁)\s*([APRTF]\d+)\s+(\S+)/u;

const MARKS = ['①', '②', '③', '④', '⑤', '⑥'];
/**
 * A decision question with inline options — "下一步选哪条——(a) …；(b) …；(c) …？" —
 * becomes the question plus one numbered line per option. Questions without at
 * least two lettered/numbered options are returned unchanged.
 */
export function splitOptions(question) {
  const text = String(question || '').trim();
  const marker = /[（(]\s*([a-fA-F]|[1-6])\s*[)）]\s*/g;
  const hits = [...text.matchAll(marker)];
  const expected = hits.length >= 2 && hits.every((m, i) => m[1].toLowerCase() === (/\d/.test(hits[0][1]) ? String(i + 1) : String.fromCharCode(97 + i)));
  if (!expected || hits.length > MARKS.length) return { question: text, options: [] };
  const stem = text.slice(0, hits[0].index).replace(/[——:：\s—-]+$/u, '').trim();
  const options = hits.map((m, i) => text.slice(m.index + m[0].length, hits[i + 1]?.index ?? text.length)
    .replace(/[；;，,、\s]*(还是|或者|或)?\s*$/u, '').replace(/[？?。]\s*$/u, '').trim());
  return { question: stem ? (/[？?。：:]$/u.test(stem) ? stem : `${stem}？`) : text, options };
}
export const optionLines = options => options.map((option, i) => `${MARKS[i]} ${option}`);

/** "1" / "①" / "选2" / "2号" against the options of the decision being answered → the option spelled out. */
export function expandChoice(answer, options = []) {
  const m = /^\s*(?:选\s*)?(?:([1-6])|([①②③④⑤⑥]))\s*号?\s*[。.!！]?\s*$/u.exec(String(answer || ''));
  if (!m || !options.length) return answer;
  const index = m[1] ? Number(m[1]) - 1 : MARKS.indexOf(m[2]);
  return options[index] ? `选 ${MARKS[index]}：${options[index]}` : answer;
}
