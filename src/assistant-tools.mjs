import { reserveBudget, settleBudget } from './resource-limits.mjs';
/**
 * Tools the resident assistant calls back into IM for (declared to
 * `meta-agent serve --host-tools`). IM runs them with its own authority and
 * validates every input; nothing here trusts the model:
 *  - folders: only inside IM_WORKSPACE_ROOTS, metadata reads only;
 *  - work: task_propose only *proposes* — IM sends the confirmation card and
 *    starts the task when the user replies, never on the model's word;
 *  - reminders, decisions, steering and cancelling reuse the bot's own checks.
 */
import { listWorkspaces, peekWorkspace } from './workspaces.mjs';
import { planSchedule } from './schedules.mjs';
import { createTasksAgenticConsole } from './tasks-agentic.mjs';

const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const str = description => ({ type: 'string', description });

export const ASSISTANT_TOOL_SPECS = [
  { name: 'workspace_search', readOnly: true, description: '在用户允许的电脑文件夹（IM_WORKSPACE_ROOTS）中，按用户意图查找可能的工作目录。返回候选文件夹的路径、名称、README 摘要、git 信息和以前在这里做过的任务。query 写用户描述的项目特征（可为空，返回最近使用/修改的文件夹）。',
    inputSchema: obj({ query: str('用户描述的项目或文件夹特征，例如“微信机器人项目”“上个月的投标资料”') }) },
  { name: 'workspace_list', readOnly: true, description: '浏览允许范围内的文件夹：不传 path 列出各根目录及其一级子文件夹；传 path 列出该文件夹下的子文件夹（含 git 分支、修改日期）。',
    inputSchema: obj({ path: str('要浏览的文件夹，绝对路径或 ~/ 开头') }) },
  { name: 'workspace_peek', readOnly: true, description: '查看某个文件夹的详细信息：README 摘要、package/pyproject 信息、git 分支与未提交改动数、最近提交和两层目录结构。用于确认是不是用户说的那个项目。',
    inputSchema: obj({ path: str('文件夹路径，绝对路径或 ~/ 开头') }, ['path']) },
  { name: 'task_propose', description: '提议启动一个工作任务（auto，长时间多步骤的工程工作）。IM 会给用户发送带编号的确认消息，用户回复“确认”后才会创建文件夹（如需要）并开工；你不能替用户确认，也不要说任务已经开始。新的提议会取代该用户尚未确认的旧提议。目录三选一：workspace（已有文件夹）、create（新建文件夹）、都不填（任务专用的独立空目录）。',
    inputSchema: obj({
      goal: str('交给工作任务的完整目标，写清楚要做什么、交付什么'),
      title: str('任务短名，不超过 12 个字（如“X1 SMP 训练”），用在通知标题里'),
      workspace: str('已有的工作文件夹，绝对路径或 ~/ 开头'),
      create: obj({ parent: str('在哪个文件夹下新建'), name: str('新文件夹名') }, ['parent', 'name']),
      alternatives: { type: 'array', items: { type: 'string' }, maxItems: 3, description: '其他候选文件夹（用户可回复编号改选）' },
      reason: str('为什么选这个目录（一句话，展示给用户）'),
      sapiens: { type: 'boolean', description: '按任务描述判断：执行中很可能需要用户本人到现场或亲手配合（操作设备、拍照录像、提供只有用户手上有的资料）时为 true，用 sapiens 模式（任务执行中自己决定何时给用户发人工工单）；在电脑上就能完成的不填。只需要用户拍板的决定不算。模式写在确认卡片上，由用户同意或改。' },
    }, ['goal']), timeoutMs: 30000 },
  { name: 'task_status', readOnly: true, description: '查询用户的工作任务。不传 task 列出全部任务（编号、状态、目标、目录）；传 task（如 A3）返回详情、最近结果和待决策问题。',
    inputSchema: obj({ task: str('任务编号，如 A3') }) },
  { name: 'task_steer', description: '提议把一段补充要求交给已有的工作任务。不会直接交付：IM 先把原文以确认卡片发给用户，用户回复“确认”后才交给任务（运行中的任务在下一步读到，挂起的任务立即恢复执行）。只在用户要求改变或补充做法时调用；用户只是询问进度时用 task_status 回答，发现问题就向用户说明，不要提议补充。',
    inputSchema: obj({ task: str('任务编号，如 A3'), text: str('要交给任务的补充要求（原文会展示给用户确认）') }, ['task', 'text']) },
  { name: 'task_decide', description: '提议把用户对待决策问题的回答交给对应任务。不会直接交付：IM 先把原文以确认卡片发给用户，用户回复“确认”后才交给任务，任务随即恢复执行。只有用户明确给出决定时才调用。',
    inputSchema: obj({ task: str('任务编号，如 A3'), answer: str('用户的决定，尽量保留原话') }, ['task', 'answer']) },
  { name: 'task_cancel', description: '取消工作任务当前排队或正在执行的一轮（任务记录和上下文保留，之后可继续）。只有用户明确要求时才调用。',
    inputSchema: obj({ task: str('任务编号，如 A3') }, ['task']) },
  { name: 'reminder_create', description: '创建提醒或定时任务。只有用户明确要求时才调用；时间不明确先问。at 与 cron 二选一。kind=remind 到点发提醒；kind=talk 到点把 text 作为指令交给助理执行并发送结果。',
    inputSchema: obj({ text: str('提醒内容，或定时执行的指令'), at: str('一次性时间，"YYYY-MM-DD HH:mm"（用户时区）'), cron: str('重复规则，5 段 cron，如 "0 8 * * 1-5"'), kind: { type: 'string', enum: ['remind', 'talk'] } }, ['text']) },
  { name: 'followup_close', feature: 'followups', description: '关闭一件 IM 记录的“没做完的事”（F 编号，见上下文 [没做完的事]）。只在本轮已经把它做完、或用户表示不需要了时调用；用户回复“继续”时 IM 会自己续做，不要为此调用。',
    inputSchema: obj({ id: str('事项编号，如 F3'), reason: { type: 'string', enum: ['done', 'dropped'], description: 'done=已做完；dropped=用户不需要了' } }, ['id', 'reason']) },
  { name: 'todo_create', feature: 'todos', description: '把用户自己要做的事记进待办（IM 保存，上下文 [你的待办] 是当前清单）。每条待办必须有对象、日期、内容：对象没提到别人就是“自己”（不填即可）；日期确定不了不要编、不要填，IM 会暂存为草稿，你问用户后用 todo_update 补上。用户明确要记的直接记；从对话里听出用户要做、但没说要记的事，设 inferred=true，放进待整理由用户确认。闲聊、抱怨、你自己要做的事、清单里已有的事不要记。',
    inputSchema: obj({ title: str('要做的事，一句话，以动作开头，如“发报价”'),
      target: str('对象：这件事涉及的人、单位或项目，如“老王”“A 客户”“IM 项目”；没提到别人就不填，IM 记为“自己”'),
      due: str('日期：什么时候前完成，按消息开头的当前时间换算成 "YYYY-MM-DD" 或 "YYYY-MM-DD HH:mm"；确定不了就不填'),
      waiting_on: str('这件事在等谁（如“小李回复”），没有就不填'), notes: str('补充说明（可选）'),
      inferred: { type: 'boolean', description: 'true=从对话里听出来的，放进待整理等用户确认；用户明确要记的不要设' } }, ['title']) },
  { name: 'todo_update', feature: 'todos', description: '按用户的话修改一条待办或草稿：内容、对象、日期、在等谁（"" 表示不再等待）、备注。只改用户要求改的字段；草稿补全对象和日期后 IM 自动记进待办。已记下的待办，对象和日期只能改、不能清空。',
    inputSchema: obj({ id: str('编号，如 T5'), title: str('新的内容'), target: str('对象：涉及的人、单位或项目'), due: str('日期，"YYYY-MM-DD" 或 "YYYY-MM-DD HH:mm"'),
      waiting_on: str('在等谁，"" 表示不再等待'), notes: str('新的备注，"" 清空') }, ['id']) },
  { name: 'todo_close', feature: 'todos', description: '用户说某件待办做完了（done）或不要了（dropped）时调用。拿不准是哪一条先问。',
    inputSchema: obj({ id: str('待办编号，如 T5'), reason: { type: 'string', enum: ['done', 'dropped'], description: 'done=做完了；dropped=不要了' } }, ['id', 'reason']) },
  { name: 'todo_triage', feature: 'todos', description: '用户对待整理的事项表态时调用：accept 收进待办，drop 删除。',
    inputSchema: obj({ accept: { type: 'array', items: { type: 'string' }, description: '收进待办的编号' }, drop: { type: 'array', items: { type: 'string' }, description: '删除的编号' } }) },
  { name: 'todo_list', feature: 'todos', readOnly: true, description: '列出用户的全部待办（逾期、今天、接下来、等别人、待整理）。上下文里的清单最多 15 条，需要完整清单时调用。', inputSchema: obj({}) },
  { name: 'reminder_list', readOnly: true, description: '列出用户当前有效的提醒和定时任务。', inputSchema: obj({}) },
  { name: 'reminder_cancel', description: '取消一个提醒或定时任务。', inputSchema: obj({ id: str('提醒编号，如 R3') }, ['id']) },
  { name: 'human_open', description: '用户想查看或填写人工工单时调用：不传 ticket 发送待办列表；传 ticket（如 H1）进入该工单的逐项填写（之后用户的消息直接作为字段值，直到提交或“退出填写”）。',
    inputSchema: obj({ ticket: str('工单编号，如 H1') }) },
  { name: 'ops_query', description: '查询或运维 runtime 后台任务（非微信创建的任务、调度器状态等），由任务运维控制台回答。耗时较长，仅在用户问后台任务时使用。',
    inputSchema: obj({ question: str('用户的运维问题') }, ['question']), timeoutMs: 330000 },
];

const ok = content => ({ content: typeof content === 'string' ? content : JSON.stringify(content, null, 1), isError: false });
const fail = message => ({ content: message, isError: true });
const taskId = value => { const m = /^A\d+$/i.exec(String(value || '').trim()); if (!m) throw new Error('任务编号格式应为 A1'); return m[0].toUpperCase(); };

export function createAssistantTools(agent) {
  const roots = () => agent.cfg.workspaceRoots || [];
  const handlers = {
    async workspace_search({ query = '' }, ctx) {
      if (!roots().length) return fail('未配置 IM_WORKSPACE_ROOTS：无法访问电脑上的文件夹，只能使用任务专用的独立目录（task_propose 不填目录）。');
      const used = new Map();
      for (const task of Object.values(agent.store.state.tasks)) {
        if (task.owner !== ctx.owner) continue;
        used.set(task.workspace, [...(used.get(task.workspace) || []), task.goal.slice(0, 80)]);
      }
      const last = agent.store.state.lastWorkspace?.[ctx.owner];
      const results = agent.catalog.search(query, { used });
      return ok({ ...(last ? { lastUsed: agent.display(last) } : {}), results, ...(results.length ? {} : { hint: '没有匹配项，可用 workspace_list 浏览，或提议新建文件夹' }) });
    },
    async workspace_list({ path }) { return ok(listWorkspaces(roots(), path)); },
    async workspace_peek({ path }) { return ok(await peekWorkspace(roots(), path)); },
    async task_propose(input, ctx) {
      const proposal = await agent.createProposal(ctx, input);
      const how = proposal.mode === 'sapiens' ? '模式 sapiens' : input.sapiens === true ? '模式 auto：人工工单未开启' : '模式 auto';
      return ok(`已向用户发送确认消息 ${proposal.id}（${how}），等待用户回复“确认”。在用户确认前任务不会开始；不要声称已经开始。`);
    },
    async task_status({ task }, ctx) { return ok(agent.taskSummary(ctx.owner, task ? taskId(task) : null)); },
    async task_steer({ task, text }, ctx) { return ok(agent.proposeDelivery(ctx, taskId(task), String(text || '').trim(), 'steer')); },
    async task_decide({ task, answer }, ctx) { return ok(agent.proposeDelivery(ctx, taskId(task), String(answer || '').trim(), 'decide')); },
    async task_cancel({ task }, ctx) { return ok(agent.runTool(ctx, state => agent.cancelTask(state, ctx.owner, taskId(task), ctx.msg, `${ctx.key}:cancel`))); },
    async reminder_create({ text, at, cron, kind = 'remind' }, ctx) {
      const timeZone = agent.timeZoneOf(ctx.owner);
      const plan = planSchedule({ text, at, cron, kind }, agent.now(), { timeZone });
      const lines = agent.runTool(ctx, state => agent.applyScheduleOps(state, ctx.owner, ctx.origin, [{ type: 'create', ...plan, timeZone }]));
      agent.noteTurn(ctx.executionId, lines);
      return /未生效/.test(lines.join('')) ? fail(lines.join('\n')) : ok(lines.join('\n'));
    },
    async followup_close({ id, reason }, ctx) {
      if (!agent.followupsOn?.()) return fail('未开启未完成事项记录（IM_FOLLOWUP_ENABLED）。');
      const tid = String(id || '').trim().toUpperCase();
      if (!/^F\d+$/.test(tid)) return fail('编号格式应为 F3');
      return ok(agent.closeFollowup(ctx.owner, tid, reason));
    },
    async todo_create(input, ctx) { return agent.todosOn?.() ? ok(agent.toolTodoCreate(ctx, input)) : fail('未开启待办（IM_TODO_ENABLED）。'); },
    async todo_update(input, ctx) { return agent.todosOn?.() ? ok(agent.toolTodoUpdate(ctx, input)) : fail('未开启待办（IM_TODO_ENABLED）。'); },
    async todo_close(input, ctx) { return agent.todosOn?.() ? ok(agent.toolTodoClose(ctx, input)) : fail('未开启待办（IM_TODO_ENABLED）。'); },
    async todo_triage(input, ctx) { return agent.todosOn?.() ? ok(agent.toolTodoTriage(ctx, input)) : fail('未开启待办（IM_TODO_ENABLED）。'); },
    async todo_list(_input, ctx) { return agent.todosOn?.() ? ok(agent.todoListFor(ctx.owner)) : fail('未开启待办（IM_TODO_ENABLED）。'); },
    async reminder_list(_input, ctx) { return ok(agent.listSchedules(ctx.owner)); },
    async reminder_cancel({ id }, ctx) {
      const lines = agent.runTool(ctx, state => agent.applyScheduleOps(state, ctx.owner, ctx.origin, [{ type: 'cancel', id: String(id || '').trim().toUpperCase() }]));
      agent.noteTurn(ctx.executionId, lines);
      return /未生效/.test(lines.join('')) ? fail(lines.join('\n')) : ok(lines.join('\n'));
    },
    async human_open({ ticket }, ctx) {
      if (!agent.human) return fail('人工工单未开启（META_AGENT_HUMAN_ENABLED=true）。');
      const id = ticket ? String(ticket).trim() : '';
      if (id && !/^(?:H\d+|ht-[0-9a-f]{16})$/i.test(id)) return fail('工单编号格式应为 H1');
      await agent.human.handleInMode({ ...ctx.msg, messageId: `${ctx.key}:human` }, id ? `${id} 填写` : 'help');
      return ok(id ? `已把 ${id} 的填写表单直接发给用户（含全部字段、选项和回复方式），之后用户的消息会直接作为字段值。不要复述字段、选项或填写规则；无需再补充说明，最多一句很短的确认。` : '已把待办工单列表发给用户，不要再复述列表。');
    },
    async ops_query({ question }, ctx) {
      const settings = agent.adapter.settings('tasks');
      const ticket = agent.runTool(ctx, state => reserveBudget(state, agent.cfg, 'tasks', agent.now()));
      let costUsd, console_;
      try {
        console_ = createTasksAgenticConsole({ env: agent.adapter.env, opsRoot: agent.opsRoot(ctx.owner, 'assistant'),
          additionalBudgetUsd: ticket?.amount, onCost: cost => { costUsd = cost; },
          bin: settings.bin, profile: settings.profile, runtimeDir: settings.runtimeDir });
        return ok(await console_.turn(String(question || ''), { signal: ctx.signal }));
      } finally {
        if (ticket && !agent.stopped) agent.runTool(ctx, state => settleBudget(state, ticket, costUsd));
        await console_?.close();
      }
    },
  };
  return {
    specs: ASSISTANT_TOOL_SPECS.filter(spec => !spec.feature || agent.featureOn?.(spec.feature)).map(({ name, description, inputSchema, readOnly, timeoutMs }) => ({ name, description, inputSchema, ...(readOnly ? { readOnly } : {}), ...(timeoutMs !== undefined ? { timeoutMs } : {}) })),
    async call(name, input, meta) {
      const handler = handlers[name];
      if (!handler) return fail(`未知工具 ${name}`);
      let ctx;
      try { ctx = agent.toolContext(meta); }
      catch (error) { return fail(error.message); }
      try { return await handler(input || {}, ctx); }
      catch (error) { return fail(error.message); }
    },
  };
}
