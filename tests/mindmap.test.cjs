const test = require('node:test');
const assert = require('node:assert/strict');
const { validateMindMap, countMindNodes, MAX_CHILDREN, MAX_TITLE } = require('../mindmap.cjs');

const project = { segments: [{ id: 'a' }, { id: 'b' }] };

test('合法节点原样通过，citations 过滤掉对不上的 id', () => {
  const out = validateMindMap({
    title: '  核心定义  ',
    citations: ['a', 'ghost', 'b'],
    children: [{ title: '相邻比较', citations: ['a'], children: [] }]
  }, project);
  assert.equal(out.title, '核心定义', '两端空白要去掉');
  assert.deepEqual(out.citations, ['a', 'b'], '幽灵引用要滤掉');
  assert.equal(out.children.length, 1);
  assert.deepEqual(out.children[0].citations, ['a']);
});

test('空标题、非对象、超深都拒绝', () => {
  assert.throws(() => validateMindMap({ title: '   ' }, project), /不能为空/);
  assert.throws(() => validateMindMap(null, project), /无效/);
  assert.throws(() => validateMindMap([], project), /无效/);
  let deep = { title: '叶子', citations: [] };
  for (let i = 0; i < 14; i += 1) deep = { title: 'L' + i, citations: [], children: [deep] };
  assert.throws(() => validateMindMap(deep, project), /层级太深/);
});

test('标题超长报错，子节点过多会被裁剪', () => {
  assert.throws(() => validateMindMap({ title: 'x'.repeat(MAX_TITLE + 1) }, project), /太长/);
  const many = { title: '根', children: Array.from({ length: MAX_CHILDREN + 5 }, (_, i) => ({ title: 'c' + i })) };
  const out = validateMindMap(many, project);
  assert.equal(out.children.length, MAX_CHILDREN, '超出上限要裁掉，不能把库文件撑爆');
});

test('缺失 children / citations 时补成空数组，界面才不会炸', () => {
  const out = validateMindMap({ title: '只有一个标题' }, project);
  assert.deepEqual(out.children, []);
  assert.deepEqual(out.citations, []);
});

test('节点计数', () => {
  assert.equal(countMindNodes({ title: 'a', children: [{ title: 'b' }, { title: 'c', children: [{ title: 'd' }] }] }), 4);
  assert.equal(countMindNodes(null), 0);
});
