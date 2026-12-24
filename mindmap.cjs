'use strict';

// 导图节点的校验与工具函数。
//
// 为什么单独一个文件：main.cjs 依赖 electron，require 起来测不了；
// 而「用户双击改名后存回来的节点」必须校验——citations 一旦对不上真实字幕，
// 界面上的时间戳芯片就会指向不存在的句子。这属于纯数据校验，抽出来能直接测。

const MAX_DEPTH = 12;
const MAX_CHILDREN = 30;
const MAX_TITLE = 200;

// 校验并规整一棵导图树：
//   - title 必须是非空字符串（超长截断）
//   - citations 只保留能在项目字幕里找到的 id
//   - children 裁剪到 MAX_CHILDREN，递归深度限制 MAX_DEPTH
// 返回新对象，不改动入参（调用方可能还持有原引用）。
function validateMindMap(node, project, depth = 0) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) throw new Error('导图节点无效。');
  if (depth > MAX_DEPTH) throw new Error('导图层级太深。');
  const title = typeof node.title === 'string' ? node.title.trim() : '';
  if (!title) throw new Error('导图节点的标题不能为空。');
  if (title.length > MAX_TITLE) throw new Error('导图节点的标题太长。');
  const known = new Set((project?.segments || []).map(segment => segment.id));
  const citations = Array.isArray(node.citations) ? node.citations.filter(id => known.has(id)) : [];
  const children = Array.isArray(node.children)
    ? node.children.slice(0, MAX_CHILDREN).map(child => validateMindMap(child, project, depth + 1))
    : [];
  return { title, citations, children };
}

// 节点总数（界面显示「11 个节点」和导出时都要用）
function countMindNodes(node) {
  if (!node || typeof node !== 'object') return 0;
  return 1 + (Array.isArray(node.children) ? node.children.reduce((sum, child) => sum + countMindNodes(child), 0) : 0);
}

module.exports = { validateMindMap, countMindNodes, MAX_DEPTH, MAX_CHILDREN, MAX_TITLE };
