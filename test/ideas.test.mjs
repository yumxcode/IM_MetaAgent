import test from 'node:test';
import assert from 'node:assert/strict';
import { applyIdeaCommand, ideaCommand } from '../src/ideas.mjs';

test('empty and malformed commands give instructions and ordinary discussion stays in chat', () => {
  for (const text of ['记个想法：', '/idea delete', '/idea delete I1 I2']) assert.equal(ideaCommand(text).op, 'help');
  for (const text of ['我有个想法，聊一下', '帮我评价这个 idea', '/ideal', '记录想法很重要']) assert.equal(ideaCommand(text), null);
  const body = '当Mate agent数据reviewer之后，可以加一个搜索优化机制，让agent去数据里面找改进的点。';
  for (const comma of ['，', ',']) {
    assert.deepEqual(ideaCommand(`帮我记一个想法${comma}${body}`), { op: 'add', body });
  }
  assert.deepEqual(ideaCommand('记录一个 idea：下班走另一条路'), { op: 'add', body: '下班走另一条路' });
});

test('pages list newest first and stable IDs remain valid after deletion', () => {
  const state = {};
  const run = text => applyIdeaCommand(state, 'owner', ideaCommand(text), 1);
  for (let i = 1; i <= 11; i++) run(`/idea 想法${i}`);
  const first = run('想法本');
  assert.ok(first.indexOf('I11 ·') < first.indexOf('I10 ·'));
  assert.doesNotMatch(first, /I1 ·/);
  assert.match(run('想法本 2'), /I1 · 想法1/);
  assert.match(run('/idea list 3'), /共 2 页/);
  run('删除想法 I3');
  assert.match(run('我的想法'), /I1 · 想法1/);
  assert.match(run('/idea 新想法'), /I12/);
});
