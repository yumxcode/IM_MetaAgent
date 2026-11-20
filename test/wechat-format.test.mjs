import test from 'node:test';
import assert from 'node:assert/strict';
import { wechatText, taskName, noticeHead, NOTICE_HEAD, splitOptions, optionLines, expandChoice } from '../src/wechat-format.mjs';

test('markdown becomes WeChat-style plain text', () => {
  const md = [
    '## v6 策略训练', '**进展良好**，训练主线稳定：', '- 3.74 s/iter，比 v4 快 *32%*', '  - 子项 `gm task run`', '* 星号条目', '> 注意预算', '',
    '', '', '| 指标 | 值 |', '|---|---|', '| 速度 | 0.56 m/s |', '| 自碰撞 | 0 |', '', '---',
    '| 任务 | 账号 | 状态 |', '|:--|:-:|--:|', '| TASK_168 | tesokic | 废弃 |', '',
    '路径 x1_walk_prior.pt、__init__.py 和 a*b*c 不变，[文档](https://x.y)，https://a.b',
  ].join('\n');
  assert.equal(wechatText(md), [
    '▎v6 策略训练', '进展良好，训练主线稳定：', '• 3.74 s/iter，比 v4 快 32%', '  • 子项 gm task run', '• 星号条目', '｜注意预算', '',
    '• 速度：0.56 m/s', '• 自碰撞：0', '',
    '• TASK_168｜账号：tesokic，状态：废弃', '',
    '路径 x1_walk_prior.pt、__init__.py 和 a*b*c 不变，文档（https://x.y），https://a.b',
  ].join('\n'));
});

test('points run together on one line get a line each', () => {
  assert.equal(wechatText('G1 数据门 ✅（昨晚完成） • 废除错误门已写入 • 步频 0.78 Hz 入带\n普通 A•B 不拆'),
    'G1 数据门 ✅（昨晚完成）\n• 废除错误门已写入\n• 步频 0.78 Hz 入带\n普通 A•B 不拆');
});

test('code fences lose their markers but their content is untouched', () => {
  assert.equal(wechatText('运行：\n```bash\ngm task run **--id** X\n| a | b |\n```\n完成'), '运行：\ngm task run **--id** X\n| a | b |\n完成');
});

test('plain text and notice headers pass unchanged', () => {
  for (const text of ['❓ A5 待决策 · X1 SMP 训练\n\n选哪条？\n① 甲\n② 乙', '【A1·结果】本次执行已返回', '1. 第一\n2. 第二', '价格 3*4=12，比例 50%']) assert.equal(wechatText(text), text);
  assert.equal(wechatText(''), '');
});

test('decision options are split into numbered lines and a number reply is spelled out', () => {
  const q = 'SMP 线已阻断：下一步选哪条——(a) 转向 AMP v76 守卫奖励定向修复（存量最好 0.87 m/s）；(b) 授权新数据路线继续 SMP；(c) 接受 0.56 m/s 滑行的证伪结论收束交付？';
  const { question, options } = splitOptions(q);
  assert.equal(question, 'SMP 线已阻断：下一步选哪条？');
  assert.deepEqual(optionLines(options), ['① 转向 AMP v76 守卫奖励定向修复（存量最好 0.87 m/s）', '② 授权新数据路线继续 SMP', '③ 接受 0.56 m/s 滑行的证伪结论收束交付']);
  assert.deepEqual(splitOptions('用哪个？（1）staging；（2）prod').options, ['staging', 'prod']);
  assert.deepEqual(splitOptions('部署到 staging 还是 prod？'), { question: '部署到 staging 还是 prod？', options: [] });
  assert.deepEqual(splitOptions('只有 (a) 一个').options, [], 'one option is not a list');
  assert.deepEqual(splitOptions('乱序 (b) x (a) y').options, [], 'markers must run in order');
  for (const reply of ['2', '②', '选2', '2号', ' 2。']) assert.equal(expandChoice(reply, options), '选 ②：授权新数据路线继续 SMP', reply);
  assert.equal(expandChoice('4', options), '4', 'no such option');
  assert.equal(expandChoice('2 但先跑完 v6', options), '2 但先跑完 v6', 'anything more than a number is the user\'s own words');
  assert.equal(expandChoice('1', []), '1');
});

test('task names are short: title first, else the goal up to its first clause', () => {
  assert.equal(taskName({ title: 'X1 SMP 训练', goal: '很长' }), 'X1 SMP 训练');
  assert.equal(taskName({ goal: 'X1 29DOF SMP 训练：实现 1 m/s、1-2 Hz/足低步频正常步幅行走。' }), 'X1 29DOF SMP 训练');
  assert.equal(taskName({ goal: '\n修复登录失败的问题\n细节' }), '修复登录失败的问题');
  assert.equal(taskName({ goal: 'Refactor the authentication middleware and session storage layer' }), 'Refactor the…');
  assert.equal(taskName({}), '');
  assert.equal(noticeHead('❓', 'A5', '待决策', 'X1'), '❓ A5 待决策 · X1');
  assert.equal(noticeHead('⏰', 'R1', '提醒'), '⏰ R1 提醒');
  assert.equal(NOTICE_HEAD.exec('[引用: ⏸️ A12 已挂起 · X1（约 50 分钟后自动继续）]')[1], 'A12');
  assert.equal(NOTICE_HEAD.exec('📝 P3 待确认 · 交给 A5 的补充')[1], 'P3');
  assert.equal(NOTICE_HEAD.exec('普通的 A5 文本'), null);
});
