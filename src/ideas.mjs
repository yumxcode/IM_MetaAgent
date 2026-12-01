/** Explicit notebook commands. Ordinary conversation about an idea still goes to chat. */
export function ideaCommand(text) {
  const raw = text.trim();
  const slash = /^\/idea(?=$|\s|[:：])/i.exec(raw);
  if (slash) {
    const arg = raw.slice(slash[0].length).trim();
    if (!arg) return { op: 'list', page: 1 };
    const list = /^(?:list|列表)(?:\s+(\d+))?$/i.exec(arg);
    if (list) return { op: 'list', page: Number(list[1] || 1) };
    const del = /^(?:delete\s+|删除\s*)(I\d+)$/i.exec(arg);
    if (del) return { op: 'delete', id: del[1].toUpperCase() };
    if (/^(?:delete|list|列表|删除)(?:\s|$)/i.test(arg)) return { op: 'help' };
    const body = arg.replace(/^[:：]\s*/, '').trim();
    return body ? { op: 'add', body } : { op: 'help' };
  }

  const list = /^(?:查看|看看|列出|调出)?\s*(?:我的)?\s*(?:想法本|想法列表|idea\s*(?:记录本|列表))(?:\s+第?(\d+)页?)?$/i.exec(raw);
  if (list) return { op: 'list', page: Number(list[1] || 1) };
  if (/^(?:(?:查看|看看|列出|调出)\s*(?:我的?|已记录的|已记的)?|我的)\s*(?:想法|ideas?)$/i.test(raw)) return { op: 'list', page: 1 };

  const del = /^(?:删除|删掉|删)\s*(?:想法|idea)?\s*(I\d+)$/i.exec(raw);
  if (del) return { op: 'delete', id: del[1].toUpperCase() };

  const add = /^(?:(?:帮我)?(?:记录|记下|记)(?:一下)?\s*(?:一个|个|一条|条)?\s*(?:想法|idea)(?=$|\s|[:：,，])\s*[:：,，]?|(?:想法|idea)\s*[:：])\s*([\s\S]*)$/i.exec(raw);
  if (!add) return null;
  return add[1] ? { op: 'add', body: add[1] } : { op: 'help' };
}

const PAGE_SIZE = 10;
const USAGE = '发“记个想法：内容”保存，发“想法本”查看，发“删除想法 I1”删除指定记录。';

/** Apply inside the inbox transaction, so the change and its reply commit together. */
export function applyIdeaCommand(state, owner, command, now) {
  if (command.op === 'add') {
    state.ideas ??= {};
    state.nextIdea ??= 1;
    const id = `I${state.nextIdea++}`;
    state.ideas[id] = { id, owner, body: command.body, createdAt: now };
    return `已记下想法 ${id}。发“想法本”可以查看。`;
  }
  if (command.op === 'delete') {
    const idea = state.ideas?.[command.id];
    if (idea?.owner !== owner) return `你的想法本里没有 ${command.id}。`;
    delete state.ideas[command.id];
    return `已删除想法 ${command.id}。`;
  }
  if (command.op !== 'list') return USAGE;
  const ideas = Object.values(state.ideas || {}).filter(i => i.owner === owner).reverse();
  if (!ideas.length) return '想法本还是空的。发“记个想法：内容”记下第一条。';
  const pages = Math.ceil(ideas.length / PAGE_SIZE), page = command.page;
  if (!Number.isSafeInteger(page) || page < 1 || page > pages) return `想法本共 ${pages} 页。发“想法本 1”查看第一页。`;
  const entries = ideas.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  const footer = page < pages ? `下一页发“想法本 ${page + 1}”。` : `删除某条可发“删除想法 ${entries[0].id}”。`;
  return [`想法本 · 共 ${ideas.length} 条（${page}/${pages}）`, ...entries.map(i => `${i.id} · ${i.body}`), footer].join('\n\n');
}
